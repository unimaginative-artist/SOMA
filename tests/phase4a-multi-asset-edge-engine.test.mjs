import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    ALPACA_CRYPTO_FEES,
    ALPACA_EQUITY_FEES,
    DEFAULT_LIQUID_EQUITY_ETFS,
    feesForSymbol,
    isAlpacaEquity,
    TRADING_ECONOMICS_VERSION
} from '../server/finance/TradingResearchPolicy.js';
import { PaperExecutionSimulator } from '../server/finance/PaperExecutionSimulator.js';
import { TradeLogger } from '../server/finance/TradeLogger.js';
import { classifyPaperTrade } from '../server/finance/TradeEvidenceScope.js';
import { hashEvidence, validPaperFee, validPaperFill } from '../server/finance/PaperTradeIntegrity.js';
import {
    TradingHistoricalDataPipeline,
    validateHistoricalBars
} from '../server/finance/TradingHistoricalDataPipeline.js';
import {
    backtestBars,
    evaluateCompiledStrategyDecision
} from '../server/finance/CompiledStrategyBacktester.js';
import { verifySomaReplayParity } from '../server/finance/TradingBacktestParity.js';
import { OfflineStrategyEvolutionLab } from '../server/finance/OfflineStrategyEvolutionLab.js';
import { ecosystemCandidate, MISSION_SUPPORTED_SYMBOLS } from '../server/finance/TradingEcosystemCatalog.js';
import { missionCandidate } from '../server/finance/TradingMissionPolicy.js';

function makeDailyBars(count = 260, start = Date.UTC(2025, 0, 1)) {
    let price = 450;
    return Array.from({ length: count }, (_, i) => {
        // Skip weekends roughly or just space 1D bars (validates both weekday & daily steps)
        const wave = Math.sin(i / 8) * 0.008 + 0.0012;
        price = Math.max(50, price * (1 + wave));
        return {
            timestamp: start + i * 86_400_000,
            open: price * 0.998,
            high: price * 1.005,
            low: price * 0.995,
            close: price,
            volume: 500000 + i * 100
        };
    });
}

function makeHourlyBars(count = 180, start = Date.UTC(2026, 5, 1), trendBias = 0.002) {
    let price = 2000;
    return Array.from({ length: count }, (_, i) => {
        price = Math.max(100, price * (1 + trendBias + Math.sin(i / 6) * 0.002));
        return {
            timestamp: start + i * 3_600_000,
            open: price * 0.999,
            high: price * 1.003,
            low: price * 0.997,
            close: price,
            volume: 2500 + i
        };
    });
}

test('Phase 4a (Policy & PaperExecutionSimulator): distinguishes $0-commission Alpaca equities from 25bps crypto and passes 11-stage audit', async () => {
    assert.equal(isAlpacaEquity('SPY'), true);
    assert.equal(isAlpacaEquity('IBIT'), true);
    assert.equal(isAlpacaEquity('BRK.B'), true);
    assert.equal(isAlpacaEquity('BTC-USD'), false);
    assert.equal(isAlpacaEquity('BTC'), false);
    assert.equal(isAlpacaEquity(''), false);

    assert.deepEqual(feesForSymbol('SPY'), {
        venue: 'alpaca_securities',
        assetClass: 'equity',
        makerBps: ALPACA_EQUITY_FEES.makerBps,
        takerBps: ALPACA_EQUITY_FEES.takerBps,
        baseSpreadBps: 2
    });
    assert.deepEqual(feesForSymbol('BTC-USD'), {
        venue: 'alpaca_crypto_spot',
        assetClass: 'crypto',
        makerBps: ALPACA_CRYPTO_FEES.makerBps,
        takerBps: ALPACA_CRYPTO_FEES.takerBps,
        baseSpreadBps: 6
    });

    const simulator = new PaperExecutionSimulator({ rejectProbability: 0 });
    const spyBars = makeDailyBars(60);
    const spyCost = simulator.estimateCostPct({ referencePrice: 500, qty: 1, bars: spyBars, symbol: 'SPY' });
    const btcCost = simulator.estimateCostPct({ referencePrice: 500, qty: 1, bars: spyBars, symbol: 'BTC-USD' });
    assert.equal(spyCost.feeBps, 0);
    assert.equal(btcCost.feeBps, 25);
    assert.ok(spyCost.roundTripPct < btcCost.roundTripPct);

    const fill = simulator.simulateFill({ symbol: 'SPY', side: 'buy', qty: 1, referencePrice: 500, bars: spyBars, allowPartialFill: false });
    assert.equal(fill.accepted, true);
    assert.equal(fill.feeBps, 0);
    assert.equal(fill.fee, 0);
    assert.equal(validPaperFee(fill), true);
    assert.equal(validPaperFill(fill, { symbol: 'SPY', side: 'buy', qty: fill.filledQty, price: fill.filledPrice, fee: fill.fee, orderId: fill.orderId }), true);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-p4a-audit-'));
    const logger = new TradeLogger(path.join(root, 'trades.db'));
    logger.initialize();
    try {
        const identity = {
            strategyId: 'equity_trend_v1',
            strategyVersion: 'v1',
            symbol: 'SPY',
            timeframe: '1D',
            signalSource: 'compiled_strategy',
            parameterHash: hashEvidence({ equity: true }),
            ruleVersion: 'v1',
            runId: 'p4a-run'
        };
        const tradeId = logger.logTradeEntry({
            orderId: fill.orderId,
            symbol: 'SPY',
            side: 'buy',
            qty: fill.filledQty,
            strategy: 'equity_trend_v1',
            attribution: { ...identity, executionMode: 'paper' },
            filledPrice: fill.filledPrice,
            entryPrice: fill.filledPrice,
            entryFee: fill.fee,
            mode: 'paper',
            broker: 'autonomous_paper',
            paperFill: fill,
            paperAdmission: { source: 'RiskGateway', admitted: true, checkedAt: new Date().toISOString(), signal: 'BUY' }
        });
        const exit = simulator.simulateFill({ symbol: 'SPY', side: 'sell', qty: fill.filledQty, referencePrice: 515, bars: spyBars, allowPartialFill: false });
        assert.equal(exit.fee, 0);
        assert.equal(logger.logTradeExit(tradeId, { exitPrice: exit.filledPrice, exitFee: exit.fee, paperFill: exit }), true);
        const closedRow = logger.db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeId);
        const audit = classifyPaperTrade(closedRow);
        assert.equal(audit.eligible, true, JSON.stringify(audit));
    } finally {
        logger.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Phase 4a (TradingHistoricalDataPipeline): fetches Alpaca /v2/stocks/bars with IEX/split adjustment and weekend tolerance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-p4a-equity-bars-'));
    const now = Date.UTC(2026, 10, 20, 12, 0, 0);
    // 255 daily bars ending 3 days before `now` (simulating weekend/holiday gap)
    const rawRows = [];
    for (let i = 0; i < 255; i++) {
        const ts = now - (255 - i + 2) * 86_400_000;
        const p = 500 + i * 0.2;
        rawRows.push({
            t: new Date(ts).toISOString(),
            o: p - 0.5,
            h: p + 1.2,
            l: p - 1.1,
            c: p,
            v: 1_200_000,
            n: 12000,
            vw: p
        });
    }

    let seenUrl = '';
    const pipeline = new TradingHistoricalDataPipeline({
        cacheDir: root,
        credentialsProvider: () => ({ apiKey: 'test-key', secretKey: 'test-secret' }),
        fetchImpl: async (url) => {
            seenUrl = String(url);
            return {
                ok: true,
                json: async () => ({ bars: { SPY: rawRows }, next_page_token: null })
            };
        }
    });

    try {
        const prov = await pipeline.refreshSymbol({ symbol: 'SPY', timeframe: '1D', now });
        assert.match(seenUrl, /data\.alpaca\.markets\/v2\/stocks\/bars/);
        assert.match(seenUrl, /timeframe=1Day/);
        assert.match(seenUrl, /feed=iex/);
        assert.match(seenUrl, /adjustment=split/);
        assert.equal(prov.venue, 'alpaca_securities');
        assert.equal(prov.assetClass, 'equity');
        assert.equal(prov.validation.valid, true, JSON.stringify(prov.validation));

        const cached = JSON.parse(await fs.readFile(path.join(root, 'SPY_1D.json'), 'utf8'));
        assert.equal(validateHistoricalBars(cached, { intervalMs: 86_400_000, now, assetClass: 'equity' }).valid, true);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Phase 4a (CompiledStrategyBacktester): lowers friction hurdle on SPY and blocks spot crypto during negative BTC momentum or CRASH', () => {
    const spyBars = makeDailyBars(180);
    const makeCand = (symbol, takeProfitPct = 0.015, extraEntry = {}) => ({
        id: `test-${symbol}`,
        strategyId: 'soma_trend_research',
        symbol,
        economicsVersion: TRADING_ECONOMICS_VERSION,
        compiledStrategy: {
            id: `compiled-${symbol}`,
            strategyId: 'soma_trend_research',
            symbol,
            paperOnly: true,
            economicsVersion: TRADING_ECONOMICS_VERSION,
            dsl: {
                entry: { mode: 'trend', direction: 'long_only', allowedRegimes: ['ALL'], fastWindow: 6, slowWindow: 18, minMomentum: 0.001, ...extraEntry },
                exit: { stopLossPct: 0.015, takeProfitPct, trailingStopPct: 0.012, maxPositionAgeMs: 10 * 86_400_000 },
                sizing: { maxPositionPct: 0.05, maxPaperTradeValue: 250 },
                execution: { timeframe: '1D', style: 'taker_market' }
            }
        }
    });

    const spyBt = backtestBars({ bars: spyBars, candidate: makeCand('SPY', 0.015) });
    const btcBt = backtestBars({ bars: spyBars, candidate: makeCand('BTC-USD', 0.015) });
    assert.ok(spyBt.frictionCheck.roundTripCostPct < 0.002, `expected SPY roundTrip < 0.002, got ${spyBt.frictionCheck.roundTripCostPct}`);
    assert.ok(btcBt.frictionCheck.roundTripCostPct > 0.005, `expected BTC-USD roundTrip > 0.005, got ${btcBt.frictionCheck.roundTripCostPct}`);
    assert.equal(spyBt.frictionCheck.passed, true);
    assert.equal(btcBt.frictionCheck.passed, false);

    // BTC regime gate on ETH-USD spot long
    const risingEth = makeHourlyBars(120, Date.UTC(2026, 6, 1), 0.0025);
    const ethBearingBtc = risingEth.map(bar => ({
        ...bar,
        context: { contextAssets: 2, benchmarkMomentum: -0.04 }
    }));
    const ethBullishBtc = risingEth.map(bar => ({
        ...bar,
        context: { contextAssets: 2, benchmarkMomentum: 0.04 }
    }));
    const ethCand = makeCand('ETH-USD', 0.045, { btcRegimeGate: true, minBtcMomentum: 0 });
    ethCand.compiledStrategy.dsl.execution.timeframe = '1H';
    ethCand.compiledStrategy.dsl.exit.maxPositionAgeMs = 24 * 3_600_000;

    const bearDecision = evaluateCompiledStrategyDecision({ bars: ethBearingBtc, candidate: ethCand });
    assert.equal(bearDecision.action, 'HOLD');
    assert.match(bearDecision.reason, /BTC regime gate/i);
    assert.equal(backtestBars({ bars: ethBearingBtc, candidate: ethCand }).trades, 0);

    const bullDecision = evaluateCompiledStrategyDecision({ bars: ethBullishBtc, candidate: ethCand });
    assert.equal(bullDecision.action, 'BUY');
    const bullBt = backtestBars({ bars: ethBullishBtc, candidate: ethCand });
    assert.ok(bullBt.trades > 0);
    assert.equal(verifySomaReplayParity({ bars: ethBullishBtc, candidate: ethCand }).passed, true);

    // Spot crypto CRASH regime gate (rangePct >= 0.055 && momentum <= -0.015)
    const crashBars = Array.from({ length: 50 }, (_, i) => {
        const close = i < 20 ? 100 : 100 - (i - 19) * 1.8;
        return {
            timestamp: Date.UTC(2026, 7, 1) + i * 3_600_000,
            open: close * 1.02,
            high: close * 1.045,
            low: close * 0.96,
            close,
            volume: 5000
        };
    });
    const crashCand = makeCand('BTC-USD', 0.05, { minMomentum: 0 });
    crashCand.compiledStrategy.dsl.execution.timeframe = '1H';
    // Even if threshold would otherwise fire or during crash volatility, CRASH blocks new spot longs
    assert.equal(evaluateCompiledStrategyDecision({ bars: crashBars, candidate: crashCand }).action, 'HOLD');
    assert.equal(backtestBars({ bars: crashBars.slice(0, 20).concat(crashBars.slice(20)), candidate: crashCand, tradeStartIndex: 35 }).trades, 0);
});

test('Phase 4a (TradingEcosystemCatalog & TradingMissionPolicy): admits equity ETFs for researched mission candidates while rejecting mutated catalog recipes', () => {
    for (const sym of DEFAULT_LIQUID_EQUITY_ETFS) {
        assert.ok(MISSION_SUPPORTED_SYMBOLS.includes(sym), `missing equity ${sym} in MISSION_SUPPORTED_SYMBOLS`);
    }

    const catalogSpy = ecosystemCandidate('holding', 'BTC-USD');
    catalogSpy.symbol = 'SPY';
    assert.throws(() => missionCandidate(catalogSpy));

    const researchedSpy = {
        id: 'research-spy-trend',
        symbol: 'SPY',
        strategyId: 'soma_trend_research',
        economicsVersion: TRADING_ECONOMICS_VERSION,
        compiledStrategy: {
            id: 'research-spy-trend',
            strategyId: 'soma_trend_research',
            paperOnly: true,
            economicsVersion: TRADING_ECONOMICS_VERSION,
            dsl: {
                entry: { mode: 'trend', direction: 'long_only', fastWindow: 12, slowWindow: 36, minMomentum: 0.002 },
                exit: { stopLossPct: 0.015, takeProfitPct: 0.035, trailingStopPct: 0.012, maxPositionAgeMs: 5 * 86_400_000 },
                sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
                execution: { timeframe: '1D', style: 'taker_market', venue: 'alpaca_securities' },
                risk: { shortingAllowed: false }
            }
        }
    };
    const frozen = missionCandidate(researchedSpy);
    assert.equal(frozen.symbol, 'SPY');
    assert.match(frozen.id, /^mission-/);
    assert.equal(frozen.compiledStrategy.dsl.execution.venue, 'alpaca_securities');
});

test('Phase 4b (OfflineStrategyEvolutionLab): runs isolated $0-commission equity track without crypto microstructure failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-p4b-eq-lab-'));
    const reportPath = path.join(root, 'equity-evo.json');
    const dailyBars = makeDailyBars(260);
    const lab = new OfflineStrategyEvolutionLab({
        reportPath,
        backtester: {
            loadBars: async (symbol, timeframe) => ({ bars: dailyBars, symbol, timeframe })
        }
    });
    try {
        const report = await lab.runFromExistingReports({
            researchTrack: 'equity',
            populationSize: 12,
            generations: 1,
            folds: 2,
            seed: 'phase4b-equity-fixture'
        });
        assert.equal(report.policy.experimentScope, 'alpaca_securities_equity_etf');
        assert.equal(report.policy.costModel.venue, 'alpaca_securities');
        assert.equal(report.policy.costModel.takerFeeBps, 0);
        assert.equal(report.policy.alpacaCryptoLongOnly, false);
        assert.ok(report.selectionDiagnostics.pboBySegment['SPY:1D'], 'expected SPY:1D in pboBySegment');
        assert.ok(report.topCandidates.every(row => DEFAULT_LIQUID_EQUITY_ETFS.includes(row.candidate.symbol)));
        const saved = JSON.parse(await fs.readFile(reportPath, 'utf8'));
        assert.equal(saved.policy.experimentScope, 'alpaca_securities_equity_etf');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});
