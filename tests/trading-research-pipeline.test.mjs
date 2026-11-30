import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    completedDecisionBars, decisionCandleKey, nextCompletedCandleDelay, normalizeDecisionBars
} from '../server/finance/TradingDataFreshness.js';
import { TradeLogger } from '../server/finance/TradeLogger.js';
import { TradingHistoricalDataPipeline, validateHistoricalBars } from '../server/finance/TradingHistoricalDataPipeline.js';
import { auditCausalDecisions, conservativeReturnInterval } from '../server/finance/TradingResearchValidator.js';
import { verifySomaReplayParity } from '../server/finance/TradingBacktestParity.js';
import { ShadowPortfolioLab } from '../server/finance/ShadowPortfolioLab.js';
import { assessNautilusReadiness, FreqtradeResearchSidecar, VectorbtResearchSidecar } from '../server/finance/TradingEngineSidecars.js';
import { TradingResearchDirector, rankResearchPrescreen } from '../server/finance/TradingResearchDirector.js';
import { TRADING_ECONOMICS_VERSION } from '../server/finance/TradingResearchPolicy.js';
import { backtestBars, evaluateCompiledStrategyDecision } from '../server/finance/CompiledStrategyBacktester.js';
import { COMPOSITIONAL_ALPHA_MODES, evaluateWalkForward, OfflineStrategyEvolutionLab } from '../server/finance/OfflineStrategyEvolutionLab.js';
import { TradingExperimentRegistry } from '../server/finance/TradingExperimentRegistry.js';
import { buildShadowPortfolioPlan } from '../server/finance/ShadowPortfolioAllocator.js';
import { auditContextCausality, enrichBarsWithCrossAssetContext } from '../server/finance/TradingContextFeatures.js';
import { summarizeMicrostructure, TradingMicrostructurePipeline } from '../server/finance/TradingMicrostructurePipeline.js';
import { TradingCarryPipeline } from '../server/finance/TradingCarryPipeline.js';
import { diagnoseResearchStagnation, planResearchCycle } from '../server/finance/TradingResearchStagnationPolicy.js';

function bars(count = 400, start = 1700000000000) {
    let price = 100;
    return Array.from({ length: count }, (_, index) => {
        price *= 1 + (index % 50 < 35 ? 0.002 : -0.0035);
        return {
            timestamp: start + index * 3600000,
            open: price * 0.999, high: price * 1.003, low: price * 0.997,
            close: price, volume: 1000 + index
        };
    });
}

function candidate(id = 'fixture') {
    return {
        id, strategyId: 'fixture_trend', symbol: 'BTC-USD',
        compiledStrategy: {
            paperOnly: true,
            dsl: {
                entry: { mode: 'trend', direction: 'long_only', fastWindow: 6, slowWindow: 18, minMomentum: 0.001 },
                exit: { stopLossPct: 0.02, takeProfitPct: 0.05, trailingStopPct: 0.015, maxPositionAgeMs: 48 * 3600000 },
                sizing: { maxPositionPct: 0.03, maxPaperTradeValue: 250 },
                execution: { timeframe: '1H', style: 'taker_market' }
            }
        }
    };
}

test('decision bars are canonical, deduplicated and exclude the forming candle', () => {
    const base = 1700000000000;
    const now = base + 10 * 3600000;
    const input = [
        { timestamp: base + 8 * 3600000, open: 1, high: 2, low: 1, close: 1.5, volume: 1 },
        { timestamp: base + 9 * 3600000, open: 2, high: 3, low: 2, close: 2.5, volume: 1 },
        { timestamp: base + 8 * 3600000, open: 1, high: 2, low: 1, close: 1.6, volume: 2 }
    ];
    assert.deepEqual(normalizeDecisionBars(input).map(bar => bar.close), [1.6, 2.5]);
    assert.deepEqual(completedDecisionBars(input, { timeframe: '1H', now, graceMs: 0 }).map(bar => bar.close), [1.6, 2.5]);
    assert.equal(completedDecisionBars(input, { timeframe: '1H', now: now - 1, graceMs: 0 }).length, 1);
});

test('compositional alpha families are executable and scored by after-cost expectancy', () => {
    const fixtureBars = bars(500);
    assert.ok(COMPOSITIONAL_ALPHA_MODES.length >= 8);
    for (const mode of COMPOSITIONAL_ALPHA_MODES) {
        const fixture = candidate(mode);
        fixture.compiledStrategy.dsl.entry = {
            ...fixture.compiledStrategy.dsl.entry,
            mode, minVolumeRatio: 0.5, minVolatilityPct: 0.001, confirmationCount: 2,
            breakoutWindow: 12, rsiPeriod: 10, rsiOversold: 45, rsiOverbought: 55, entryZ: 1
        };
        const decision = evaluateCompiledStrategyDecision({ bars: fixtureBars, candidate: fixture });
        assert.ok(['BUY', 'SELL', 'HOLD'].includes(decision.action), mode);
        const evaluation = evaluateWalkForward({ bars: fixtureBars, candidate: fixture, folds: 3 });
        assert.equal(Number.isFinite(evaluation.fitness), true, mode);
        assert.equal(typeof evaluation.expectancyPerTrade, 'number', mode);
        assert.equal(typeof evaluation.worstFoldPnl, 'number', mode);
    }
});

test('cross-asset and funding context is aligned without future leakage', () => {
    const target = bars(80);
    const benchmark = bars(80).map((bar, index) => ({ ...bar, close: 100 + index * 0.05 }));
    const funding = target.filter((_, index) => index % 8 === 0).map((bar, index) => ({
        timestamp: bar.timestamp, fundingRate: index % 2 ? 0.0001 : -0.0001,
        source: 'fixture_funding'
    }));
    const enriched = enrichBarsWithCrossAssetContext({
        bars: target, targetSymbol: 'ETH-USD', contextSeries: { 'BTC-USD': benchmark, 'ETH-USD': target }, fundingSeries: funding
    });
    assert.equal(auditContextCausality(enriched).passed, true);
    assert.equal(enriched.at(-1).context.contextAssets, 2);
    assert.equal(enriched.at(-1).context.fundingSource, 'fixture_funding');
    assert.ok(Number.isFinite(enriched.at(-1).context.relativeMomentum));
});

test('microstructure sampler records spread, depth and imbalance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-microstructure-'));
    const payloads = {
        quotes: { quotes: { 'BTC/USD': { bp: 99, ap: 101, t: '2026-01-01T00:00:00Z' } } },
        trades: { trades: { 'BTC/USD': { p: 100, s: 2, t: '2026-01-01T00:00:00Z' } } },
        orderbooks: { orderbooks: { 'BTC/USD': { b: [{ p: 99, s: 10 }], a: [{ p: 101, s: 5 }], t: '2026-01-01T00:00:00Z' } } }
    };
    const pipeline = new TradingMicrostructurePipeline({
        ledgerPath: path.join(root, 'micro.jsonl'),
        credentialsProvider: () => ({ apiKey: 'x', secretKey: 'y' }),
        fetchImpl: async url => {
            const endpoint = String(url).match(/latest\/(quotes|trades|orderbooks)/)?.[1];
            return { ok: true, json: async () => payloads[endpoint] };
        }
    });
    try {
        const result = await pipeline.sample(['BTC-USD']);
        assert.equal(result.sampled, 1);
        assert.equal(result.rows[0].spreadBps, 200);
        assert.ok(result.rows[0].orderBookImbalance > 0);
        assert.equal((await pipeline.read({ symbol: 'BTC-USD' })).length, 1);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('carry pipeline stores external funding as context-only provenance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-carry-'));
    const pipeline = new TradingCarryPipeline({
        cacheDir: root,
        fetchImpl: async () => ({ ok: true, json: async () => [
            { fundingTime: 1000, fundingRate: '0.0001', markPrice: '100' },
            { fundingTime: 2000, fundingRate: '-0.0002', markPrice: '101' }
        ] })
    });
    try {
        const provenance = await pipeline.refreshSymbol('BTC-USD');
        assert.equal(provenance.role, 'external_context_only_not_execution_price');
        assert.equal((await pipeline.load('BTC-USD')).length, 2);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('candle gate gives one identity per completed bar and sleeps until the next close', () => {
    const timestamp = 1700000000000;
    const bar = { timestamp };
    assert.equal(decisionCandleKey(bar, '15Min'), `15MIN:${timestamp}`);
    assert.equal(nextCompletedCandleDelay(bar, {
        timeframe: '15Min', now: timestamp + 15 * 60000, graceMs: 0, minimumMs: 1
    }), 15 * 60000);
    assert.equal(nextCompletedCandleDelay(bar, {
        timeframe: '15Min', now: timestamp + 31 * 60000, graceMs: 0, minimumMs: 5000
    }), 5000);
});

test('trade telemetry deduplicates noise and retains a bounded replay ledger', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-trading-ledger-'));
    const logger = new TradeLogger(path.join(root, 'trades.db'), {
        lifecycleRetentionRows: 1000, learningRetentionRows: 1000, telemetryDedupeWindowMs: 60000
    });
    try {
        logger.initialize();
        const first = logger.logLifecycleEvent({ stage: 'signal', symbol: 'BTC-USD', payload: { action: 'HOLD' } });
        const duplicate = logger.logLifecycleEvent({ stage: 'signal', symbol: 'BTC-USD', payload: { action: 'HOLD' } });
        assert.ok(first);
        assert.equal(duplicate, null);
        assert.ok(logger.logLifecycleEvent({ stage: 'fill', orderId: 'one', payload: { price: 10 } }));
        assert.ok(logger.logLifecycleEvent({ stage: 'fill', orderId: 'one', payload: { price: 10 } }));
        for (let index = 0; index < 1100; index++) {
            logger.logLifecycleEvent({ stage: 'analysis', payload: { index } });
            logger.logLearningEvent({ eventType: 'parameter', description: `change-${index}` });
        }
        const result = logger.maintainTelemetry({ force: true });
        assert.ok(result.lifecycleDeleted > 0);
        assert.ok(result.learningDeleted > 0);
        assert.ok(logger.db.prepare('SELECT COUNT(*) count FROM trade_lifecycle_events').get().count <= 1000);
        assert.ok(logger.db.prepare('SELECT COUNT(*) count FROM learning_events').get().count <= 1000);
    } finally {
        logger.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('historical ingestion writes canonical data plus cryptographic provenance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-history-'));
    const now = 1800000000000;
    const rows = bars(800, now - 800 * 3600000).map(bar => [bar.timestamp, String(bar.open), String(bar.high), String(bar.low), String(bar.close), String(bar.volume)]);
    const pipeline = new TradingHistoricalDataPipeline({
        cacheDir: root,
        provider: 'binance_us',
        fetchImpl: async () => ({ ok: true, json: async () => rows })
    });
    try {
        const result = await pipeline.refreshSymbol({ symbol: 'BTC-USD', exchangeSymbol: 'BTCUSD', now });
        assert.equal(result.validation.valid, true);
        assert.equal(result.sha256.length, 64);
        assert.equal(validateHistoricalBars(JSON.parse(await fs.readFile(path.join(root, 'BTC-USD_1H.json'))), { now }).valid, true);
        assert.equal(JSON.parse(await fs.readFile(path.join(root, 'BTC-USD_1H.json.provenance.json'))).source.includes('Binance.US'), true);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('historical ingestion defaults to execution-venue Alpaca bars', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-alpaca-history-'));
    const now = 1800000000000;
    const fixture = bars(800, now - 800 * 3600000).map(bar => ({
        t: new Date(bar.timestamp).toISOString(), o: bar.open, h: bar.high,
        l: bar.low, c: bar.close, v: bar.volume, n: 10, vw: bar.close
    }));
    const pipeline = new TradingHistoricalDataPipeline({
        cacheDir: root,
        credentialsProvider: () => ({ apiKey: 'paper-key', secretKey: 'paper-secret' }),
        fetchImpl: async (url, options) => {
            assert.match(String(url), /data\.alpaca\.markets\/v1beta3\/crypto\/us\/bars/);
            assert.equal(options.headers['APCA-API-KEY-ID'], 'paper-key');
            return { ok: true, json: async () => ({ bars: { 'BTC/USD': fixture }, next_page_token: null }) };
        }
    });
    try {
        const result = await pipeline.refreshSymbol({ symbol: 'BTC-USD', exchangeSymbol: 'BTCUSD', now });
        assert.equal(result.venue, 'alpaca_crypto_us');
        assert.match(result.source, /Alpaca Crypto US/);
        assert.equal(result.validation.valid, true);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('experiment registry freezes holdout and counts every planned trial before evaluation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-experiments-'));
    const registry = new TradingExperimentRegistry({ statePath: path.join(root, 'registry.json') });
    const datasets = [{
        symbol: 'BTC-USD', timeframe: '1H', venue: 'alpaca_crypto_us',
        firstTimestamp: 1000, lastTimestamp: 11000, sha256: 'abc'
    }];
    try {
        const protocol = await registry.ensureProtocol({ datasets });
        const repeated = await registry.ensureProtocol({ datasets: [{ ...datasets[0], lastTimestamp: 21000 }] });
        assert.equal(repeated.sealedHoldoutStartTimestamp, protocol.sealedHoldoutStartTimestamp);
        const first = await registry.begin({ seed: 'one', plannedTrials: 100, families: ['trend'], protocol });
        const second = await registry.begin({ seed: 'two', plannedTrials: 50, families: ['breakout'], protocol });
        assert.equal(first.cumulativeTrials, 100);
        assert.equal(second.cumulativeTrials, 150);
        assert.equal(first.cumulativeEffectiveIndependentTrials, 10);
        assert.equal(second.cumulativeEffectiveIndependentTrials, 18);
        const completed = await registry.complete(first.id, { qualified: 0 });
        assert.equal(completed.status, 'completed');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('experiment registry groups repeated hypotheses across seeds and migrates legacy trial burden', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-experiment-accounting-'));
    const statePath = path.join(root, 'registry.json');
    const registry = new TradingExperimentRegistry({ statePath });
    const datasets = [{ symbol: 'ETH-USD', timeframe: '4H', venue: 'alpaca_crypto_us', firstTimestamp: 1000, lastTimestamp: 11000, sha256: 'x' }];
    try {
        const protocol = await registry.ensureProtocol({ datasets });
        const first = await registry.begin({ seed: 'a', plannedTrials: 81, families: ['trend'], protocol, metadata: { timeframe: '4H' } });
        const second = await registry.begin({ seed: 'b', plannedTrials: 81, families: ['trend'], protocol, metadata: { timeframe: '4H' } });
        assert.equal(first.hypothesisFingerprint, second.hypothesisFingerprint);
        assert.equal(second.hypothesisRun, 2);
        assert.equal(second.cumulativeTrials, 162);
        assert.equal(second.cumulativeEffectiveIndependentTrials, 18);

        const legacy = JSON.parse(await fs.readFile(statePath, 'utf8'));
        delete legacy.effectiveIndependentTrials;
        await fs.writeFile(statePath, JSON.stringify(legacy), 'utf8');
        const migrated = await registry.begin({ seed: 'c', plannedTrials: 16, families: ['breakout'], protocol, metadata: { timeframe: '4H' } });
        assert.equal(migrated.cumulativeEffectiveIndependentTrials, 22);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('stagnation director stops multiplying correlated searches and follows the evidence bottleneck', () => {
    const plan = diagnoseResearchStagnation({
        consecutiveNoQualified: 48,
        rejectionReasons: {
            walk_forward_failed: 20,
            insufficient_held_out_trades: 20,
            deflated_sharpe_failed: 20,
            return_confidence_interval_crosses_zero: 19,
            held_out_economics_failed: 8
        }
    });
    assert.equal(plan.phase, 'accumulate_prospective_evidence');
    assert.equal(plan.dominantFailure, 'holdout');
    assert.equal(plan.populationSize, 192);
    assert.equal(plan.generations, 9);
    assert.match(plan.recommendation, /collect new sealed\/shadow observations/);
    const now = Date.parse('2026-10-17T00:00:00Z');
    assert.equal(planResearchCycle({ stagnation: plan, candidateCount: 25,
        lastExplorationAt: '2026-10-16T00:00:00Z', now }).mode, 'observe');
    assert.equal(planResearchCycle({ stagnation: plan, candidateCount: 25,
        lastExplorationAt: '2026-10-09T00:00:00Z', now }).mode, 'explore');
    assert.equal(planResearchCycle({ stagnation: plan, candidateCount: 0,
        lastExplorationAt: '2026-10-16T00:00:00Z', now }).mode, 'explore');
    const developmentFailure = diagnoseResearchStagnation({ consecutiveNoQualified: 48,
        rejectionReasons: { walk_forward_failed: 50, insufficient_held_out_trades: 1 } });
    assert.equal(developmentFailure.phase, 'change_hypothesis_family');
    assert.equal(planResearchCycle({ stagnation: developmentFailure, candidateCount: 25,
        lastExplorationAt: '2026-10-16T00:00:00Z', now }).mode, 'observe');
});

test('changing the research universe creates a prospective sealed holdout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-experiment-reset-'));
    const registry = new TradingExperimentRegistry({ statePath: path.join(root, 'registry.json') });
    const firstDataset = [{ symbol: 'BTC-USD', timeframe: '1H', venue: 'alpaca_crypto_us', firstTimestamp: 1000, lastTimestamp: 11000, sha256: 'a' }];
    try {
        const original = await registry.ensureProtocol({ datasets: firstDataset });
        const expanded = await registry.ensureProtocol({ datasets: [
            ...firstDataset,
            { symbol: 'ETH-USD', timeframe: '1H', venue: 'alpaca_crypto_us', firstTimestamp: 1000, lastTimestamp: 12000, sha256: 'b' }
        ] });
        assert.notEqual(expanded.id, original.id);
        assert.equal(expanded.holdoutMode, 'prospective_after_universe_change');
        assert.equal(expanded.sealedHoldoutStartTimestamp, 12001);
        assert.equal(expanded.supersedesProtocolId, original.id);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('candidate causality, deterministic replay, fallback search and sidecar validation work together', async () => {
    const fixtureBars = bars();
    const fixture = candidate();
    assert.equal(auditCausalDecisions({ bars: fixtureBars, candidate: fixture }).passed, true);
    assert.equal(verifySomaReplayParity({ bars: fixtureBars, candidate: fixture }).passed, true);
    assert.equal(new VectorbtResearchSidecar().search({ bars: fixtureBars, candidates: [fixture] }).length, 1);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-freqtrade-'));
    try {
        fixture.compiledStrategy.dsl.entry.rsiPeriod = 14.559166;
        fixture.compiledStrategy.dsl.entry.breakoutWindow = 24.596313;
        const calls = [];
        const sidecar = new FreqtradeResearchSidecar({
            artifactDir: root,
            pythonCommand: 'python-fixture',
            freqtradeCommand: 'freqtrade-fixture',
            commandRunner: async (command, args) => {
                calls.push({ command, args });
                if (args[0] === '--version') return {
                    command, args, available: true, passed: true, code: 0,
                    stdout: 'Freqtrade 2026.5', stderr: '', durationMs: 1
                };
                if (args[0] === 'list-strategies') return {
                    command, args, available: true, passed: true, code: 0,
                    stdout: 'SomaCompiledStrategy', stderr: '', durationMs: 2
                };
                if (args[0] === 'backtesting') return {
                    command, args, available: true, passed: true, code: 0,
                    stdout: '| SomaCompiledStrategy | 42 | 0.25 | 50.0 | 0.50 | 01:00:00 | 25 0 17 59.5 | 10 USD 0.1% |',
                    stderr: '', durationMs: 3
                };
                return { command, args, available: true, passed: true, code: 0, stdout: '', stderr: '', durationMs: 1 };
            }
        });
        const validation = await sidecar.validateCandidate(fixture, { bars: fixtureBars });
        const exported = validation.artifact;
        const source = await fs.readFile(exported.strategyPath, 'utf8');
        assert.match(source, /class SomaCompiledStrategy/);
        assert.match(source, /can_short = False/);
        assert.match(source, /timeperiod=15/);
        assert.match(source, /rolling\(25\)/);
        assert.doesNotMatch(source, /24\.596313|14\.559166/);
        assert.equal(validation.passed, true);
        assert.equal(validation.liveExecutionAllowed, false);
        assert.equal(validation.receiptSha256.length, 64);
        assert.equal(JSON.parse(await fs.readFile(exported.configPath, 'utf8')).dry_run, true);
        assert.ok(calls.some(call => call.args[0] === 'list-strategies'));
        assert.ok(calls.some(call => call.args[0] === 'backtesting'));
        assert.ok(calls.some(call => call.args[0] === 'lookahead-analysis'));
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Freqtrade validation fails closed when the executable is unavailable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-freqtrade-missing-'));
    try {
        const sidecar = new FreqtradeResearchSidecar({
            artifactDir: root,
            commandRunner: async (command, args) => args[0] === '-m'
                ? { command, args, available: true, passed: true, code: 0, stdout: '', stderr: '', durationMs: 1 }
                : { command, args, available: false, passed: false, code: null, error: 'ENOENT', stdout: '', stderr: '', durationMs: 1 }
        });
        const result = await sidecar.validateCandidate(candidate('missing-engine'), { bars: bars() });
        assert.equal(result.passed, false);
        assert.equal(result.status, 'unavailable');
        assert.equal(result.checks.syntax, true);
        assert.equal(result.checks.freqtradeAvailable, false);
        assert.equal(result.liveExecutionAllowed, false);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('shadow portfolios are isolated and Nautilus remains a non-executing readiness gate', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-shadow-'));
    const lab = new ShadowPortfolioLab({ statePath: path.join(root, 'shadow.json') });
    try {
        lab.register(candidate('alpha'));
        lab.register(candidate('beta'));
        for (let index = 0; index < 120; index++) {
            lab.recordClosedTrade('alpha', { pnl: index % 4 ? 2 : -1, notional: 100 });
        }
        assert.equal(lab.status('beta').closedTrades, 0);
        const shadow = lab.status('alpha');
        const interval = conservativeReturnInterval(Array(120).fill(0.01));
        const readiness = assessNautilusReadiness({
            passed: true, policy: { paperOnly: true },
            heldOut: { trades: 120, profitFactor: 1.5, returnInterval: interval }, shadow
        });
        assert.equal(readiness.ready, true);
        assert.equal(readiness.liveExecutionEnabled, false);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('shadow portfolio allocator waits for prospective evidence and diversifies survivors', () => {
    const immature = buildShadowPortfolioPlan([{
        candidate: candidate('new'),
        shadow: { prospectiveClosedTrades: 5, netPnl: 20, profitFactor: 2, returnInterval: { lower95: 0.01 } }
    }]);
    assert.equal(immature.allocations.length, 0);
    const makeAudit = (id, returns) => ({
        candidate: { ...candidate(id), id },
        shadow: {
            prospectiveClosedTrades: 120, netPnl: 50, profitFactor: 1.5,
            returnInterval: { mean: 0.01, lower95: 0.001 }, returnVolatility: 0.02,
            recentReturns: returns
        }
    });
    const plan = buildShadowPortfolioPlan([
        makeAudit('alpha', Array.from({ length: 120 }, (_, i) => i % 2 ? 0.01 : -0.002)),
        makeAudit('clone', Array.from({ length: 120 }, (_, i) => i % 2 ? 0.01 : -0.002)),
        makeAudit('diverse', Array.from({ length: 120 }, (_, i) => i % 3 ? 0.004 : -0.001))
    ]);
    assert.equal(plan.allocations.length, 2);
    assert.ok(plan.allocations.every(row => row.weight <= 0.25));
    assert.ok(Math.abs(plan.allocations.reduce((sum, row) => sum + row.weight, plan.cashWeight) - 1) < 1e-6);
});

test('research prescreen favors active after-cost development evidence over idle winners', () => {
    const rows = [
        { candidate: candidate('idle'), result: { trades: 0, totalPnl: 0, profitFactor: 0 } },
        { candidate: candidate('active'), result: { trades: 15, totalPnl: 2, profitFactor: 1.3 } },
        { candidate: candidate('losing'), result: { trades: 18, totalPnl: -2, profitFactor: 0.8 } }
    ];
    assert.deepEqual(rankResearchPrescreen(rows).map(row => row.candidate.id), ['active', 'losing', 'idle']);
});

test('shadow replay records only candles arriving after candidate registration and is idempotent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-shadow-forward-'));
    const fixture = candidate('prospective');
    const fixtureBars = bars(420);
    const lab = new ShadowPortfolioLab({ statePath: path.join(root, 'shadow.json'),
        now: () => fixtureBars[319].timestamp });
    try {
        const baseline = lab.replayCandidate(fixture, fixtureBars.slice(0, 320));
        assert.equal(baseline.closedTrades, 0);
        const advanced = lab.replayCandidate(fixture, fixtureBars);
        const repeated = lab.replayCandidate(fixture, fixtureBars);
        assert.equal(repeated.closedTrades, advanced.closedTrades);
        assert.equal(repeated.lastEvaluatedBar, fixtureBars.at(-1).timestamp);
        assert.equal(repeated.prospectiveClosedTrades, repeated.closedTrades);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('shadow enrollment ignores already-completed cache backfill and freezes the candidate', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-shadow-freeze-'));
    const fixture = candidate('frozen');
    const fixtureBars = bars(420);
    const enrollment = fixtureBars[350].timestamp;
    const lab = new ShadowPortfolioLab({ statePath: path.join(root, 'shadow.json'),
        now: () => enrollment });
    try {
        lab.replayCandidate(fixture, fixtureBars.slice(0, 320));
        assert.equal(lab.replayCandidate(fixture, fixtureBars.slice(0, 351)).closedTrades, 0);
        const advanced = lab.replayCandidate(fixture, fixtureBars);
        const expected = backtestBars({ bars: fixtureBars, candidate: fixture,
            includeTrades: true, tradeStartIndex: 351 }).tradeLedger
            .filter(trade => trade.exitReason !== 'end_of_data');
        assert.equal(advanced.closedTrades, expected.length);
        const changed = structuredClone(fixture);
        changed.compiledStrategy.dsl.entry.minMomentum = 0.02;
        const blocked = lab.replayCandidate(changed, fixtureBars);
        assert.equal(blocked.replayBlockedReason, 'candidate_definition_changed');
        assert.equal(blocked.closedTrades, advanced.closedTrades);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('research director never mixes candidates across timeframe data', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-director-timeframes-'));
    const calls = [];
    const hourly = bars(400);
    const fifteen = bars(400).map((bar, index) => ({ ...bar, timestamp: hourly[0].timestamp + index * 15 * 60000 }));
    const oneHour = candidate('one-hour');
    const fifteenMinute = candidate('fifteen-minute');
    fifteenMinute.compiledStrategy.dsl.execution.timeframe = '15Min';
    const shadow = new ShadowPortfolioLab({ statePath: path.join(root, 'shadow.json') });
    const director = new TradingResearchDirector({
        reportPath: path.join(root, 'report.json'), shadow,
        backtester: { loadBars: async (_symbol, timeframe) => ({ bars: timeframe === '15Min' ? fifteen : hourly, timeframe }) },
        vectorbt: {
            search: ({ bars: input, candidates }) => {
                calls.push({ timeframe: candidates[0].compiledStrategy.dsl.execution.timeframe,
                    spacing: input[1].timestamp - input[0].timestamp, count: input.length });
                return candidates.map(value => ({ candidate: value, result: { totalPnl: 0, profitFactor: 0 } }));
            },
            probe: async () => ({ available: true })
        },
        freqtrade: {
            exportCandidate: async () => ({ paperOnly: true }),
            validateCandidate: async () => { throw new Error('externally rejected candidates must not run expensive validation'); },
            probe: async () => ({ available: false })
        }
    });
    try {
        const report = await director.run({ candidates: [oneHour, fifteenMinute] });
        assert.equal(report.summary.prospectiveEnrolled, 0);
        assert.equal(shadow.listStatuses().length, 0);
        assert.deepEqual(calls.sort((a, b) => a.spacing - b.spacing), [
            { timeframe: '15Min', spacing: 15 * 60000, count: 320 },
            { timeframe: '1H', spacing: 60 * 60000, count: 320 }
        ]);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('failed research can enter a separate bounded diagnostic shadow without promotion authority', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-diagnostic-shadow-'));
    const initial = bars(320);
    let current = initial;
    const fixture = candidate('diagnostic-only');
    fixture.economicsVersion = TRADING_ECONOMICS_VERSION;
    fixture.compiledStrategy.economicsVersion = TRADING_ECONOMICS_VERSION;
    const qualified = new ShadowPortfolioLab({ statePath: path.join(root, 'qualified.json'), now: () => initial.at(-1).timestamp });
    const diagnostic = new ShadowPortfolioLab({ statePath: path.join(root, 'diagnostic.json'), now: () => initial.at(-1).timestamp });
    const director = new TradingResearchDirector({ reportPath: path.join(root, 'report.json'), shadow: qualified,
        diagnosticShadow: diagnostic,
        backtester: { loadBars: async () => ({ bars: current }) },
        vectorbt: { search: ({ candidates }) => candidates.map(value => ({ candidate: value,
            result: { trades: 12, totalPnl: 2, profitFactor: 1.3, frictionCheck: { passed: true } } })),
            probe: async () => ({ available: false }) },
        freqtrade: { exportCandidate: async () => ({}), probe: async () => ({ available: false }) }
    });
    try {
        const first = await director.run({ candidates: [fixture] });
        assert.equal(first.summary.prospectiveEnrolled, 0);
        assert.equal(first.summary.diagnosticShadowObserved, 1);
        assert.equal(first.diagnosticShadow.promotionAllowed, false);
        assert.equal(first.shadowPortfolio.allocations.length, 0);
        assert.equal(qualified.listStatuses().length, 0);
        assert.equal(diagnostic.status(fixture.id).closedTrades, 0);
        current = bars(350);
        const second = await director.run({ candidates: [] });
        assert.equal(second.diagnosticShadow.candidates.length, 1);
        assert.equal(diagnostic.status(fixture.id).lastEvaluatedBar, current.at(-1).timestamp);
        assert.equal(qualified.listStatuses().length, 0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('offline evolution recovers its crypto universe when mutable candidate queues are empty', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-evolution-recovery-'));
    const reportPath = path.join(root, 'offline.json');
    const emptySimPath = path.join(root, 'sim.json');
    const equityLedgerPath = path.join(root, 'ledger.json');
    await fs.writeFile(emptySimPath, JSON.stringify({ paperQueue: [], selectedIncumbent: null }));
    await fs.writeFile(equityLedgerPath, JSON.stringify({ entries: [{
        strategyId: 'equity_only', symbol: 'SPY', assetClass: 'equity'
    }] }));
    const fixture = candidate('recoverable-template');
    fixture.symbol = 'BTC-USD';
    await fs.writeFile(reportPath, JSON.stringify({
        topCandidates: [{ candidate: fixture }], qualifiedCandidates: []
    }));
    const lab = new OfflineStrategyEvolutionLab({
        reportPath,
        backtester: { loadBars: async symbol => ({ bars: bars(220), symbol, timeframe: '1H' }) }
    });
    try {
        const report = await lab.runFromExistingReports({
            simPath: emptySimPath,
            ledgerPath: equityLedgerPath,
            previousEvolutionPath: reportPath,
            populationSize: 8,
            generations: 1,
            folds: 2,
            seed: 'recovery-fixture'
        });
        assert.equal(report.summary.evaluations, 8);
        assert.ok(report.summary.bases > 0);
        assert.ok(report.topCandidates.every(row => /-USD$/.test(row.candidate.symbol)));
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});
