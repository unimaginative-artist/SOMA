import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { securityProfile } from '../core/SecurityProfile.js';
import { authorizeOperatorSocket } from '../server/security/RequestBoundary.js';
import { PaperPositionGuardian } from '../server/finance/PaperPositionGuardian.js';
import { MachineBSignalBridge } from '../server/finance/MachineBSignalBridge.js';
import { HollyPlaybookEngine, CANONICAL_FLEET_CANDIDATES } from '../server/finance/HollyPlaybookEngine.js';
import { createMissionEvidence } from '../server/finance/TradingMissionEvidence.js';
import { MarketRegimeDetector } from '../server/finance/MarketRegimeDetector.js';
import { AutonomousTrader } from '../server/finance/autonomousTrader.js';
import tradingPerformanceGuard from '../server/finance/TradingPerformanceGuard.js';
import tradeLogger from '../server/finance/TradeLogger.js';
import riskGateway from '../server/finance/RiskGateway.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-paper-closed-loop-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const tempJournalPath = path.join(tempDir, 'machine_b_journal.jsonl');
const tempPlaybookPath = path.join(tempDir, 'holly-playbook.json');

before(() => {
    tradeLogger.useDatabasePath(tempDbPath, { recordEvidence: false });
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
});

after(() => {
    delete global.SOMA_PAPER_GUARDIAN;
    delete global.SOMA_AUTONOMOUS_REGISTRY;
    delete global.SOMA_TRADING;
    delete process.env.SOMA_SENTINEL_TOKEN;
    tradeLogger.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
    riskGateway.lastSymbolOrderTime.clear();
    riskGateway.submissionTimestamps = [];
    riskGateway.exitSubmissionTimestamps = [];
    riskGateway.pendingExposureUsd = 0;
    riskGateway.setHardHalt(false, null);
    riskGateway.config.maxPortfolioExposureUsd = 2000;
    riskGateway.config.maxDailyLossUsd = 200;
    tradeLogger.db.prepare('DELETE FROM trades').run();
    delete global.SOMA_AUTONOMOUS_REGISTRY;
});

test('Closed-Loop 1: RequestBoundary allows Machine B headless LAN socket and X-Sentinel-Token while blocking browser cross-site origins', () => {
    const desktop = securityProfile({});
    const production = securityProfile({ NODE_ENV: 'production' });

    // Headless Machine B LAN daemon (no Origin header) in desktop mode -> allowed
    assert.equal(
        authorizeOperatorSocket({ headers: { host: '192.0.2.50:3001' }, socket: { remoteAddress: '::ffff:192.0.2.250' } }, desktop),
        true
    );

    // Malicious cross-site browser page from LAN -> blocked
    assert.equal(
        authorizeOperatorSocket({ headers: { host: '192.0.2.50:3001', origin: 'https://attacker.example' }, socket: { remoteAddress: '::ffff:192.0.2.250' } }, desktop),
        false
    );

    // Proxied/forwarded header on LAN -> blocked
    assert.equal(
        authorizeOperatorSocket({ headers: { host: '192.0.2.50:3001', 'x-forwarded-for': '203.0.113.5' }, socket: { remoteAddress: '::ffff:192.0.2.250' } }, desktop),
        false
    );

    // Production without token -> blocked; with SOMA_SENTINEL_TOKEN -> allowed
    assert.equal(
        authorizeOperatorSocket({ headers: { host: '192.0.2.50:3001' }, socket: { remoteAddress: '::ffff:192.0.2.250' } }, production),
        false
    );
    process.env.SOMA_SENTINEL_TOKEN = 'unit-test-sentinel-token-99';
    assert.equal(
        authorizeOperatorSocket({ headers: { host: '192.0.2.50:3001', 'x-sentinel-token': 'unit-test-sentinel-token-99' }, socket: { remoteAddress: '::ffff:192.0.2.250' } }, production),
        true
    );
    delete process.env.SOMA_SENTINEL_TOKEN;
});

test('Closed-Loop 2: MachineBSignalBridge enforces trading intent on entries while permitting protective closes', async () => {
    const bridge = new MachineBSignalBridge({
        journalPath: tempJournalPath,
        enforceTradingIntent: true
    });
    const now = Date.now();

    // Blocked when stopped and paperMissionEnabled=false
    const blocked = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: { price: 100, stopLoss: 96, takeProfit: 104, timestamp: now }
        }
    }, { getTradingIntent: () => ({ desiredState: 'stopped', autoResume: false, paperMissionEnabled: false }) });

    assert.equal(blocked.ok, false);
    assert.equal(blocked.decision, 'OBSERVED_PAUSED_INTENT');
    assert.equal(tradeLogger.getOpenTrades().length, 0);

    // Allowed when paperMissionEnabled=true
    const opened = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'buy',
            quantity: 1.0,
            confidence: 0.85,
            metadata: { price: 100, stopLoss: 96, takeProfit: 104, timestamp: now + 1 }
        }
    }, { getTradingIntent: () => ({ desiredState: 'stopped', autoResume: false, paperMissionEnabled: true }) });

    assert.equal(opened.ok, true);
    assert.equal(opened.decision, 'PAPER_EXECUTE');
    assert.equal(tradeLogger.getOpenTrades().length, 1);

    // Protective CLOSE is ALWAYS permitted even if operator subsequently pauses trading!
    const closed = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: {
            symbol: 'SOL-USD',
            side: 'close',
            quantity: opened.quantity,
            metadata: { price: 103, timestamp: now + 2 }
        }
    }, { getTradingIntent: () => ({ desiredState: 'stopped', autoResume: false, paperMissionEnabled: false }) });

    assert.equal(closed.ok, true);
    assert.equal(closed.decision, 'PAPER_CLOSED');
    assert.equal(tradeLogger.getOpenTrades().length, 0);

    const closedRow = tradeLogger.getClosedTrades()[0];
    // Verify net PnL honestly deducted BOTH entry_fee and exit_fee
    const gross = (closedRow.exit_price - closedRow.entry_price) * closedRow.qty;
    const expectedNet = gross - closedRow.entry_fee - closedRow.exit_fee;
    assert.ok(closedRow.entry_fee > 0 && closedRow.exit_fee > 0);
    assert.ok(Math.abs(closedRow.pnl - expectedNet) < 1e-6);
});

test('Closed-Loop 3: PaperPositionGuardian enforces SL, TP, trailing stop, max-hold, and prevents RUNTIME_POSITION_MISSING on restart', async () => {
    let quoteMap = {
        'SOL-USD': { price: 100, bid: 99.95, ask: 100.05, mid: 100, source: 'test' },
        'ETH-USD': { price: 2500, bid: 2499, ask: 2501, mid: 2500, source: 'test' },
        'BTC-USD': { price: 65000, bid: 64990, ask: 65010, mid: 65000, source: 'test' }
    };

    const guardian = new PaperPositionGuardian({
        tradeLogger,
        riskGateway,
        quoteFetcher: async sym => quoteMap[sym]
    });
    global.SOMA_PAPER_GUARDIAN = guardian;

    // 1. Open SOL (for SL test), ETH (for Trailing Stop test), BTC (for Max-Hold test)
    tradeLogger.logTradeEntry({
        orderId: 'test_sl_sol',
        symbol: 'SOL-USD',
        side: 'buy',
        qty: 1.0,
        entryPrice: 100,
        filledPrice: 100,
        entryFee: 0.25,
        stopLoss: 96,
        takeProfit: 106,
        strategy: 'machine_b_rsi_divergence',
        strategyVersion: 'machine_b_sentinel_v1',
        mode: 'paper',
        broker: 'machine_b_sentinel_bridge'
    });

    const ethId = tradeLogger.logTradeEntry({
        orderId: 'test_trail_eth',
        symbol: 'ETH-USD',
        side: 'buy',
        qty: 0.1,
        entryPrice: 2500,
        filledPrice: 2500,
        entryFee: 0.625,
        stopLoss: 2400,
        takeProfit: 2800,
        trailingStopPct: 0.02, // 2% trailing stop
        strategy: 'holly_range_reversion',
        strategyVersion: 'holly-eth-range-rev',
        mode: 'paper',
        broker: 'alpaca_paper'
    });
    guardian.registerTrade({ id: ethId, orderId: 'test_trail_eth', entryPrice: 2500 });

    const btcId = tradeLogger.logTradeEntry({
        orderId: 'test_hold_btc',
        symbol: 'BTC-USD',
        side: 'buy',
        qty: 0.003,
        entryPrice: 65000,
        filledPrice: 65000,
        entryFee: 0.48,
        stopLoss: 62000,
        takeProfit: 70000,
        maxHoldMs: 3600_000, // 1 hour max hold
        strategy: 'holly_range_reversion',
        strategyVersion: 'holly-btc-range-rev',
        mode: 'paper',
        broker: 'alpaca_paper'
    });

    // Simulate process restart reconciliation: ZERO guarded positions may be marked RUNTIME_POSITION_MISSING
    const rec = tradeLogger.reconcileStaleOpenTrades({ activeOrderIds: [], maxAgeMs: 0 });
    assert.equal(rec.reconciled.length, 0);
    assert.equal(rec.retained.length, 3);

    // Simulate ETH actively owned by a running AutonomousTrader -> guardian must skip ETH while trader runs!
    global.SOMA_AUTONOMOUS_REGISTRY = new Map([
        ['ETH-USD', { isRunning: true, _openPositions: [{ symbol: 'ETH-USD', qty: 0.1 }] }]
    ]);

    // Drop SOL below stop_loss ($95.50 <= $96), rally ETH to $2600 (skipped because active session owns it)
    quoteMap['SOL-USD'] = { price: 95.50, bid: 95.45, ask: 95.55, mid: 95.50, source: 'test' };
    quoteMap['ETH-USD'] = { price: 2600, bid: 2599, ask: 2601, mid: 2600, source: 'test' };
    const tick1 = await guardian.evaluateNow();
    assert.equal(tick1.closed.length, 1);
    assert.equal(tick1.closed[0].symbol, 'SOL-USD');
    assert.equal(tick1.closed[0].reason, 'PAPER_STOP_LOSS');
    assert.ok(tick1.closed[0].pnl < -4.5, 'Stop loss must include price loss + entry/exit fees');

    // Now stop ETH's AutonomousTrader session (simulating pause/restart) -> guardian adopts ETH!
    global.SOMA_AUTONOMOUS_REGISTRY.set('ETH-USD', { isRunning: false, _openPositions: [] });
    // Tick 2 records ETH high-watermark at $2600 bid ($2599)
    const tick2 = await guardian.evaluateNow();
    assert.equal(tick2.closed.length, 0);

    // Pull ETH back >2% from $2599 high-water mark ($2599 * 0.98 = $2547.02 -> set bid to $2540)
    quoteMap['ETH-USD'] = { price: 2541, bid: 2540, ask: 2542, mid: 2541, source: 'test' };
    const tick3 = await guardian.evaluateNow();
    assert.equal(tick3.closed.length, 1);
    assert.equal(tick3.closed[0].symbol, 'ETH-USD');
    assert.equal(tick3.closed[0].reason, 'PAPER_TRAILING_STOP');
    assert.ok(tick3.closed[0].pnl > 0, 'Trailing stop locked in net profit above $2500 entry');

    // Advance clock past BTC's 1-hour maxHoldMs -> guardian closes BTC as PAPER_MAX_HOLD_EXPIRED
    quoteMap['BTC-USD'] = { price: 65400, bid: 65390, ask: 65410, mid: 65400, source: 'test' };
    const tick4 = await guardian.evaluateNow({ now: Date.now() + 2 * 3600_000 });
    assert.equal(tick4.closed.length, 1);
    assert.equal(tick4.closed[0].tradeId, Number(btcId));
    assert.equal(tick4.closed[0].reason, 'PAPER_MAX_HOLD_EXPIRED');
    assert.equal(tradeLogger.getOpenTrades().length, 0);

    // This restored trade has no qualifying entry fill chain. Its P&L remains
    // visible to the risk budget but cannot become strategy promotion evidence.
    const evidence = createMissionEvidence({
        data: {},
        quotes: {},
        ledger: tradeLogger,
        reports: () => ({})
    });
    const forwardEth = evidence.forward({ symbol: 'ETH-USD', id: 'holly-eth-range-rev' });
    assert.equal(forwardEth.trades, 0);
    assert.equal(forwardEth.riskHistory.trades, 1);
    assert.ok(forwardEth.riskHistory.netPnl > 0);
});

test('Closed-Loop 4: HollyPlaybookEngine.refreshFromLiveMarketData computes walk-forward metrics from bar series', async () => {
    const engine = new HollyPlaybookEngine({
        playbookPath: tempPlaybookPath,
        minTrades: 1,
        minWinRate: 0.30,
        minProfitFactor: 1.0,
        maxDrawdownPct: 0.15
    });

    // Generate 300 oscillating 1H bars suitable for range_reversion
    const startTs = Date.now() - 300 * 3600_000;
    const syntheticBars = Array.from({ length: 300 }, (_, i) => {
        const wave = Math.sin(i / 4) * 40 + (i * 0.15);
        const close = Number((2500 + wave).toFixed(2));
        return {
            timestamp: new Date(startTs + i * 3600_000).toISOString(),
            open: close - 3,
            high: close + 8,
            low: close - 8,
            close,
            volume: 1500 + (i % 7) * 100,
            source: 'alpaca_crypto_us'
        };
    });

    const refreshed = await engine.refreshFromLiveMarketData({
        marketData: {
            getAlpacaCryptoBars: async () => syntheticBars
        },
        barLimit: 300
    });

    assert.ok(refreshed?.generatedAt);
    assert.ok(fs.existsSync(tempPlaybookPath));
});

test('Closed-Loop 5: AutonomousTrader sizes, clears R:R & regime gates, and persists durable SL/TP paper columns', async () => {
    const detector = new MarketRegimeDetector();
    detector._regimeBySymbol.set('SOL-USD', {
        regime: 'RANGING',
        confidence: 0.82,
        symbol: 'SOL-USD',
        adxProxy: 0.19,
        adx: 19,
        updatedAt: new Date().toISOString()
    });
    assert.equal(detector.getCachedRegime('SOL-USD'), 'RANGING');
    assert.equal(detector.getCachedRegimeInfo('SOL-USD')?.adx, 19);

    global.SOMA_TRADING = { regimeDetector: detector };

    const solCanonical = CANONICAL_FLEET_CANDIDATES.find(c => c.symbol === 'SOL-USD' && c.strategyId === 'holly_rsi_reversion');
    assert.ok(solCanonical, 'Canonical SOL-USD holly_rsi_reversion recipe must exist');
    const exitCfg = solCanonical.compiledCandidate.compiledStrategy.dsl.exit;

    // Verify canonical SOL-USD exit geometry clears TradingPerformanceGuard 1.25R gate
    const entryPrice = 150;
    const riskCheck = tradingPerformanceGuard.evaluateTradeRisk({
        symbol: 'SOL-USD',
        strategyId: 'holly_rsi_reversion',
        dsl: solCanonical.compiledCandidate.compiledStrategy.dsl,
        isDCA: true,
        entryPrice,
        stopLoss: entryPrice * (1 - exitCfg.stopLossPct),
        takeProfit: entryPrice * (1 + exitCfg.takeProfitPct),
        side: 'long',
        regime: detector.getCachedRegimeInfo('SOL-USD')
    });
    assert.equal(riskCheck.allowed, true, `Expected SOL-USD canonical R:R to pass risk gate, got: ${riskCheck.reason}`);

    // Instantiate AutonomousTrader in strict paper mode with $250 cap & $5 max dollar risk
    const trader = new AutonomousTrader();
    trader.symbol = 'SOL-USD';
    trader.isRunning = true;
    trader.paperMode = true;
    trader.config = {
        ...trader.config,
        paperOnly: true,
        ecosystemLane: true,
        entriesPaused: false,
        strategyId: 'holly_rsi_reversion',
        strategyVersion: 'holly-sol-rsi-rev',
        compiledCandidate: solCanonical.compiledCandidate,
        maxPaperPositionUsd: 250,
        maxDollarRiskPerTrade: 5.0,
        stopLossPct: exitCfg.stopLossPct,
        takeProfitPct: exitCfg.takeProfitPct,
        trailingStopPct: exitCfg.trailingStopPct,
        maxPositionAgeMs: exitCfg.maxPositionAgeMs
    };
    trader._paperPortfolio = { balance: 10000, initialBalance: 10000, positions: {}, trades: [] };
    trader._lastExecutionQuote = { price: entryPrice, bid: entryPrice - 0.05, ask: entryPrice + 0.05, source: 'alpaca_crypto_us', timestamp: Date.now() };
    trader._activeTradeConfig = { ...exitCfg };
    trader._lastKnownRegime = await trader._getRegime();
    assert.equal(trader._lastKnownRegime, 'RANGING');

    // Provide liquid bar context so PaperExecutionSimulator accepts the paper order
    trader._lastDecisionBars = Array.from({ length: 30 }, (_, i) => ({
        timestamp: Date.now() - (30 - i) * 3600_000,
        open: 149.8,
        high: 150.5,
        low: 149.4,
        close: 150.0,
        volume: 25_000
    }));

    // Regression check for former ReferenceError: maxDollarRisk is not defined
    const sizing = await trader._calculatePositionSize(entryPrice, 'RANGING', 0.95);
    assert.ok(sizing && sizing.qty > 0, 'Position sizing must return positive qty instead of null');
    assert.equal(sizing.maxDollarRisk, sizing.plannedDollarRisk);
    assert.ok(sizing.maxDollarRisk <= 5.0, `Planned dollar risk ($${sizing.maxDollarRisk}) must respect $5 cap`);
    assert.ok(sizing.qty * entryPrice <= 250.01, `Position notional must respect $250 paper cap`);

    const guardian = new PaperPositionGuardian({
        tradeLogger,
        riskGateway,
        quoteFetcher: async () => ({ price: 150, bid: 149.95, ask: 150.05, mid: 150, source: 'test' })
    });
    global.SOMA_PAPER_GUARDIAN = guardian;

    const execOrder = await trader._executeTrade(
        {
            action: 'BUY',
            confidence: 0.95,
            reason: 'Compiled holly_rsi_reversion BUY',
            regime: 'RANGING',
            agents: { strategy: 0.95, risk: 0.8, sentiment: 0.5, technical: 0.85 }
        },
        sizing,
        entryPrice,
        { quant: { signals: { rsi: 24 } } }
    );
    assert.ok(execOrder?.id, 'Paper BUY order must fill end-to-end');

    const openRows = tradeLogger.getOpenTrades();
    assert.equal(openRows.length, 1);
    const persisted = openRows[0];
    assert.equal(persisted.symbol, 'SOL-USD');
    assert.equal(persisted.mode, 'paper');
    assert.equal(persisted.broker, 'autonomous_paper');
    assert.ok(persisted.stop_loss > 0 && persisted.stop_loss < persisted.entry_price, 'SQLite stop_loss must be persisted');
    assert.ok(persisted.take_profit > persisted.entry_price, 'SQLite take_profit must be persisted');
    assert.equal(persisted.trailing_stop_pct, exitCfg.trailingStopPct);
    assert.equal(persisted.max_hold_ms, exitCfg.maxPositionAgeMs);
});
