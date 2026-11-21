import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { MachineBSignalBridge } from '../server/finance/MachineBSignalBridge.js';
import riskGateway from '../server/finance/RiskGateway.js';
import tradeLogger from '../server/finance/TradeLogger.js';
import { auditPaperTrades } from '../server/finance/TradeEvidenceScope.js';
import simulator from '../server/finance/PaperExecutionSimulator.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-mb-bridge-test-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const defaultJournalPath = path.join(tempDir, 'machine_b_journal.jsonl');

before(() => {
    tradeLogger.useDatabasePath(tempDbPath, { recordEvidence: false });
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
});

after(() => {
    tradeLogger.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
});

beforeEach(() => {
    riskGateway.lastSymbolOrderTime.clear();
    riskGateway.submissionTimestamps = [];
    riskGateway.exitSubmissionTimestamps = [];
    tradeLogger.db.prepare("DELETE FROM trades").run();
});

test('MachineBSignalBridge - RSI divergence entry and full close persist eligible paper evidence', async t => {
    const journalPath = path.join(tempDir, 'test_machine_b_journal.jsonl');
    if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);

    const bridge = new MachineBSignalBridge({
        maxOrderValueUsd: 250,
        minConfidence: 0.70,
        journalPath
    });

    const now = Date.now();
    const rejectProbability = simulator.config.rejectProbability;
    simulator.config.rejectProbability = 0;
    t.after(() => { simulator.config.rejectProbability = rejectProbability; });
    const payload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.81,
            metadata: {
                price: 101.23,
                stopLoss: 97.18,
                takeProfit: 103.13,
                strategy: 'rsi_divergence',
                strategyVersion: 'rsi-fixture-version-1',
                timeframe: '1H',
                ruleVersion: 'rsi-fixture-rule-1',
                parameterHash: 'a'.repeat(64),
                runId: 'fixture-sentinel-run',
                signalType: 'bullish_divergence',
                timestamp: now
            }
        }
    };

    const result = await bridge.handleIncomingSignal(payload);
    assert.equal(result.ok, true);
    assert.equal(result.decision, 'PAPER_EXECUTE');
    assert.ok(result.orderId.startsWith('mb_order_'));
    assert.equal(result.symbol, 'SOL-USD');
    assert.equal(result.side, 'buy');
    assert.equal(result.confidence, 0.81);
    assert.equal(result.strategy, 'rsi_divergence');
    assert.equal(result.signalType, 'bullish_divergence');
    assert.equal(result.stopLoss, 97.18);
    assert.equal(result.takeProfit, 103.13);
    assert.ok(result.fillPrice > 100 && result.fillPrice < 103);
    assert.ok(result.fee > 0);
    assert.ok(result.notionalValue <= 250);

    // Verify journal file exists and has the entry
    assert.ok(fs.existsSync(journalPath));
    const lines = fs.readFileSync(journalPath, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 1);
    const logged = JSON.parse(lines[lines.length - 1]);
    assert.equal(logged.orderId, result.orderId);
    const exit = await bridge.handleIncomingSignal({ type: 'market_signal', source: payload.source,
        data: { symbol: 'SOL-USD', side: 'close', metadata: { price: 103, timestamp: Date.now() } } });
    assert.equal(exit.decision, 'PAPER_CLOSED', JSON.stringify(exit));
    const row = tradeLogger.db.prepare('SELECT * FROM trades WHERE id = ?').get(result.tradeId);
    const audit = auditPaperTrades([row]);
    assert.equal(audit.included.length, 1, JSON.stringify(audit.excluded));
    const evidence = JSON.parse(row.paper_integrity_json);
    assert.equal(evidence.stages.length, 11);
    assert.equal(evidence.stages.at(-1).status, 'included');
    assert.equal(evidence.pnlReconciliationStatus, 'reconciled');
    t.diagnostic(JSON.stringify({ producer: 'machine_b_sentinel_bridge', tradeId: row.id, orderId: row.order_id,
        receiptId: evidence.stages.at(-1).id, stages: evidence.stages.length, status: evidence.pnlReconciliationStatus }));

    // Clean up test journal
    try { fs.unlinkSync(journalPath); } catch (_) {}
});

test('MachineBSignalBridge - Position sizing strictly enforces $250 max paper cap', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250, journalPath: defaultJournalPath });

    const now = Date.now();
    const hugePayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 10.0, // 10 SOL @ $101.23 = $1,012.30 (exceeds $250 cap)
            confidence: 0.85,
            metadata: {
                price: 101.23,
                stopLoss: 97.18,
                takeProfit: 103.13,
                strategy: 'rsi_divergence',
                timestamp: now
            }
        }
    };

    const result = await bridge.handleIncomingSignal(hugePayload);
    assert.equal(result.ok, true);
    assert.equal(result.decision, 'PAPER_EXECUTE');
    assert.equal(result.requestedQuantity, 10.0);
    // Capped quantity must be ~2.469613 SOL
    assert.ok(result.quantity < 2.5);
    assert.ok(result.notionalValue <= 250.00);
});

test('MachineBSignalBridge - Stale and future timestamp rejection', async () => {
    const bridge = new MachineBSignalBridge({ maxTimeSkewMs: 120_000, journalPath: defaultJournalPath });

    // 1. Stale timestamp (5 minutes old)
    const stalePayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'ETH-USD',
            side: 'buy',
            quantity: 0.1,
            confidence: 0.80,
            metadata: { price: 2300, timestamp: Date.now() - 300_000 }
        }
    };
    const staleResult = await bridge.handleIncomingSignal(stalePayload);
    assert.equal(staleResult.ok, false);
    assert.equal(staleResult.decision, 'REJECTED_STALE');

    // 2. Future timestamp (60 seconds in future)
    const futurePayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'ETH-USD',
            side: 'buy',
            quantity: 0.1,
            confidence: 0.80,
            metadata: { price: 2300, timestamp: Date.now() + 60_000 }
        }
    };
    const futureResult = await bridge.handleIncomingSignal(futurePayload);
    assert.equal(futureResult.ok, false);
    assert.equal(futureResult.decision, 'REJECTED_FUTURE');
});

test('MachineBSignalBridge - Low confidence rejection below 0.70 threshold', async () => {
    const bridge = new MachineBSignalBridge({ minConfidence: 0.70, journalPath: defaultJournalPath });

    const lowConfPayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'ETH-USD',
            side: 'buy',
            quantity: 0.1,
            confidence: 0.55, // Low confidence
            metadata: { price: 2300, timestamp: Date.now() }
        }
    };

    const result = await bridge.handleIncomingSignal(lowConfPayload);
    assert.equal(result.ok, false);
    assert.equal(result.decision, 'REJECTED_LOW_CONFIDENCE');
});

test('MachineBSignalBridge - Idempotency deduplicates replayed broadcasts', async () => {
    const bridge = new MachineBSignalBridge({ journalPath: defaultJournalPath });
    const now = Date.now();

    const payload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.81,
            metadata: { price: 101.23, timestamp: now }
        }
    };

    const first = await bridge.handleIncomingSignal(payload);
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, undefined);

    const second = await bridge.handleIncomingSignal(payload);
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true);
    assert.equal(second.orderId, first.orderId);
});

test('MachineBSignalBridge - RiskGateway hard halt fails closed', async () => {
    const bridge = new MachineBSignalBridge({ journalPath: defaultJournalPath });

    const wasHalted = riskGateway.isHardHalted;
    riskGateway.setHardHalt(true, 'Test emergency halt');

    try {
        const payload = {
            type: 'market_signal',
            topic: 'trading.signal',
            source: 'machine_b_sentinel',
            data: {
                symbol: 'SOL-USD',
                side: 'buy',
                quantity: 1.0,
                confidence: 0.81,
                metadata: { price: 101.23, timestamp: Date.now() }
            }
        };

        const result = await bridge.handleIncomingSignal(payload);
        assert.equal(result.ok, false);
        assert.equal(result.decision, 'REJECTED_HALTED');
    } finally {
        riskGateway.setHardHalt(wasHalted);
    }
});

test('MachineBSignalBridge - Live WebSocket ingress and ACK handshake', async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });

    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250, journalPath: defaultJournalPath });

    wss.on('connection', (ws) => {
        ws.on('message', async (message) => {
            const data = JSON.parse(message);
            if (data.type === 'market_signal' || data.topic === 'trading.signal') {
                const result = await bridge.handleIncomingSignal(data);
                ws.send(JSON.stringify({
                    type: 'signal_ack',
                    topic: 'trading.signal.ack',
                    source: 'soma_finance',
                    ...result
                }));
            }
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const wsClient = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise(resolve => wsClient.on('open', resolve));

    const ackPromise = new Promise(resolve => {
        wsClient.on('message', (msg) => {
            resolve(JSON.parse(msg));
        });
    });

    // Send Machine B's exact event
    wsClient.send(JSON.stringify({
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'ETH-USD',
            side: 'buy',
            quantity: 0.1,
            confidence: 0.88,
            metadata: {
                price: 2304.50,
                stopLoss: 2235.00,
                takeProfit: 2419.00,
                strategy: 'rsi_divergence',
                signalType: 'bullish_divergence',
                timestamp: Date.now()
            }
        }
    }));

    const ack = await ackPromise;
    assert.equal(ack.type, 'signal_ack');
    assert.equal(ack.ok, true);
    assert.equal(ack.decision, 'PAPER_EXECUTE');
    assert.equal(ack.symbol, 'ETH-USD');
    assert.equal(ack.strategy, 'rsi_divergence');
    assert.equal(ack.stopLoss, 2235.00);
    assert.equal(ack.takeProfit, 2419.00);

    wsClient.close();
    await new Promise(resolve => server.close(resolve));
});
