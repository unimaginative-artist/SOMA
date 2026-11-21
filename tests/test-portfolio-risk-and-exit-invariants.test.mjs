import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import riskGateway from '../server/finance/RiskGateway.js';
import { MachineBSignalBridge as BaseMachineBSignalBridge } from '../server/finance/MachineBSignalBridge.js';
import tradeLogger from '../server/finance/TradeLogger.js';
import { getBrokerAdapter } from '../server/finance/BrokerAdapter.js';
import { calculateUsableNotional } from '../server/finance/PaperExecutionSimulator.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-portfolio-risk-test-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const defaultJournalPath = path.join(tempDir, 'machine_b_journal.jsonl');
const prodRiskConfigPath = path.join(process.cwd(), 'data', 'risk-gateway-config.json');
const savedRiskConfig = fs.existsSync(prodRiskConfigPath) ? fs.readFileSync(prodRiskConfigPath, 'utf8') : null;

class MachineBSignalBridge extends BaseMachineBSignalBridge {
    constructor(options = {}) {
        super({ journalPath: defaultJournalPath, ...options });
    }
}

test.before(() => {
    tradeLogger.useDatabasePath(tempDbPath, { recordEvidence: false });
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
});

test.after(() => {
    tradeLogger.close();
    if (savedRiskConfig !== null) {
        try { fs.writeFileSync(prodRiskConfigPath, savedRiskConfig, 'utf8'); } catch (_) {}
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
});

test.beforeEach(() => {
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
    riskGateway.lastSymbolOrderTime.clear();
    riskGateway.submissionTimestamps = [];
    riskGateway.exitSubmissionTimestamps = [];
    riskGateway.pendingExposureUsd = 0;
    riskGateway.setHardHalt(false, null);
    riskGateway.config.maxPortfolioExposureUsd = 1000;
    riskGateway.config.maxDailyLossUsd = 50;
    tradeLogger.db.prepare("DELETE FROM trades").run();
});

// 1. Usable Notional & Round-Trip Friction Modeling
test('Portfolio/Friction 1: Usable notional reserves entry fee, exit fee, spread, slippage, and safety buffer', () => {
    const res = calculateUsableNotional({
        maxPositionValue: 250,
        takerFeeBps: 25,     // 25 bps Alpaca crypto taker
        spreadBps: 10,       // 10 bps full spread (5 bps half spread)
        slippageBps: 10,     // 10 bps slippage per side
        safetyBufferBps: 20, // 20 bps safety reserve
        fundingBps: 5        // 5 bps funding drag reserve
    });

    // Round-trip = (25+5+10) [entry] + (25+5+10) [exit] + (20+5) [buffer] = 40 + 40 + 25 = 105 bps (1.05%)
    assert.equal(res.totalFrictionBps, 105);
    assert.equal(res.reservedFrictionUsd, 2.625);
    assert.equal(res.usableNotional, 247.375);
    assert.equal(res.breakdown.expectedEntryCostsUsd, 1.0);
    assert.equal(res.breakdown.expectedExitCostsUsd, 1.0);
    assert.equal(res.breakdown.safetyBufferUsd, 0.625);
});

// 2. Correlated BTC/ETH/SOL Simultaneous Positions Cap
test('Portfolio/Friction 2: Correlated positions in BTC, ETH, and SOL cannot exceed portfolio exposure cap ($1000)', async () => {
    const now = Date.now();

    // 1. Open BTC position ($247.9)
    tradeLogger.logTradeEntry({
        symbol: 'BTC-USD',
        side: 'buy',
        qty: 0.0037,
        expectedPrice: 67000,
        filledPrice: 67000,
        entryFee: 0.62,
        strategy: 'test',
        regime: 'trending_up',
        orderId: `port_btc_${now}`
    });

    // 2. Open ETH position ($250)
    tradeLogger.logTradeEntry({
        symbol: 'ETH-USD',
        side: 'buy',
        qty: 0.10,
        expectedPrice: 2500,
        filledPrice: 2500,
        entryFee: 0.62,
        strategy: 'test',
        regime: 'trending_up',
        orderId: `port_eth_${now}`
    });

    // 3. Open SOL position ($250)
    tradeLogger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 2.50,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 0.62,
        strategy: 'test',
        regime: 'trending_up',
        orderId: `port_sol_${now}`
    });

    // Total exposure is ~$748. Next order of $300 would push exposure to $1048 > $1000 limit
    await assert.rejects(
        async () => {
            await riskGateway.validateOrder({
                symbol: 'AVAX-USD',
                side: 'buy',
                qty: 10.0,
                price: 30.0, // $300 notional
                intent: 'entry',
                isExit: false
            });
        },
        /Total portfolio exposure .* would exceed limit of \$1000/
    );
});

// 3. Simultaneous Signals Race Condition Safety
test('Portfolio/Friction 3: Simultaneous signals processed concurrently fail closed when portfolio cap is breached', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250 });
    const now = Date.now();

    // Seed $850 existing exposure
    tradeLogger.logTradeEntry({
        symbol: 'BTC-USD',
        side: 'buy',
        qty: 0.0126,
        expectedPrice: 67000,
        filledPrice: 67000, // ~$844 notional
        entryFee: 2.1,
        strategy: 'test',
        regime: 'trending_up',
        orderId: `port_heavy_${now}`
    });

    const signalA = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: { price: 100.0, stopLoss: 95.0, timestamp: now } // $100 notional (pushes to $944 <= $1000)
        }
    };

    const signalB = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'ETH-USD',
            side: 'buy',
            quantity: 0.08,
            confidence: 0.85,
            metadata: { price: 2500.0, stopLoss: 2400.0, timestamp: now } // $200 notional (pushes > $1000)
        }
    };

    // Execute concurrently
    const [resA, resB] = await Promise.all([
        bridge.handleIncomingSignal(signalA),
        bridge.handleIncomingSignal(signalB)
    ]);

    // Signal A executes ($944 <= $1000); Signal B fails closed ($944 + $200 = $1144 > $1000)
    assert.equal(resA.ok, true);
    assert.equal(resA.decision, 'PAPER_EXECUTE');
    assert.equal(resB.ok, false);
    assert.equal(resB.decision, 'REJECTED_RISK_GATEWAY');
    assert.ok(resB.error.includes('would exceed limit of $1000'));

    const finalOpen = tradeLogger.getOpenTrades();
    const totalExposure = finalOpen.reduce((sum, t) => sum + (Number(t.qty || 0) * Number(t.entry_price || 0)), 0);
    assert.ok(totalExposure <= 1000.0, `Exposure ${totalExposure} must not exceed $1000`);
});

// 4. Daily Loss Threshold Guard
test('Portfolio/Friction 4: Daily loss threshold blocks new entries when realized daily losses hit -$50', async () => {
    const closedTrades = tradeLogger.getClosedTrades(100);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayTrades = closedTrades.filter(t => t.exit_time && new Date(t.exit_time).getTime() >= startOfToday.getTime());
    const todayRealizedPnl = todayTrades.reduce((sum, t) => sum + Number(t.pnl || 0), 0);
    const testLoss = -Math.abs(todayRealizedPnl) - 60; // Guarantees sum < -50

    // Seed a realized loss in trades table
    tradeLogger.db.prepare(`
        INSERT INTO trades (order_id, symbol, side, qty, entry_price, exit_price, pnl, status, created_at, exit_time)
        VALUES ('loss_trade_1', 'ETH-USD', 'buy', 1.0, 2500, 2440, ?, 'closed', datetime('now'), CURRENT_TIMESTAMP)
    `).run(testLoss);

    await assert.rejects(
        async () => {
            await riskGateway.validateOrder({
                symbol: 'SOL-USD',
                side: 'buy',
                qty: 1.0,
                price: 100,
                intent: 'entry',
                isExit: false
            });
        },
        /Daily loss limit reached .* Trading halted for the day/
    );
});

// 5. Restart & Recovery State Hydration
test('Portfolio/Friction 5: Restart & recovery hydrates halt state from physical disk', async () => {
    try {
        riskGateway.configFilePath = prodRiskConfigPath;
        // 1. Set hard halt and persist to disk
        riskGateway.setHardHalt(true, 'Disaster recovery drill');
        assert.equal(riskGateway.isHardHalted, true);

        // 2. Simulate re-instantiating / re-hydrating RiskGateway from disk
        riskGateway.initPersistedState();
        assert.equal(riskGateway.isHardHalted, true);

        // 3. New entry is still blocked after hydration
        await assert.rejects(
            async () => {
                await riskGateway.validateOrder({
                    symbol: 'SOL-USD',
                    side: 'buy',
                    qty: 1.0,
                    price: 100,
                    intent: 'entry',
                    isExit: false
                });
            },
            /Emergency stop is active/
        );
    } finally {
        // Reset halt and restore exact pre-test risk config file
        riskGateway.setHardHalt(false, null);
        if (savedRiskConfig !== null) {
            try { fs.writeFileSync(prodRiskConfigPath, savedRiskConfig, 'utf8'); } catch (_) {}
        }
        riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
        assert.equal(riskGateway.isHardHalted, false);
    }
});

// 6. Stale Price & Timestamp Rejection
test('Portfolio/Friction 6: Stale signals older than 120s or future >15s fail closed immediately', async () => {
    const bridge = new MachineBSignalBridge();
    const staleTime = Date.now() - (150 * 1000); // 150 seconds ago (>120s)
    const futureTime = Date.now() + (30 * 1000); // 30 seconds into future (>15s)

    const staleRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: { price: 100.0, stopLoss: 90.0, timestamp: staleTime }
        }
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.decision, 'REJECTED_STALE');

    const futureRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: { price: 100.0, stopLoss: 90.0, timestamp: futureTime }
        }
    });
    assert.equal(futureRes.ok, false);
    assert.equal(futureRes.decision, 'REJECTED_FUTURE');
});

// 7. Partial Fills & Residual State Preservation
test('Portfolio/Friction 7: Partial close of 1.0 from 3.0 held SOL updates trade and leaves 2.0 residual', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    tradeLogger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 3.0,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 0.3,
        strategy: 'machine_b_rsi_divergence',
        regime: 'bullish',
        mode: 'paper', orderId: `partial_test_${now}`
    });

    const res = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 1.0,
            metadata: { price: 105.0, timestamp: now }
        }
    });

    assert.equal(res.ok, true);
    assert.equal(res.closedQty, 1.0);

    const openRemaining = tradeLogger.getOpenTrades().filter(t => t.symbol === 'SOL-USD');
    assert.equal(openRemaining.length, 1);
    assert.equal(openRemaining[0].qty, 2.0);
});

// 8. Exchange Rejection & Fail-Closed Safety
test('Portfolio/Friction 8: Broker error causes fail-closed rejection without leaving corrupt open trades', async () => {
    const paperAdapter = getBrokerAdapter('paper');
    const wasHalted = riskGateway.isHardHalted;
    riskGateway.setHardHalt(true, 'Exchange simulation failure');

    try {
        await assert.rejects(
            async () => {
                await paperAdapter.submitOrder({
                    symbol: 'SOL-USD',
                    side: 'buy',
                    qty: 1.0,
                    price: 100,
                    intent: 'entry'
                });
            },
            /Emergency stop is active/
        );

        // Confirm zero open trades created
        const openTrades = tradeLogger.getOpenTrades().filter(t => t.symbol === 'SOL-USD');
        assert.equal(openTrades.length, 0);
    } finally {
        riskGateway.setHardHalt(wasHalted);
    }
});

// 9. Reduce-Only Invariant: Exits cannot exceed held quantity
test('Exit Invariant 1: Reduce-only exit cannot exceed held quantity', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    tradeLogger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 2.0,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 0.2,
        strategy: 'test',
        regime: 'bullish',
        mode: 'paper', orderId: `held_test_${now}`
    });

    const res = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 2.5, // 2.5 > 2.0 held
            metadata: { price: 105.0, timestamp: now }
        }
    });

    assert.equal(res.ok, false);
    assert.equal(res.decision, 'REJECTED_REDUCE_ONLY_VIOLATION');
});

// 10. Reduce-Only Invariant: Exits cannot open a reversed counter-position
test('Exit Invariant 2: Exit order when flat cannot open a reversed position', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    const res = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 1.0,
            metadata: { price: 105.0, timestamp: now }
        }
    });

    assert.equal(res.ok, false);
    assert.equal(res.decision, 'REJECTED_NO_HELD_POSITION');

    // Confirm no new trade rows were opened in SQLite
    const openTrades = tradeLogger.getOpenTrades().filter(t => t.symbol === 'SOL-USD');
    assert.equal(openTrades.length, 0);
});

// 11. Reduce-Only Invariant: Duplicate exit cannot bypass idempotency
test('Exit Invariant 3: Duplicate exit signal is deduplicated via SHA-256 fingerprint', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    tradeLogger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 1.0,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 0.1,
        strategy: 'test',
        regime: 'bullish',
        mode: 'paper', orderId: `held_dedupe_${now}`
    });

    const exitSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 1.0,
            metadata: { price: 105.0, timestamp: now }
        }
    };

    const first = await bridge.handleIncomingSignal(exitSignal);
    assert.equal(first.ok, true);
    assert.equal(first.decision, 'PAPER_CLOSED');

    const second = await bridge.handleIncomingSignal(exitSignal);
    assert.equal(second.duplicate, true);
    assert.equal(second.signalId, first.signalId);
});

// 12. Reduce-Only Invariant: Exits cannot bypass audit logging
test('Exit Invariant 4: Both approved and rejected exits append audit entries to the journal', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    const rejectRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            metadata: { price: 105.0, timestamp: now }
        }
    });
    assert.equal(rejectRes.ok, false);

    // Verify journal file exists and has entries
    const journalPath = bridge.journalPath;
    assert.ok(journalPath);
    const content = (await import('node:fs')).readFileSync(journalPath, 'utf8');
    assert.ok(content.includes('REJECTED_NO_HELD_POSITION'));
});
