import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// All module persistence (including singleton constructors) stays outside SOMA.
const originalCwd = process.cwd();
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-trading-repair-'));
process.chdir(sandbox);
const { SignalLibrary, signalLibrary, SIGNAL_LEARNING_VERSION } = await import('../server/finance/SignalLibrary.js');
const { TradeLogger } = await import('../server/finance/TradeLogger.js');
const { classifyPaperTrade } = await import('../server/finance/TradeEvidenceScope.js');
const { default: tradeLogger } = await import('../server/finance/TradeLogger.js');
const { SimulationLearningEngine } = await import('../server/finance/SimulationLearningEngine.js');
const { AutonomousTrader } = await import('../server/finance/autonomousTrader.js');
const { MissionControlRuntime } = await import('../server/finance/MissionControlRuntime.js');
const { default: marketData } = await import('../server/finance/marketDataService.js');
const { default: paperSimulator } = await import('../server/finance/PaperExecutionSimulator.js');
const { default: trendGuard } = await import('../server/finance/MultiTimeframeTrendGuard.js');
const { default: mtfFilter } = await import('../server/finance/MultiTimeframeFilter.js');
const { default: alpacaService } = await import('../server/finance/AlpacaService.js');
const { default: notifications } = await import('../server/services/NotificationService.js');
const { default: runtimeSingleton } = await import('../server/finance/MissionControlRuntime.js');
const { TradingPerformanceGuard } = await import('../server/finance/TradingPerformanceGuard.js');
const { ShadowPortfolioLab } = await import('../server/finance/ShadowPortfolioLab.js');
const { backtestBars } = await import('../server/finance/CompiledStrategyBacktester.js');
const { assessPaperLearningContinuation, currentPaperLearningConfig } = await import('../server/finance/PaperLearningPolicy.js');
const { timeframeDurationMs, assessDecisionDataFreshness } = await import('../server/finance/TradingDataFreshness.js');

test.after(() => { tradeLogger.db?.close(); process.chdir(originalCwd); });
const model = () => new SignalLibrary({ load: false, weightsFile: path.join(sandbox, 'unit-weights.json') });

test('object signals reward correct direction and penalize the opposite on a winning long', () => {
    const lib = model();
    lib.recordOutcome({ rsi: { score: 0.8 }, sma: { score: -0.8 }, momentum: { score: 0 } }, 0.01, { side: 'buy', tradeId: 1 });
    assert.equal(lib.getWeights().rsi, 1.04);
    assert.equal(lib.getWeights().sma, 0.96);
    assert.equal(lib.getWeights().momentum, 1);
});

test('profitable shorts reward bearish signals; losses penalize the entry direction', () => {
    const lib = model();
    lib.recordOutcome({ rsi: -0.8, sma: 0.8 }, 0.01, { side: 'sell', tradeId: 2 });
    assert.equal(lib.getWeights().rsi, 1.04);
    assert.equal(lib.getWeights().sma, 0.96);
    const losing = model();
    losing.recordOutcome({ rsi: { score: 0.8 }, sma: { score: -0.8 } }, -0.01, { side: 'long' });
    assert.equal(losing.getWeights().rsi, 0.96);
    assert.equal(losing.getWeights().sma, 1.04);
});

test('invalid, neutral, attribution, and closing-time IV do not poison learning', () => {
    const lib = model();
    lib._lastIVScore = 0.99;
    const before = lib.getWeights();
    assert.equal(lib.recordOutcome({ rsi: NaN, sma: {}, attribution: { score: 5 } }, 0.01), false);
    assert.equal(lib.recordOutcome({ rsi: 0.8 }, NaN), false);
    lib.recordOutcome({ rsi: 0.1, sma: -0.1 }, 0.01);
    lib.recordOutcome({ rsi: 0.8 }, 0);
    assert.deepEqual(lib.getWeights(), before);
});

test('closed trade IDs are deduplicated across restarts, including out-of-order closes', () => {
    const file = path.join(sandbox, 'deduplicated.json');
    const lib = new SignalLibrary({ weightsFile: file });
    lib.recordOutcome({ rsi: 0.8 }, 0.01, { tradeId: 20 });
    lib.saveWeights();
    const resumed = new SignalLibrary({ weightsFile: file });
    assert.equal(resumed.recordOutcome({ rsi: 0.8 }, 0.01, { tradeId: 20 }), false);
    assert.equal(resumed.recordOutcome({ rsi: 0.8 }, 0.01, { tradeId: 10 }), true);
    assert.ok(Math.abs(resumed.getWeights().rsi - 1.0816) < 1e-12);
});

test('corrupted legacy weights are archived and rebuilt without changing trade history', () => {
    const file = path.join(sandbox, 'legacy.json');
    fs.writeFileSync(file, JSON.stringify({ weights: { rsi: 2, sma: 2 } }));
    const lib = new SignalLibrary({ weightsFile: file });
    assert.equal(lib.getWeights().rsi, 1);
    lib.recordOutcome({ rsi: { score: 1 } }, -0.01, { tradeId: 1 });
    lib.saveWeights();
    assert.equal(JSON.parse(fs.readFileSync(file)).learningVersion, SIGNAL_LEARNING_VERSION);
    const backup = fs.readdirSync(sandbox).find(name => name.startsWith('legacy.json.pre-v2-'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(sandbox, backup))).weights.rsi, 2);
});

test('ledger learning derives net fractional return from dollars, preserves side, and tolerates malformed scores', () => {
    const logger = new TradeLogger(path.join(sandbox, 'units.db'));
    logger.initialize();
    const id = logger.logTradeEntry({ symbol: 'TEST', side: 'sell', qty: 2, entryPrice: 100, signalScores: { rsi: { score: -1 } } });
    logger.logTradeExit(id, { exitPrice: 99, pnl: 1, pnlPct: 12345 });
    const rows = logger.getClosedTradesWithSignalScores();
    assert.equal(rows[0].netReturn, 0.005);
    assert.equal(rows[0].side, 'sell');
    logger.db.prepare('UPDATE trades SET signal_scores_json = ? WHERE id = ?').run('invalid json', id);
    assert.equal(logger.getClosedTradesWithSignalScores()[0].signalScores, null);
    logger.db.close();
});

test('the first closed paper trade teaches immediately, below the parameter tuning minimum', async t => {
    const engine = new SimulationLearningEngine();
    const rows = [{ id: 345, side: 'buy', netReturn: 0.01, signalScores: { rsi: { score: 0.8 } } }];
    t.mock.method(tradeLogger, 'getClosedTradesWithSignalScores', () => rows);
    t.mock.method(tradeLogger, 'getClosedTrades', () => rows);
    t.mock.method(signalLibrary, 'saveWeights', () => {});
    const before = signalLibrary.getWeights().rsi;
    const result = await engine.runLearningCycle();
    assert.equal(result.skipped, true); // Tuning is gated; feedback is not.
    assert.equal(signalLibrary.getWeights().rsi, before * 1.04);
    await engine.runLearningCycle();
    assert.equal(signalLibrary.getWeights().rsi, before * 1.04);
});

function traderWithPosition() {
    const trader = new AutonomousTrader();
    trader.symbol = 'SOL-USD';
    trader.isRunning = true;
    trader.paperMode = true;
    trader.strategySelectionMode = 'manual';
    trader._paperPortfolio = { balance: 10000, positions: {}, trades: [] };
    trader._logDecision = () => {};
    trader._recordRuntimeLifecycle = () => {};
    trader._adjustInterval = () => {};
    trader._syncPositions = async () => {};
    trader._getRegime = async () => 'RANGING';
    trader._openPositions = [{ symbol: 'SOL-USD', side: 'long', entryPrice: 100, qty: 1 }];
    return trader;
}

function mockMarket(t) {
    const bars = Array.from({ length: 100 }, (_, i) => ({ timestamp: Date.now() - (100 - i) * 300000, open: 100, high: 101, low: 99, close: 100, volume: 10 }));
    t.mock.method(marketData, 'getDecisionBars', async () => bars);
    t.mock.method(marketData, 'getLatestPrice', async () => ({ price: 101, bid: 100.99, ask: 101.01, timestamp: Date.now(), source: 'alpaca_crypto_us' }));
    t.mock.method(alpacaService, 'getCryptoQuote', symbol => marketData.getLatestPrice(symbol));
    t.mock.method(marketData, 'validateDataQuality', () => ({ valid: true }));
    return bars;
}

test('signal exit bypasses trend, cooldown, and sizing entry gates', async t => {
    mockMarket(t);
    const trader = traderWithPosition();
    trader._managePosition = async () => false;
    trader._getFastAnalysis = async () => ({ strategy: { recommendation: 'SELL' } });
    trader._generateSignal = () => ({ action: 'SELL', confidence: 0.8 });
    trader._lastTradeTime.set(trader.symbol, Date.now());
    trader._calculatePositionSize = () => { assert.fail('exit reached entry sizing'); };
    t.mock.method(trendGuard, 'validateTrendAlignment', () => { assert.fail('exit reached trend filter'); });
    let close;
    trader._closePosition = async (...args) => { close = args; return { accepted: true }; };
    await trader._runCycle();
    assert.equal(close[1], 'SIGNAL_EXIT');
    assert.equal(close[2], 101); // Current quote, not candle close.
});

test('open position protection still runs when candle retrieval fails', async t => {
    mockMarket(t);
    t.mock.method(marketData, 'getDecisionBars', async () => { throw new Error('candle service down'); });
    const trader = traderWithPosition();
    let managed = false;
    trader._managePosition = async (_, price) => { managed = price === 101; return true; };
    await trader._runCycle();
    assert.equal(managed, true);
});

test('range entries are not vetoed by the contradictory trend filter', async t => {
    mockMarket(t);
    const trader = traderWithPosition();
    trader._openPositions = [];
    trader._getFastAnalysis = async () => ({ strategy: { recommendation: 'BUY' } });
    trader._generateSignal = () => ({ action: 'BUY', confidence: 0.8 });
    t.mock.method(trendGuard, 'validateTrendAlignment', () => { assert.fail('range entry reached trend filter'); });
    t.mock.method(mtfFilter, 'confirmSignal', () => { assert.fail('range entry reached MTF filter'); });
    trader._lastTradeTime.set(trader.symbol, Date.now()); // End safely at cooldown.
    await trader._runCycle();
    assert.equal(trader._stats.errors, 0);
});

test('manual experiments and open positions cannot be hot-swapped by research hunts', () => {
    const trader = traderWithPosition();
    const config = trader.config;
    trader.applyRuntimeProfile({ config: { minConfidence: 0.01 }, preset: 'unrelated' });
    assert.equal(trader.config, config);
    trader._openPositions = [];
    trader.applyRuntimeProfile({ config: { minConfidence: 0.01 }, preset: 'unrelated' });
    assert.equal(trader.config, config);
    const runtime = new MissionControlRuntime();
    runtime.hydrateFromMarketLab = () => {};
    runtime.state.activeStrategy = { strategyId: 'full_aggression', source: 'hunt' };
    const profile = runtime.getActiveExecutionProfile({ symbol: 'SOL-USD', preset: 'standard_portfolio', baseConfig: { strategySelectionMode: 'manual' } });
    assert.equal(profile.activeStrategy, null);
    assert.equal(profile.config.takeProfitPct, 0.05);
});

test('spot-crypto short entries and duplicate positions are rejected before simulating fills', async t => {
    const trader = traderWithPosition();
    t.mock.method(paperSimulator, 'simulateFill', () => { assert.fail('unsupported order reached fill simulator'); });
    assert.equal(await trader._executePaperOrder({ action: 'SELL' }, { qty: 1 }, 100), null);
});

test('frozen entry stop survives changing regimes and rejected closes remain open', async () => {
    const trader = traderWithPosition();
    const position = { ...trader._openPositions[0], exitConfig: { stopLossPct: 0.01, takeProfitPct: 0.08, trailingStopPct: 0.03 } };
    trader._activeTradeConfig.stopLossPct = 0.08;
    let closeReason;
    trader._closePosition = async (_, reason) => { closeReason = reason; return null; };
    assert.equal(await trader._managePosition(position, 98), false);
    assert.equal(closeReason, 'STOP_LOSS');
});

test('four-hour bars and future timestamps are handled correctly', () => {
    assert.equal(timeframeDurationMs('4H'), 14400000);
    assert.equal(assessDecisionDataFreshness([{ timestamp: Date.now() + 60000 }]).validForEntry, false);
});

test('price cache preserves the source timestamp and bid/ask metadata', async t => {
    const quote = { price: 100, bid: 99, ask: 101, spreadBps: 200, timestamp: new Date(Date.now() - 300000).toISOString(), source: 'test' };
    marketData.priceCache.clear();
    marketData._failedCache.clear();
    t.mock.method(marketData, '_fetchLatestPrice', async () => quote);
    await marketData.getLatestPrice('TEST-USD');
    const cached = await marketData.getLatestPrice('TEST-USD');
    assert.equal(cached.timestamp, quote.timestamp);
    assert.equal(cached.bid, 99);
    assert.equal(cached.source, 'test');
    assert.equal(assessDecisionDataFreshness([cached], { maxAgeMs: 60000 }).validForEntry, false);
});

test('Alpaca execution quotes use the credential shape returned by loadCredentials', async t => {
    t.mock.method(alpacaService, '_checkConnection', () => { assert.fail('read-only data must not depend on account connection'); });
    t.mock.method(alpacaService, '_checkRateLimit', () => {});
    t.mock.method(alpacaService, 'loadCredentials', () => ({ apiKey: 'test-key', apiSecret: 'test-secret' }));
    t.mock.method(globalThis, 'fetch', async (_, options) => {
        assert.equal(options.headers['APCA-API-SECRET-KEY'], 'test-secret');
        return { ok: true, json: async () => ({ quotes: { 'SOL/USD': { bp: 99, ap: 101, t: '2026-09-08T12:00:00Z' } } }) };
    });
    const quote = await alpacaService.getCryptoQuote('SOL-USD');
    assert.equal(quote.price, 100);
    assert.equal(quote.source, 'alpaca_crypto_us');
});

test('Alpaca decision candles request the newest data, paginate, and restore chronological order', async t => {
    t.mock.method(alpacaService, 'loadCredentials', () => ({ apiKey: 'test-key', apiSecret: 'test-secret' }));
    const bar = hour => ({ t: `2026-09-08T${hour}:00:00Z`, o: 100, h: 102, l: 99, c: 101, v: 250 });
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (input, options) => {
        const url = new URL(input);
        assert.equal(url.pathname, '/v1beta3/crypto/us/bars');
        assert.equal(url.searchParams.get('symbols'), 'SOL/USD');
        assert.equal(url.searchParams.get('timeframe'), '4Hour');
        assert.equal(url.searchParams.get('sort'), 'desc');
        assert.equal(options.headers['APCA-API-SECRET-KEY'], 'test-secret');
        calls++;
        if (calls === 1) return { ok: true, json: async () => ({ bars: { 'SOL/USD': [bar('20'), bar('16')] }, next_page_token: 'older' }) };
        assert.equal(url.searchParams.get('page_token'), 'older');
        return { ok: true, json: async () => ({ bars: { 'SOL/USD': [bar('12')] } }) };
    });
    const bars = await marketData.getAlpacaCryptoBars('SOL-USD', '4H', 3);
    assert.equal(calls, 2);
    assert.equal(bars.length, 3);
    assert.equal(bars[0].timestamp, Date.parse('2026-09-08T12:00:00Z'));
    assert.ok(bars.every(bar => bar.source === 'alpaca_crypto_us' && bar.volume === 250));
});

test('crypto decision candles prefer the execution venue before cross-exchange fallbacks', async t => {
    const connected = alpacaService.isConnected;
    alpacaService.isConnected = false;
    t.after(() => { alpacaService.isConnected = connected; });
    t.mock.method(alpacaService, 'hasStoredCredentials', () => true);
    t.mock.method(marketData, '_isProviderAvailable', () => true);
    const expected = [{ timestamp: Date.now(), open: 100, high: 101, low: 99, close: 100, volume: 10, source: 'alpaca_crypto_us' }];
    t.mock.method(marketData, 'getAlpacaCryptoBars', async (symbol, timeframe, limit) => {
        assert.equal(symbol, 'SOL-USD');
        assert.equal(timeframe, '4H');
        assert.equal(limit, 100);
        return expected;
    });
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('Fallback must not be used'); });
    assert.deepEqual(await marketData.getCryptoBars('SOL-USD', '4Hour', 100), expected);
});

test('fallback last-trade prices cannot stand in for an executable crypto quote', async t => {
    mockMarket(t);
    t.mock.method(marketData, 'getLatestPrice', async () => ({ price: 101, timestamp: Date.now(), source: 'binance_us', executionEligible: false }));
    const trader = traderWithPosition();
    trader._openPositions = [];
    trader._getFastAnalysis = async () => { assert.fail('unexecutable quote reached entry analysis'); };
    let reason;
    trader._logDecision = (_, action, text) => { if (action === 'SKIP') reason = text; };
    await trader._runCycle();
    assert.equal(reason, 'Fresh execution quote unavailable');
    assert.equal(trader._lastExecutionQuote, null);
});

test('crypto quote retrieval rejects missing source timestamps instead of manufacturing freshness', async t => {
    t.mock.method(alpacaService, '_checkRateLimit', () => {});
    t.mock.method(alpacaService, 'loadCredentials', () => ({ apiKey: 'test', apiSecret: 'test' }));
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ quotes: { 'SOL/USD': { bp: 99, ap: 101 } } }) }));
    await assert.rejects(alpacaService.getCryptoQuote('SOL-USD'), /timestamp/);
});

test('stream heartbeat and authentication wait for their own socket to open', () => {
    let sends = 0;
    const stream = { conn: { readyState: 0 }, ping: () => ++sends, authenticate: () => ++sends };
    alpacaService._guardStreamSocket(stream);
    stream.ping();
    stream.authenticate();
    assert.equal(sends, 0);
    stream.conn.readyState = 1;
    stream.ping();
    stream.authenticate();
    assert.equal(sends, 2);
    stream.conn.readyState = 3;
    stream.ping();
    assert.equal(sends, 2);
});

test('paper round trip preserves entry evidence, accounts for both fees, and learns exactly once', async t => {
    if (!tradeLogger.db) tradeLogger.initialize();
    t.mock.method(notifications, 'sendTradeNotification', async () => {});
    t.mock.method(runtimeSingleton, 'recordStrategyOutcome', () => {});
    t.mock.method(signalLibrary, 'saveWeights', () => {});
    const trader = traderWithPosition();
    trader._openPositions = [];
    trader.preset = 'standard_portfolio';
    trader.config.strategyVersion = 'test-repaired-v2';
    trader.config.timeframe = '4H';
    trader._runtimeSessionId = 'test-runtime-session';
    trader._lastDecisionBars = mockMarket(t);
    trader._lastExecutionQuote = { price: 100, spreadBps: 8, timestamp: Date.now() };
    trader._activeTradeConfig = { stopLossPct: 0.02, takeProfitPct: 0.05, trailingStopPct: 0.02 };
    const originalRejectProbability = paperSimulator.config.rejectProbability;
    paperSimulator.config.rejectProbability = 0;
    t.after(() => { paperSimulator.config.rejectProbability = originalRejectProbability; });
    await trader._executeTrade({ action: 'BUY', confidence: 0.8 }, { qty: 1 }, 100, {
        quant: { signals: { rsi: { score: 0.8 }, sma: { score: -0.8 } } }, sentiment: { ivScore: 0.25 }
    });
    const position = trader._paperPortfolio.positions['SOL-USD'];
    assert.equal(position.exitConfig.stopLossPct, 0.02);
    const firstFee = position.fees;
    // Runtime management receives a projected position that used to omit fees.
    const projected = { ...trader._openPositions[0] };
    delete projected.fees;
    await trader._managePosition(projected, 98.5);
    assert.equal(position.dca.safetyOrdersFilled, 1);
    assert.ok(position.fees > firstFee);
    // A fresh contrary signal must not replace the original entry snapshot.
    await trader._executeTrade({ action: 'SELL', confidence: 0.8 }, { qty: 1 }, 105, {
        quant: { signals: { rsi: { score: -0.8 }, sma: { score: 0.8 } } }
    });
    const row = tradeLogger.db.prepare('SELECT * FROM trades WHERE id = ?').get(position.tradeId);
    assert.equal(row.status, 'closed');
    assert.equal(row.strategy_version, 'test-repaired-v2');
    assert.equal(JSON.parse(row.signal_scores_json).rsi.score, 0.8);
    assert.equal(JSON.parse(row.signal_scores_json).optionsIV, 0.25);
    assert.ok(row.entry_fee > 0 && row.exit_fee > 0);
    const evidence = classifyPaperTrade(row);
    assert.equal(evidence.eligible, true, JSON.stringify(evidence));
    const receipt = JSON.parse(row.paper_integrity_json);
    assert.equal(receipt.stages.length, 14);
    t.diagnostic(JSON.stringify({ producer: 'autonomous_paper', tradeId: row.id, orderId: row.order_id,
        receiptId: receipt.stages.at(-1).id, stages: receipt.stages.length, status: receipt.pnlReconciliationStatus }));
    assert.ok(Math.abs(row.pnl - ((row.exit_price - row.entry_price) * row.qty - row.entry_fee - row.exit_fee)) < 1e-9);
    assert.ok(Math.abs(trader._paperPortfolio.balance - (10000 + row.pnl)) < 1e-9);
    assert.equal(trader._openPositions.length, 0);
    const engine = new SimulationLearningEngine();
    const before = signalLibrary.getWeights().rsi;
    assert.equal(engine._updateSignalWeightsFromDB(), 1);
    assert.equal(engine._updateSignalWeightsFromDB(), 0);
    assert.equal(signalLibrary.getWeights().rsi, before * 1.04);
});

test('repaired paper version has its own evidence; live guards retain historical losses', () => {
    const rows = Array.from({ length: 10 }, (_, id) => ({ id, strategy: 'standard_portfolio', strategy_version: 'legacy', symbol: 'SOL-USD', pnl: -10, status: 'closed' }));
    const guard = new TradingPerformanceGuard({ tradeSource: { db: {}, getClosedTrades: () => rows } });
    const query = { symbol: 'SOL-USD', strategyId: 'standard_portfolio', strategyVersion: 'repaired-v2' };
    assert.equal(guard.evaluate({ ...query, paperOnly: true }).allowed, true);
    assert.equal(guard.evaluate(query).allowed, false);
    assert.equal(guard.evaluate({ ...query, strategyVersion: 'legacy', paperOnly: true }).allowed, false);
});

test('rejected simulation winners do not mutate the active scalping configuration', () => {
    const engine = new SimulationLearningEngine();
    assert.equal(engine.learnFromSimulation({ strategy: { id: 'full_aggression' }, metrics: { trades: 1000, winRate: 0.95 }, dataSource: 'synthetic' }).skipped, true);
});

test('paper learning migration cannot carry live authority or a stale version forward', () => {
    const config = currentPaperLearningConfig({ strategyVersion: 'old', strategyIdentityKey: 'old', forcePaper: false, liveTradingEnabled: true });
    assert.equal(config.strategyVersion, undefined);
    assert.equal(config.forcePaper, true);
    assert.equal(config.paperMode, true);
    assert.equal(config.liveTradingEnabled, false);
});

test('flat losing canaries and unqualified legacy auto sessions cannot restart', () => {
    const canary = { selectedBy: 'paper_learning_canary', strategySelectionMode: 'manual' };
    assert.equal(assessPaperLearningContinuation({ config: canary, performanceVerdict: { allowed: false } }).allowed, false);
    assert.equal(assessPaperLearningContinuation({ config: canary, performanceVerdict: { allowed: true } }).allowed, true);
    assert.equal(assessPaperLearningContinuation({ config: { strategySelectionMode: 'auto' } }).allowed, false);
    assert.equal(assessPaperLearningContinuation({ config: { selectedBy: 'offline_forward_qualified', strategySelectionMode: 'manual' } }).allowed, true);
});

test('open positions retain exit protection even when their entry recipe is quarantined', () => {
    const result = assessPaperLearningContinuation({
        config: { selectedBy: 'paper_learning_canary', strategySelectionMode: 'manual' },
        hasOpenPosition: true,
        performanceVerdict: { allowed: false }
    });
    assert.deepEqual(result, { allowed: true, reason: 'protect_open_position' });
});

test('shadow replay carries positions across batches and uses the actual entry notional', () => {
    const candidate = {
        id: 'batch-fixture', strategyId: 'trend', symbol: 'BTC-USD',
        compiledStrategy: { paperOnly: true, dsl: {
            entry: { mode: 'trend', direction: 'long_only', fastWindow: 6, slowWindow: 18, minMomentum: 0.001 },
            exit: { stopLossPct: 0.02, takeProfitPct: 0.05, trailingStopPct: 0.015, maxPositionAgeMs: 48 * 3600000 },
            sizing: { maxPositionPct: 0.03, maxPaperTradeValue: 250 },
            execution: { timeframe: '1H', style: 'taker_market' }
        } }
    };
    const bars = Array.from({ length: 160 }, (_, i) => {
        const price = 100 + i * 0.2;
        return { timestamp: 1700000000000 + i * 3600000, open: price, close: price, high: price + 0.1, low: price - 0.1, volume: 1000 };
    });
    const whole = new ShadowPortfolioLab({ statePath: path.join(sandbox, 'whole-shadow.json'),
        now: () => bars[59].timestamp });
    const splitPath = path.join(sandbox, 'split-shadow.json');
    let split = new ShadowPortfolioLab({ statePath: splitPath, now: () => bars[59].timestamp });
    whole.replayCandidate(candidate, bars.slice(0, 60));
    split.replayCandidate(candidate, bars.slice(0, 60));
    // This batch ends with an open position; it is not a closed paper trade.
    assert.equal(split.replayCandidate(candidate, bars.slice(0, 65)).closedTrades, 0);
    split = new ShadowPortfolioLab({ statePath: splitPath, now: () => bars[59].timestamp });
    for (let end = 70; end <= 160; end += 5) split.replayCandidate(candidate, bars.slice(0, end));
    whole.replayCandidate(candidate, bars);
    const actual = split.state.candidates[candidate.id].closedTrades;
    assert.ok(actual.length > 0);
    assert.deepEqual(actual, whole.state.candidates[candidate.id].closedTrades);
    assert.ok(actual.every(trade => trade.notional > 200 && Math.abs(trade.return) < 0.1));
    const expected = backtestBars({ bars, candidate, includeTrades: true, tradeStartIndex: 60 }).tradeLedger.filter(trade => trade.exitReason !== 'end_of_data');
    assert.equal(actual.length, expected.length);
    assert.equal(actual[0].return, expected[0].netReturn);
    assert.equal(actual[0].notional, expected[0].entryNotional);
});

test('old shadow observations are excluded from readiness and retained during migration', () => {
    const lab = new ShadowPortfolioLab({ statePath: path.join(sandbox, 'legacy-shadow.json') });
    const candidate = { id: 'legacy', strategyId: 'trend', symbol: 'BTC-USD' };
    lab.state.candidates.legacy = { id: 'legacy', candidate, closedTrades: [{ pnl: 100, return: 100 }], lastEvaluatedBar: 1700000000000 };
    assert.equal(lab.status('legacy').closedTrades, 0);
    lab.replayCandidate(candidate, [{ timestamp: 1700003600000 }]);
    assert.equal(lab.status('legacy').legacyExcludedTrades, 1);
    assert.equal(lab.status('legacy').prospectiveClosedTrades, 0);
});

test('version-two shadow results cannot become prospective evidence after a delayed cache refresh', () => {
    const fixture = { id: 'old-v2', strategyId: 'trend', symbol: 'BTC-USD' };
    const enrollment = 1700100000000;
    const lab = new ShadowPortfolioLab({ statePath: path.join(sandbox, 'v2-shadow.json'),
        now: () => enrollment });
    lab.state.candidates[fixture.id] = {
        id: fixture.id, candidate: fixture, replayVersion: 2,
        closedTrades: [{ pnl: 5, return: 0.05, source: 'prospective_shadow_replay' }],
        lastEvaluatedBar: 1700000000000
    };
    assert.equal(lab.status(fixture.id).closedTrades, 0);
    const migrated = lab.replayCandidate(fixture, [{ timestamp: 1700003600000 }]);
    assert.equal(migrated.closedTrades, 0);
    assert.equal(migrated.legacyExcludedTrades, 1);
    assert.equal(migrated.prospectiveStartTimestamp, enrollment);
});
