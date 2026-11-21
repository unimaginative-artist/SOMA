import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import riskGateway from '../server/finance/RiskGateway.js';
import { MachineBSignalBridge } from '../server/finance/MachineBSignalBridge.js';
import performanceCalculator from '../server/finance/PerformanceCalculator.js';
import { vwapExecutor } from '../server/finance/VWAPExecutor.js';
import tradeLogger from '../server/finance/TradeLogger.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-dual-risk-test-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const defaultJournalPath = path.join(tempDir, 'machine_b_journal.jsonl');

test.before(() => {
    tradeLogger.useDatabasePath(tempDbPath, { recordEvidence: false });
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
});

test.after(() => {
    tradeLogger.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
});

test.beforeEach(() => {
    riskGateway.lastSymbolOrderTime.clear();
    riskGateway.submissionTimestamps = [];
    riskGateway.exitSubmissionTimestamps = [];
    tradeLogger.db.prepare("DELETE FROM trades").run();
});

test('Dual-Constraint Sizing - MachineBSignalBridge scales quantity by stop distance and $250 cap', async () => {
    const bridge = new MachineBSignalBridge({
        maxOrderValueUsd: 250,
        maxDollarRiskPerTrade: 5.0,
        journalPath: defaultJournalPath
    });

    const now = Date.now();

    // 1. Wide stop: price $100, stop $90 -> risk per unit = $10.
    // $5 planned risk / $10 risk per unit = 0.5 units ($50 notional).
    // Even though $250 allows 2.5 units, sizing MUST clamp to 0.5 units!
    const wideStopPayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 2.0,
            confidence: 0.82,
            metadata: {
                price: 100.00,
                stopLoss: 90.00, // $10 stop distance
                takeProfit: 115.00,
                timestamp: now
            }
        }
    };

    const wideResult = await bridge.handleIncomingSignal(wideStopPayload);
    assert.equal(wideResult.ok, true);
    assert.equal(wideResult.decision, 'PAPER_EXECUTE');
    assert.equal(wideResult.quantity, 0.5); // Strictly 0.5 units
    // Maximum planned loss = 0.5 * $10 = $5.00
    assert.ok(wideResult.quantity * (100 - 90) <= 5.00);

    // 2. Tight stop: price $100, stop $99 -> risk per unit = $1.
    // $5 planned risk / $1 = 5 units.
    // BUT $250 notional cap only permits (250 * 0.995) / 100 = 2.4875 units!
    // Sizing MUST clamp to notional cap (2.4875 units), not 5 units!
    const tightStopPayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 10.0,
            confidence: 0.85,
            metadata: {
                price: 100.00,
                stopLoss: 99.00, // $1 stop distance
                takeProfit: 103.00,
                timestamp: now + 100
            }
        }
    };

    // Clear cooldown for test isolation
    riskGateway.lastSymbolOrderTime.delete('SOL-USD');
    const tightResult = await bridge.handleIncomingSignal(tightStopPayload);
    assert.equal(tightResult.ok, true);
    assert.equal(tightResult.decision, 'PAPER_EXECUTE');
    assert.ok(tightResult.quantity <= 2.5);
    assert.ok(tightResult.notionalValue <= 250.00);
});

test('Exit Orders - Full position exits are never truncated by the $250 cap', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250, journalPath: defaultJournalPath });
    const now = Date.now();

    // Create a 15 SOL position in tradeLogger ($1,500 value, above $250 cap)
    const logger = tradeLogger;
    logger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 15.0,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 1.5,
        strategy: 'test',
        regime: 'bullish',
        mode: 'paper', orderId: `test_exit_notional_${now}`
    });

    // Simulate exit of a $1,500 position (15 SOL @ $105)
    const exitPayload = {
        type: 'market_signal',
        topic: 'trading.signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 15.0, // $1,500 position
            metadata: {
                price: 105.00,
                timestamp: now
            }
        }
    };

    const result = await bridge.handleIncomingSignal(exitPayload);
    assert.equal(result.ok, true);
    assert.equal(result.decision, 'PAPER_CLOSED');
    assert.equal(result.closedQty, 15.0);
    // Exit must NOT be rejected by the $250 cap
});

test('RiskGateway Asymmetry - Hard halt blocks new entries but permits protective exits', async () => {
    const wasHalted = riskGateway.isHardHalted;
    riskGateway.setHardHalt(true, 'Test emergency stop');

    try {
        // 1. New Entry MUST be rejected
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
            {
                name: 'Error',
                message: /Emergency stop is active. System is locked against new exposure./
            }
        );

        // 2. Protective Exit MUST be permitted (reduce-only with heldQty)
        const exitResult = await riskGateway.validateOrder({
            symbol: 'SOL-USD',
            side: 'sell',
            qty: 10.0, // Large exit
            price: 100,
            intent: 'exit',
            isExit: true,
            reduceOnly: true,
            heldQty: 10.0
        });

        assert.equal(exitResult, true);
    } finally {
        riskGateway.setHardHalt(wasHalted);
    }
});

test('RiskGateway Coverage - VWAPExecutor paper mode validates through RiskGateway', async () => {
    const wasHalted = riskGateway.isHardHalted;
    riskGateway.setHardHalt(true, 'Test vwap coverage');

    try {
        await assert.rejects(
            async () => {
                await vwapExecutor.execute('SOL-USD', 'buy', 1.0, 100.0, { paperMode: true });
            },
            {
                name: 'Error',
                message: /Emergency stop is active/
            }
        );
    } finally {
        riskGateway.setHardHalt(wasHalted);
    }
});

test('PerformanceCalculator - Decomposes gross P&L vs friction and diagnoses edge', () => {
    // 1. Friction Drag Case: Gross is +$50, but $60 in fees/slippage produces net -$10
    const frictionTrades = [
        { pnl: 4, entry_fee: 5, exit_fee: 5, modeled_execution_cost: 2, pnl_pct: 2, entry_time: '2026-10-01' },
        { pnl: -6, entry_fee: 5, exit_fee: 5, modeled_execution_cost: 2, pnl_pct: -3, entry_time: '2026-10-02' },
        { pnl: 8, entry_fee: 5, exit_fee: 5, modeled_execution_cost: 2, pnl_pct: 4, entry_time: '2026-10-03' },
        { pnl: -12, entry_fee: 5, exit_fee: 5, modeled_execution_cost: 2, pnl_pct: -6, entry_time: '2026-10-04' },
        { pnl: -4, entry_fee: 5, exit_fee: 5, modeled_execution_cost: 2, pnl_pct: -2, entry_time: '2026-10-05' }
    ];

    const report1 = performanceCalculator.calculateReport(frictionTrades);
    assert.equal(report1.metrics.netPnl, -10.00);
    assert.ok(report1.metrics.totalFriction > 0);
    assert.ok(report1.metrics.grossPnl > 0); // Gross is positive!
    assert.equal(report1.metrics.edgeDiagnosis, 'FRICTION_DRAG');

    // 2. Negative Edge Case: Gross is negative even before fees
    const badTrades = [
        { pnl: -20, entry_fee: 0.5, exit_fee: 0.5, modeled_execution_cost: 0.2, pnl_pct: -5, entry_time: '2026-10-01' },
        { pnl: -15, entry_fee: 0.5, exit_fee: 0.5, modeled_execution_cost: 0.2, pnl_pct: -4, entry_time: '2026-10-02' },
        { pnl: 5, entry_fee: 0.5, exit_fee: 0.5, modeled_execution_cost: 0.2, pnl_pct: 1, entry_time: '2026-10-03' },
        { pnl: -30, entry_fee: 0.5, exit_fee: 0.5, modeled_execution_cost: 0.2, pnl_pct: -7, entry_time: '2026-10-04' },
        { pnl: -10, entry_fee: 0.5, exit_fee: 0.5, modeled_execution_cost: 0.2, pnl_pct: -2, entry_time: '2026-10-05' }
    ];

    const report2 = performanceCalculator.calculateReport(badTrades);
    assert.ok(report2.metrics.grossPnl < 0);
    assert.equal(report2.metrics.edgeDiagnosis, 'NEGATIVE_EDGE');
});
