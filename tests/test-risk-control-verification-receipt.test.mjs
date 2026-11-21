import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import riskGateway from '../server/finance/RiskGateway.js';
import { MachineBSignalBridge as BaseMachineBSignalBridge } from '../server/finance/MachineBSignalBridge.js';
import tradeLogger from '../server/finance/TradeLogger.js';
import { getBrokerAdapter } from '../server/finance/BrokerAdapter.js';
import { vwapExecutor } from '../server/finance/VWAPExecutor.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-risk-receipt-test-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const defaultJournalPath = path.join(tempDir, 'machine_b_journal.jsonl');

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
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
});

test.beforeEach(() => {
    riskGateway.lastSymbolOrderTime.clear();
    riskGateway.submissionTimestamps = [];
    riskGateway.exitSubmissionTimestamps = [];
    tradeLogger.db.prepare("DELETE FROM trades").run();
});

// 1. Wide Stop Sizing: $5 planned risk / $10 stop distance = 0.5 units
test('Receipt 1: Wide Stop - Clamps strictly by planned dollar loss ($5 / $10 = 0.5 units)', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250, maxDollarRiskPerTrade: 5.0 });
    const now = Date.now();

    const signal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 5.0, // Requested 5 SOL ($500)
            confidence: 0.85,
            metadata: {
                price: 100.00,
                stopLoss: 90.00, // $10 stop distance
                timestamp: now
            }
        }
    };

    const res = await bridge.handleIncomingSignal(signal);
    assert.equal(res.ok, true);
    assert.equal(res.decision, 'PAPER_EXECUTE');
    assert.equal(res.quantity, 0.5); // 0.5 SOL
    assert.equal(res.notionalValue, 50.04); // Under $250 cap
    assert.ok(res.quantity * (100 - 90) <= 5.00); // Planned loss <= $5
});

// 2. Tight Stop Sizing: $1 stop distance -> $5 / $1 = 5 units, but clamped by $250 cap to 2.47375 units
test('Receipt 2: Tight Stop - Clamps strictly by $250 notional cap (2.47375 units)', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250, maxDollarRiskPerTrade: 5.0 });
    const now = Date.now();

    const signal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 10.0,
            confidence: 0.85,
            metadata: {
                price: 100.00,
                stopLoss: 99.00, // $1 stop distance
                timestamp: now
            }
        }
    };

    const res = await bridge.handleIncomingSignal(signal);
    assert.equal(res.ok, true);
    assert.equal(res.decision, 'PAPER_EXECUTE');
    assert.equal(res.quantity, 2.47375); // Capped by ($250 - $2.625 friction) / 100
    assert.ok(res.notionalValue <= 250.00);
});

// 3. Dynamic Equity-Calibrated Risk: min(accountEquity * 1%, $5 cap)
test('Receipt 3: Dynamic Equity Calibration - $250 equity risks $2.50 instead of $5.00', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250, maxDollarRiskPerTrade: 5.0 });
    const now = Date.now();

    const signal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 5.0,
            confidence: 0.85,
            metadata: {
                price: 100.00,
                stopLoss: 90.00, // $10 stop distance
                timestamp: now
            }
        }
    };

    // On a $250 paper account, 1% risk = $2.50. Sizing: $2.50 / $10 = 0.25 units
    const res = await bridge.handleIncomingSignal(signal, { accountEquity: 250, riskPercent: 0.01 });
    assert.equal(res.ok, true);
    assert.equal(res.quantity, 0.25);
    assert.ok(res.quantity * 10 <= 2.50);
});

// 4. Invalid Price Handling: Price <= 0 or NaN must fail closed
test('Receipt 4: Invalid Price - Fails closed with error', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    const invalidSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: {
                price: -10.00,
                stopLoss: 90.00,
                timestamp: now
            }
        }
    };

    const res = await bridge.handleIncomingSignal(invalidSignal);
    assert.equal(res.ok, false);
    assert.equal(res.decision, 'REJECTED_INVALID_PRICE');
});

// 5. Zero Stop Distance: P_entry == P_stop must fail closed
test('Receipt 5: Zero Stop Distance - Fails closed with error', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    const zeroDistanceSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: {
                price: 100.00,
                stopLoss: 100.00, // Zero distance!
                timestamp: now
            }
        }
    };

    const res = await bridge.handleIncomingSignal(zeroDistanceSignal);
    assert.equal(res.ok, false);
    assert.equal(res.decision, 'REJECTED_ZERO_STOP_DISTANCE');
});

// 6. Full-Position Exit: Permitted to close held position even if held notional > $250
test('Receipt 6: Full Position Exit - Closes full held inventory without $250 cap truncation', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250 });
    const now = Date.now();

    // Create an existing open position of 5 SOL ($525 value, above $250 cap)
    tradeLogger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 5.0,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 0.5,
        strategy: 'test',
        regime: 'bullish',
        mode: 'paper', orderId: `test_entry_${now}`
    });

    const closeSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            metadata: { price: 105.00, timestamp: now }
        }
    };

    const res = await bridge.handleIncomingSignal(closeSignal);
    assert.equal(res.ok, true);
    assert.equal(res.decision, 'PAPER_CLOSED');
    assert.equal(res.closedQty, 5.0); // Full 5.0 SOL closed, not capped to 2.5!
    assert.equal(tradeLogger.getOpenTrades().filter(t => t.symbol === 'SOL-USD').length, 0);
});

// 7. Partial Exit: Reduces position by requested amount (qty <= heldQty)
test('Receipt 7: Partial Exit - Closes requested quantity and maintains remaining position', async () => {
    const bridge = new MachineBSignalBridge({ maxOrderValueUsd: 250 });
    const now = Date.now();

    tradeLogger.logTradeEntry({
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 3.0,
        expectedPrice: 100,
        filledPrice: 100,
        entryFee: 0.3,
        strategy: 'test',
        regime: 'bullish',
        mode: 'paper', orderId: `test_entry_partial_${now}`
    });

    const partialCloseSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 1.0, // Partial close: 1.0 out of 3.0
            metadata: { price: 105.00, timestamp: now }
        }
    };

    const res = await bridge.handleIncomingSignal(partialCloseSignal);
    assert.equal(res.ok, true);
    assert.equal(res.decision, 'PAPER_CLOSED');
    assert.equal(res.closedQty, 1.0);

    const openRemaining = tradeLogger.getOpenTrades().filter(t => t.symbol === 'SOL-USD');
    assert.equal(openRemaining.length, 1);
    assert.equal(openRemaining[0].qty, 2.0); // 2.0 SOL remains open
});

// 8. Attempted Exit Above Held Quantity: Reduce-only violation rejection
test('Receipt 8: Reduce-Only Guard - Attempting to exit more than held quantity is rejected', async () => {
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
        mode: 'paper', orderId: `test_entry_ro_${now}`
    });

    const excessCloseSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: 5.0, // Attempting to close 5.0 when only holding 1.0
            metadata: { price: 105.00, timestamp: now }
        }
    };

    const res = await bridge.handleIncomingSignal(excessCloseSignal);
    assert.equal(res.ok, false);
    assert.equal(res.decision, 'REJECTED_REDUCE_ONLY_VIOLATION');
});

// 9. Attempted Exit When Flat: Rejected when no position held
test('Receipt 9: Flat Position Exit - Rejected when no position exists', async () => {
    const bridge = new MachineBSignalBridge();
    const now = Date.now();

    const flatCloseSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            metadata: { price: 105.00, timestamp: now }
        }
    };

    const res = await bridge.handleIncomingSignal(flatCloseSignal);
    assert.equal(res.ok, false);
    assert.equal(res.decision, 'REJECTED_NO_HELD_POSITION');
});

// 10. Exit While RiskGateway is Halted: Permitted for reduce-only exit
test('Receipt 10: Exit While Halted - Permits reduce-only exit while blocking new entries', async () => {
    const wasHalted = riskGateway.isHardHalted;
    riskGateway.setHardHalt(true, 'Emergency halt test');

    try {
        // Entry fails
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

        // Reduce-only exit passes
        const exitResult = await riskGateway.validateOrder({
            symbol: 'SOL-USD',
            side: 'sell',
            qty: 2.0,
            price: 100,
            intent: 'exit',
            isExit: true,
            reduceOnly: true,
            heldQty: 2.0
        });
        assert.equal(exitResult, true);
    } finally {
        riskGateway.setHardHalt(wasHalted);
    }
});

// 11. Duplicate Exit Signal: Deduplicated via idempotency key
test('Receipt 11: Idempotency Deduplication - Duplicate close broadcast returns cached receipt', async () => {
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
        mode: 'paper', orderId: `test_entry_dedupe_${now}`
    });

    const closeSignal = {
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            metadata: { price: 105.00, timestamp: now }
        }
    };

    const firstRes = await bridge.handleIncomingSignal(closeSignal);
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.decision, 'PAPER_CLOSED');

    const secondRes = await bridge.handleIncomingSignal(closeSignal);
    assert.equal(secondRes.duplicate, true);
    assert.equal(secondRes.signalId, firstRes.signalId);
});

// 12. Portfolio Notional Exposure Limit Check
test('Receipt 12: Portfolio Notional Exposure - Rejects entry when portfolio exposure exceeds limit', async () => {
    const wasCap = riskGateway.config.maxPortfolioExposureUsd;
    riskGateway.config.maxPortfolioExposureUsd = 200; // Low cap for test

    try {
        // Create an existing open position of $150
        tradeLogger.logTradeEntry({
            symbol: 'ETH-USD',
            side: 'buy',
            qty: 0.1,
            expectedPrice: 1500,
            filledPrice: 1500, // $150 notional
            entryFee: 0.15,
            strategy: 'test',
            regime: 'bullish',
            orderId: `test_entry_port_${Date.now()}`
        });

        // Attempting to add $100 notional (total $250 > $200 limit) must fail
        await assert.rejects(
            async () => {
                await riskGateway.validateOrder({
                    symbol: 'SOL-USD',
                    side: 'buy',
                    qty: 1.0,
                    price: 100, // $100 notional
                    intent: 'entry',
                    isExit: false
                });
            },
            /Total portfolio exposure .* would exceed limit/
        );
    } finally {
        riskGateway.config.maxPortfolioExposureUsd = wasCap;
    }
});

// 13. BrokerAdapter Ingress Coverage: Paper and Alpaca BrokerAdapter call RiskGateway
test('Receipt 13: Ingress Coverage - BrokerAdapter.submitOrder validates through RiskGateway', async () => {
    const wasHalted = riskGateway.isHardHalted;
    riskGateway.setHardHalt(true, 'Test adapter coverage');

    try {
        const paperAdapter = getBrokerAdapter('paper');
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
    } finally {
        riskGateway.setHardHalt(wasHalted);
    }
});
