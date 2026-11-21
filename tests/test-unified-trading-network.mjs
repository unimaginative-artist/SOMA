import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
    CANONICAL_REGIMES,
    normalizeRegime,
    toHollyRegime,
    regimeMatchesAllowed,
    isCryptoSymbol,
    classifyStrategyArchetype
} from '../server/finance/RegimeTaxonomy.js';
import { MarketRegimeDetector } from '../server/finance/MarketRegimeDetector.js';
import { signalLibrary } from '../server/finance/SignalLibrary.js';
import tradingFeatureEnricher from '../server/finance/TradingFeatureEnricher.js';
import microstructurePipeline from '../server/finance/TradingMicrostructurePipeline.js';
import { TradingPerformanceGuard } from '../server/finance/TradingPerformanceGuard.js';
import tradeLogger, { TradeLogger } from '../server/finance/TradeLogger.js';
import paperSimulator from '../server/finance/PaperExecutionSimulator.js';
import { AutonomousTrader } from '../server/finance/autonomousTrader.js';
import { ShadowPortfolioLab } from '../server/finance/ShadowPortfolioLab.js';
import { HollyPlaybookEngine } from '../server/finance/HollyPlaybookEngine.js';
import { TradingMissionController } from '../server/finance/TradingMissionController.js';
import { ecosystemCandidate } from '../server/finance/TradingEcosystemCatalog.js';
import { missionConfig } from '../server/finance/TradingMissionPolicy.js';
import { vwapExecutor } from '../server/finance/VWAPExecutor.js';
import { eligiblePaperTrade, eligibleSpotPaperTrade } from '../server/finance/TradeEvidenceScope.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-unified-trading-net-'));
test.after(() => {
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {}
});

test('1. RegimeTaxonomy & MarketRegimeDetector unify canonical regimes and Wilder ADX(14)', () => {
    assert.equal(CANONICAL_REGIMES.TRENDING_UP, 'TRENDING_UP');
    assert.equal(normalizeRegime('trending_bull'), 'TRENDING_UP');
    assert.equal(normalizeRegime('trending_bear'), 'TRENDING_DOWN');
    assert.equal(normalizeRegime('high_volatility'), 'VOLATILE');
    assert.equal(normalizeRegime('mean_reverting'), 'RANGING');
    assert.equal(toHollyRegime('TRENDING_UP'), 'trending_bull');
    assert.equal(regimeMatchesAllowed('TRENDING_UP', ['trending_bull']), true);
    assert.equal(isCryptoSymbol('SOL-USD'), true);
    assert.equal(isCryptoSymbol('AAPL'), false);
    assert.equal(classifyStrategyArchetype('rsi_reversion'), 'mean_reversion');
    assert.equal(classifyStrategyArchetype('volatility_breakout'), 'breakout');
    assert.equal(classifyStrategyArchetype('slow_trend'), 'trend');

    const detector = new MarketRegimeDetector();
    const bars = Array.from({ length: 80 }, (_, i) => {
        const base = 100 * Math.pow(1.008, i);
        return {
            timestamp: Date.now() - (80 - i) * 24 * 3600_000,
            open: base * 0.997,
            high: base * 1.006,
            low: base * 0.994,
            close: base,
            volume: 1000 + i * 10
        };
    });
    const classified = detector._classify(bars, 'SOL-USD');
    assert.equal(classified.regime, 'TRENDING_UP');
    assert.ok(Number.isFinite(classified.adx) && classified.adx > 25, `Expected Wilder ADX > 25 on strong trend, got ${classified.adx}`);
});

test('2. TradingFeatureEnricher + SignalLibrary 10-signal ensemble & bounded adaptive weights', async () => {
    const now = Date.now();
    const rawBars = Array.from({ length: 65 }, (_, i) => {
        const close = 100 + i * 0.35 + Math.sin(i * 0.4) * 0.3;
        return {
            timestamp: now - (65 - i) * 60_000,
            open: close - 0.15,
            high: close + 0.4,
            low: close - 0.4,
            close,
            volume: 500 + (i % 7) * 50
        };
    });

    microstructurePipeline._hydratedTail = true;
    microstructurePipeline._ringBufferBySymbol.delete('BTC-USD');
    microstructurePipeline._ingestRows([{
        symbol: 'BTC-USD',
        sampledAt: now - 30_000,
        bid: 122.4,
        ask: 122.5,
        spreadBps: 8.1,
        orderBookImbalance: 0.42,
        source: 'alpaca_crypto_us'
    }]);
    tradingFeatureEnricher._carryCache.set('BTC-USD', {
        rows: [{ symbol: 'BTC-USD', timestamp: now - 3600_000, fundingRate: 0.0001 }],
        summary: { fundingRate: 0.0001, fundingZScore: 0.2, crowdingScore: 0 },
        loadedAt: now
    });

    const enriched = await tradingFeatureEnricher.enrichRuntimeBars({
        symbol: 'BTC-USD',
        bars: rawBars,
        timeframe: '1Min',
        liveQuote: { bid: 122.4, ask: 122.5, source: 'alpaca_crypto_us' }
    });
    assert.equal(enriched.length, rawBars.length);
    assert.equal(enriched.at(-1).orderBookImbalance, 0.42);
    assert.equal(enriched.at(-1).fundingRate, 0.0001);

    const analysis = signalLibrary.analyze(enriched, enriched.at(-1).close, { symbol: 'BTC-USD', regime: 'TRENDING_UP' });
    assert.ok(analysis.signals.microstructure, 'microstructure signal must be active');
    assert.ok(analysis.signals.priceAction, 'priceAction signal must be active');
    assert.equal(Object.keys(analysis.signals).length, 10);

    // Verify 60 outcome updates never decay mean weight toward the 0.2 floor
    const snapshot = structuredClone(signalLibrary._weights);
    const prevHistory = [...signalLibrary._outcomeHistory];
    const prevSaves = signalLibrary._outcomesSinceLastSave;
    signalLibrary._weights = {
        rsi: 1.0, sma: 1.0, momentum: 1.0, vpt: 1.0, bollinger: 1.0,
        macd: 1.0, breakout: 1.0, microstructure: 1.0, volumeSurge: 1.0,
        priceAction: 1.0, optionsIV: 1.0
    };
    try {
        for (let i = 0; i < 60; i++) {
            signalLibrary._outcomesSinceLastSave = 0;
            signalLibrary.recordOutcome(analysis.signals, i % 2 === 0 ? 0.02 : -0.02);
        }
        const weights = Object.values(signalLibrary.getWeights());
        const meanWeight = weights.reduce((a, b) => a + b, 0) / weights.length;
        assert.ok(meanWeight > 0.7 && meanWeight < 1.3, `Expected normalized mean weight ~1.0, got ${meanWeight}`);
    } finally {
        signalLibrary._weights = snapshot;
        signalLibrary._outcomeHistory = prevHistory;
        signalLibrary._outcomesSinceLastSave = prevSaves;
    }
});

test('3. TradingPerformanceGuard.evaluateTradeRisk fixes 2.0R IEEE-754 boundary & enforces archetype regime matrix', () => {
    const guard = new TradingPerformanceGuard({ tradeSource: { getClosedTrades: () => [] } });

    // 100 -> TP 102 / SL 99 is exact 2.0R (used to fail with 1.999999999999993)
    const exact2R = guard.evaluateTradeRisk({
        action: 'BUY',
        entryPrice: 100.0000001,
        stopLoss: 99.0000001,
        takeProfit: 102.0000001,
        regime: 'BULL_TREND',
        adx: 31.4,
        strategyId: 'slow_trend'
    });
    assert.equal(exact2R.allowed, true, `Exact 2.0R trend trade in BULL_TREND must pass: ${exact2R.reasons?.join('; ')}`);

    // RANGING blocks trend-following, allows mean-reversion
    const trendInRange = guard.evaluateTradeRisk({
        action: 'BUY',
        entryPrice: 100,
        stopLoss: 99,
        takeProfit: 102.5,
        regime: 'RANGING',
        adx: 16,
        strategyId: 'slow_trend'
    });
    assert.equal(trendInRange.allowed, false);

    const mrInRange = guard.evaluateTradeRisk({
        action: 'BUY',
        entryPrice: 100,
        stopLoss: 99,
        takeProfit: 102.5,
        regime: 'RANGING',
        adx: 16,
        strategyId: 'rsi_reversion'
    });
    assert.equal(mrInRange.allowed, true);

    // CRASH blocks BUY entries
    const buyInCrash = guard.evaluateTradeRisk({
        action: 'BUY',
        entryPrice: 100,
        stopLoss: 98,
        takeProfit: 106,
        regime: 'CRASH',
        adx: 45,
        strategyId: 'rsi_reversion'
    });
    assert.equal(buyInCrash.allowed, false);
});

test('4. Unified Execution: ecosystemLane honors Smart DCA SO1/SO2, syncs SQLite TradeLogger, and arms Trailing Stop only after positive excursion', async t => {
    const dbPath = path.join(sandbox, 'unified-dca-trades.db');
    const tempLogger = new TradeLogger(dbPath);
    tempLogger.initialize();

    const tradeRowId = tempLogger.logTradeEntry({
        orderId: 'ord_dca_1',
        symbol: 'ETH-USD',
        side: 'buy',
        qty: 0.35,
        entryPrice: 100,
        entryFee: 0.0875,
        strategy: 'ecosystem_holding',
        strategyVersion: 'ecosystem-holding-eth'
    });
    assert.ok(tradeRowId > 0);

    // Verify SQLite DCA fill sync updates qty, blended VWAP entry_price, and cumulative entry_fee
    const updated = tempLogger.updateTradeDcaFill(tradeRowId, {
        qty: 0.675,
        entryPrice: 99.2778,
        filledPrice: 99.2778,
        entryFee: 0.1677,
        safetyOrdersFilled: 1
    });
    assert.equal(updated, true);
    const openTrades = tempLogger.getOpenTrades();
    assert.equal(openTrades.length, 1);
    assert.equal(openTrades[0].qty, 0.675);
    assert.equal(openTrades[0].entry_price, 99.2778);
    assert.equal(openTrades[0].entry_fee, 0.1677);

    // Verify AutonomousTrader with ecosystemLane executes SO1 on dip and arms trailing stop only after excursion
    const trader = new AutonomousTrader();
    trader.symbol = 'ETH-USD';
    trader.isRunning = true;
    trader.paperMode = true;
    trader._logDecision = () => {};
    const dcaState = {
        enabled: true,
        baseOrderPrice: 100,
        targetTotalQty: 1.0,
        maxSafetyOrders: 2,
        safetyOrdersFilled: 0,
        orders: []
    };
    const exitCfg = {
        stopLossPct: 0.035,
        takeProfitPct: 0.04,
        trailingStopPct: 0.01,
        maxPositionAgeMs: 6 * 3600_000
    };
    tradeLogger.useDatabasePath(path.join(sandbox, 'unified-trader-receipts.db'), { recordEvidence: false });
    const priorRejectProbability = paperSimulator.config.rejectProbability;
    paperSimulator.config.rejectProbability = 0;
    t.after(() => {
        tradeLogger.close();
        tempLogger.close();
        paperSimulator.config.rejectProbability = priorRejectProbability;
    });
    const fill = paperSimulator.simulateFill({ symbol: 'ETH-USD', side: 'buy', qty: 0.35, referencePrice: 100 });
    const durableId = tradeLogger.logTradeEntry({
        orderId: fill.orderId, symbol: fill.symbol, side: fill.side, qty: fill.filledQty, filledPrice: fill.filledPrice, entryFee: fill.fee,
        strategy: 'ecosystem_holding', mode: 'paper', broker: 'autonomous_paper', paperFill: fill,
        attribution: { strategyId: 'ecosystem_holding', strategyVersion: 'fixture-v1', symbol: fill.symbol,
            timeframe: '4H', signalSource: 'unified-trading-fixture', parameterHash: crypto.createHash('sha256').update('fixture').digest('hex'),
            ruleVersion: 'fixture-v1', runId: 'unified-trading-fixture', executionMode: 'paper' },
        paperAdmission: { source: 'RiskGateway', admitted: true, checkedAt: new Date().toISOString() }
    });
    assert.ok(durableId > 0);
    const position = {
        symbol: 'ETH-USD',
        side: 'long',
        qty: 0.35,
        entryPrice: fill.filledPrice,
        currentPrice: 100,
        openedAt: Date.now(),
        fees: fill.fee,
        tradeId: durableId,
        dca: dcaState,
        exitConfig: exitCfg
    };
    trader._paperPortfolio = {
        balance: 1000,
        initialBalance: 1000,
        positions: { 'ETH-USD': position },
        trades: []
    };
    trader.config = {
        ...trader.config,
        ecosystemLane: 'holding',
        paperMode: true,
        forcePaper: true,
        smartDcaEnabled: true,
        dcaSafety1DropPct: 0.012,
        dcaSafety2DropPct: 0.024,
        dcaSafety1Ratio: 0.35,
        dcaSafety2Ratio: 0.30,
        dcaHardStopPct: 0.045,
        maxPaperTradeValue: 250,
        ...exitCfg
    };
    trader._openPositions = [position];

    const closedReasons = [];
    trader._closePosition = async (pos, reason, price) => {
        closedReasons.push({ reason, price, qty: pos.qty, entryPrice: pos.entryPrice });
        trader._openPositions = [];
        return true;
    };

    // Slight dip (-1.05%) before any positive excursion must NOT fire premature TRAILING_STOP
    await trader._managePositionUnlocked(position, 98.95);
    assert.equal(closedReasons.length, 0, 'Unarmed trailing stop must not close position on initial dip');

    // Dip to -1.3% triggers SO1 even when ecosystemLane === 'holding'!
    await trader._managePositionUnlocked(position, 98.70);
    assert.equal(position.dca.safetyOrdersFilled, 1, 'ecosystemLane session must execute Smart DCA SO1');
    assert.ok(position.entryPrice < 100, 'VWAP entryPrice must lower after SO1');
    const written = tradeLogger.getOpenTrades()[0];
    assert.equal(written.qty, position.qty);
    assert.equal(written.entry_fee, position.fees);

    // Rally +1.6% above new VWAP (~99.35 -> 101.00) arms positive excursion, then pullback >1% triggers TRAILING_STOP
    await trader._managePositionUnlocked(position, 101.00);
    assert.equal(closedReasons.length, 0);
    await trader._managePositionUnlocked(position, 99.85);
    assert.equal(closedReasons.length, 1);
    assert.equal(closedReasons[0].reason, 'TRAILING_STOP');

});

test('5. ShadowPortfolioLab compaction & HollyPlaybookEngine 0..100 scale + strict gate enforcement', () => {
    const shadowFile = path.join(sandbox, 'shadow-portfolios.json');
    const bloatedPayload = {
        candidates: {
            'cand-1': {
                key: 'cand-1',
                symbol: 'BTC-USD',
                strategyId: 'volatility_breakout',
                registeredAt: new Date().toISOString(),
                closedTrades: Array.from({ length: 900 }, (_, i) => ({
                    pnl: i % 2 === 0 ? 1.5 : -0.8,
                    netReturn: 0.004,
                    bars: [1, 2, 3, 4]
                })),
                legacyClosedTrades: Array.from({ length: 1200 }, () => ({ pnl: -1, rawPayload: 'x'.repeat(200) })),
                equityCurve: Array.from({ length: 2000 }, (_, i) => ({ t: i, v: 10000 + i }))
            }
        }
    };
    fs.writeFileSync(shadowFile, JSON.stringify(bloatedPayload));
    const beforeBytes = fs.statSync(shadowFile).size;

    const lab = new ShadowPortfolioLab({ statePath: shadowFile });
    const compaction = lab.compact();
    const afterBytes = fs.statSync(shadowFile).size;
    assert.ok(afterBytes < beforeBytes * 0.5, `Expected compacted file << original (${afterBytes} vs ${beforeBytes})`);
    assert.ok(compaction.candidates === 1);
    assert.equal(lab.state.candidates['cand-1'].closedTrades.length, 500);
    assert.equal(lab.state.candidates['cand-1'].legacyExcludedCount, 1200);
    assert.equal(lab.state.candidates['cand-1'].legacyClosedTrades, undefined);

    // HollyPlaybookEngine: percent-scale metrics + strict gate filtering + compiledCandidate preservation
    const playbookPath = path.join(sandbox, 'holly', 'holly-playbook-latest.json');
    const holly = new HollyPlaybookEngine({ playbookPath });
    const compiled = ecosystemCandidate('holding', 'BTC-USD');
    const pb = holly.generateDailyPlaybook({
        candidates: [
            {
                strategyId: 'winning_breakout',
                symbol: 'BTC-USD',
                regime: 'TRENDING_UP',
                compiledCandidate: compiled,
                metrics: { winRate: 62.5, profitFactor: 1.85, sharpe: 1.4, maxDrawdownPct: 2.8, trades: 28 }
            },
            {
                strategyId: 'failing_loser',
                symbol: 'ETH-USD',
                regime: 'TRENDING_UP',
                metrics: { winRate: 32.0, profitFactor: 0.75, sharpe: -0.4, maxDrawdownPct: 18.0, trades: 25 }
            }
        ]
    });
    assert.equal(pb.playbook.trending_bull.length, 1, 'Failing strategy must NEVER enter frozen playbook');
    const top = holly.getTopStrategies({ regime: 'TRENDING_UP', symbol: 'BTC-USD' });
    assert.equal(top.length, 1);
    assert.equal(top[0].strategyId, 'winning_breakout');
    assert.ok(top[0].compiledCandidate?.compiledStrategy?.dsl);
});

test('6. Multi-Symbol Paper Fleet (3 concurrent symbols @ $250 cap), VWAPExecutor fail-closed, and TradeEvidenceScope isolation', async () => {
    const sessions = [];
    const candidates = [
        ecosystemCandidate('holding', 'BTC-USD'),
        ecosystemCandidate('fast', 'ETH-USD'),
        ecosystemCandidate('holding', 'SOL-USD')
    ];
    const controller = new TradingMissionController({
        statePath: path.join(sandbox, 'fleet-mission.json'),
        dependencies: {
            proposals: () => ({ candidates, excluded: [] }),
            inspect: async () => ({
                data: { ready: true },
                forward: { trades: 0, netPnl: 0, profitFactor: 0, meanNetReturn: 0 },
                historical: { netPnl: 4.5, observedCloses: 6, meanNetReturn: 0.004, frictionPassed: true }
            }),
            readiness: async () => ({ ready: true }),
            sessions: () => structuredClone(sessions),
            unownedPositions: () => [],
            start: async (selected, runId) => {
                const cfg = missionConfig(selected, runId);
                sessions.push({ symbol: selected.symbol, isRunning: true, paperMode: true, config: cfg, openPositions: [] });
                return { success: true };
            },
            pause: async symbol => {
                const s = sessions.find(row => row.symbol === symbol);
                if (s) { s.config.entriesPaused = true; s.isRunning = false; }
            }
        }
    });

    controller.run({ fleet: true, maxSessions: 3 });
    await controller.workPromise;

    const status = controller.status();
    assert.equal(status.phase, 'running');
    assert.equal(status.liveEnabled, false);
    assert.equal(status.limits.maxMissionSessions, 3);
    assert.equal(status.limits.maxPositionNotional, 250);
    assert.equal(sessions.length, 3);
    for (const sym of ['BTC-USD', 'ETH-USD', 'SOL-USD']) {
        const s = sessions.find(row => row.symbol === sym);
        assert.ok(s, `Fleet session must launch for ${sym}`);
        assert.equal(s.config.maxPaperTradeValue, 250);
        assert.equal(s.config.liveTradingEnabled, false);
        assert.equal(controller.canEnter(sym, s.config), true);
    }

    const released = await controller.release('test_operator_release');
    assert.equal(released.controlled, false);
    assert.equal(released.desired, 'paused');

    // VWAPExecutor live mode fails closed when broker is disconnected
    await assert.rejects(
        () => vwapExecutor.execute('BTC-USD', 'buy', 0.1, 65000, { paperMode: false, slices: 1 }),
        /fail-closed|not connected/i
    );

    // Attribution labels alone cannot make either legacy row eligible.
    const beePaperRow = {
        strategy: 'beebots_bizzy',
        pnl: 12,
        attribution_json: JSON.stringify({ source: 'soma_beebots', mode: 'paper', strategyId: 'beebots_bizzy' })
    };
    const spotPaperRow = { strategy: 'ecosystem_holding', pnl: 8 };
    assert.equal(eligiblePaperTrade(beePaperRow), false);
    assert.equal(eligibleSpotPaperTrade(beePaperRow), false);
    assert.equal(eligibleSpotPaperTrade(spotPaperRow), false);
});
