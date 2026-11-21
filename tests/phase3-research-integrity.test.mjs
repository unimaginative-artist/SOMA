import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { TradingBacktestArbiter } from '../arbiters/TradingBacktestArbiter.js';
import {
    OfflineStrategyEvolutionLab,
    CRYPTO_PARAM_FLOORS,
    applyVenueParamFloors,
    evaluateWalkForward,
    mutateCandidate
} from '../server/finance/OfflineStrategyEvolutionLab.js';
import { TradingResearchDirector } from '../server/finance/TradingResearchDirector.js';
import { HollyPlaybookEngine } from '../server/finance/HollyPlaybookEngine.js';
import { ShadowPortfolioLab } from '../server/finance/ShadowPortfolioLab.js';
import { SimToLiveReconciler, computeContinuousAuditedDrawdownPct } from '../core/signals/generator/SimToLiveReconciler.js';
import { TradeLogger } from '../server/finance/TradeLogger.js';
import { PaperExecutionSimulator } from '../server/finance/PaperExecutionSimulator.js';
import { hashEvidence } from '../server/finance/PaperTradeIntegrity.js';
import { compileMarketLabEntry } from '../server/finance/MarketStrategyCompiler.js';
import { TRADING_ECONOMICS_VERSION } from '../server/finance/TradingResearchPolicy.js';

function makeTrendBars(count = 450, start = 1700000000000) {
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        // Strong cyclical wave so both fast/slow SMAs cross multiple times across every fold
        const wave = Math.sin(i / 14) * 0.008 + (i % 45 < 30 ? 0.004 : -0.003);
        price = Math.max(10, price * (1 + wave));
        return {
            timestamp: start + i * 3600000,
            open: price * 0.998,
            high: price * 1.006,
            low: price * 0.994,
            close: price,
            volume: 2000 + i
        };
    });
}

function makeChoppyBars(count = 400, start = 1700000000000) {
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        price *= 1 + (i % 2 === 0 ? -0.0025 : 0.0018);
        return {
            timestamp: start + i * 3600000,
            open: price * 0.999,
            high: price * 1.002,
            low: price * 0.998,
            close: price,
            volume: 1000 + i
        };
    });
}

function makeCandidate({ id = 'phase3-cand', symbol = 'BTC-USD', slowWindow = 34, fastWindow = 8, stopLossPct = 0.02, takeProfitPct = 0.05 } = {}) {
    return {
        id,
        strategyId: 'soma_trend_research',
        symbol,
        economicsVersion: TRADING_ECONOMICS_VERSION,
        compiledStrategy: {
            id: `${id}-compiled`,
            strategyId: 'soma_trend_research',
            symbol: symbol.replace(/-USD$/i, ''),
            paperOnly: true,
            economicsVersion: TRADING_ECONOMICS_VERSION,
            dsl: {
                entry: {
                    mode: 'trend',
                    direction: 'long_only',
                    allowedRegimes: ['ALL'],
                    fastWindow,
                    slowWindow,
                    minMomentum: 0.002
                },
                exit: {
                    stopLossPct,
                    takeProfitPct,
                    trailingStopPct: 0.015,
                    exitMomentum: -0.001,
                    maxPositionAgeMs: 48 * 3600000
                },
                sizing: { maxPositionPct: 0.03, maxPaperTradeValue: 250 },
                execution: { timeframe: '1H', style: 'taker_market' }
            }
        }
    };
}

test('Phase 3 (TradingBacktestArbiter): isolates writes to backtest-arbiter-sandbox.json and tags diagnosticOnly', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-phase3-arbiter-'));
    const canonicalPath = path.join(root, 'strategy-ledger.json');
    const sandboxPath = path.join(root, 'backtest-arbiter-sandbox.json');
    try {
        const arbiter = new TradingBacktestArbiter({ system: {}, messageBroker: null });
        assert.match(arbiter.strategyLedgerPath, /backtest-arbiter-sandbox\.json$/);
        assert.doesNotMatch(arbiter.strategyLedgerPath, /strategy-ledger\.json$/);

        // Even if pointed at strategy-ledger.json, synthetic entries must redirect to backtest-arbiter-sandbox.json
        arbiter.strategyLedgerPath = canonicalPath;
        await arbiter._injectToLedger(
            { name: 'SynthVariant', symbol: 'BTC-USD', parameters: { stopLossPct: 0.03 } },
            { symbol: 'BTC-USD', winRate: 0.6, profitFactor: 1.5, maxDrawdown: 0.08, syntheticBacktest: true }
        );

        await assert.rejects(() => fs.stat(canonicalPath));
        const saved = JSON.parse(await fs.readFile(sandboxPath, 'utf8'));
        assert.equal(saved.length, 1);
        assert.equal(saved[0].diagnosticOnly, true);
        assert.equal(saved[0].paperPromotionAllowed, false);
        assert.equal(saved[0].syntheticBacktest, true);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Phase 3 (OfflineStrategyEvolutionLab): enforces fee-viable crypto floors without raising equity floors', () => {
    const tinyCrypto = applyVenueParamFloors({
        stopLossPct: 0.003,
        takeProfitPct: 0.006,
        trailingStopPct: 0.003,
        maxHoldBars: 4,
        minMomentum: 0.0002
    }, 'BTC-USD');
    assert.ok(tinyCrypto.stopLossPct >= CRYPTO_PARAM_FLOORS.stopLossPct);
    assert.ok(tinyCrypto.takeProfitPct >= CRYPTO_PARAM_FLOORS.takeProfitPct);
    assert.ok(tinyCrypto.takeProfitPct >= tinyCrypto.stopLossPct * CRYPTO_PARAM_FLOORS.minRewardToRisk - 1e-9);
    assert.ok(tinyCrypto.trailingStopPct >= CRYPTO_PARAM_FLOORS.trailingStopPct);
    assert.ok(tinyCrypto.maxHoldBars >= CRYPTO_PARAM_FLOORS.maxHoldBars);
    assert.ok(tinyCrypto.minMomentum >= CRYPTO_PARAM_FLOORS.minMomentum);

    // Non-crypto equity genome preserves tighter parameters
    const equity = applyVenueParamFloors({
        stopLossPct: 0.005,
        takeProfitPct: 0.012,
        trailingStopPct: 0.004,
        maxHoldBars: 6,
        minMomentum: 0.0004
    }, 'SPY');
    assert.equal(equity.stopLossPct, 0.005);
    assert.equal(equity.takeProfitPct, 0.012);
    assert.equal(equity.maxHoldBars, 6);

    // Multiple mutations on BTC-USD never escape crypto floors
    const seed = makeCandidate({ symbol: 'BTC-USD', stopLossPct: 0.004, takeProfitPct: 0.008 });
    for (let step = 0; step < 25; step++) {
        const mutated = mutateCandidate(seed);
        const exit = mutated.compiledStrategy.dsl.exit;
        const entry = mutated.compiledStrategy.dsl.entry;
        assert.ok(exit.stopLossPct >= CRYPTO_PARAM_FLOORS.stopLossPct, `stopLossPct violated floor: ${exit.stopLossPct}`);
        assert.ok(exit.takeProfitPct >= CRYPTO_PARAM_FLOORS.takeProfitPct, `takeProfitPct violated floor: ${exit.takeProfitPct}`);
        assert.ok(exit.takeProfitPct + 1e-6 >= exit.stopLossPct * CRYPTO_PARAM_FLOORS.minRewardToRisk);
        assert.ok(exit.trailingStopPct >= CRYPTO_PARAM_FLOORS.trailingStopPct);
        assert.ok(entry.minMomentum >= CRYPTO_PARAM_FLOORS.minMomentum);
    }
});

test('Phase 3 (OfflineStrategyEvolutionLab): slowWindow=120 receives sufficient per-fold warmup on 450 bars and emits pboBySegment', async () => {
    const slowBars = makeTrendBars(450);
    const slowCand = makeCandidate({ id: 'slow-120', fastWindow: 12, slowWindow: 120 });
    const wf = evaluateWalkForward({ bars: slowBars, candidate: slowCand, folds: 3 });
    assert.equal(wf.folds.length, 3);
    // Previously validationStart - 40 gave 40 + 75 = 115 bars (< slowWindow 120 + 2), forcing 0 trades in every fold
    assert.ok(wf.totalTrades > 0, `expected >0 trades across slowWindow=120 folds, got ${wf.totalTrades}`);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-phase3-evolab-'));
    try {
        const lab = new OfflineStrategyEvolutionLab({
            reportPath: path.join(root, 'offline.json'),
            backtester: { loadBars: async symbol => ({ bars: slowBars, symbol, timeframe: '1H' }) }
        });
        const report = await lab.evolve({
            bases: [makeCandidate({ symbol: 'BTC-USD', slowWindow: 34 })],
            populationSize: 8,
            generations: 1,
            folds: 3,
            seed: 'phase3-segment-pbo'
        });
        assert.ok(report.selectionDiagnostics.pboBySegment, 'expected pboBySegment in selectionDiagnostics');
        assert.ok(report.selectionDiagnostics.pboBySegment['BTC-USD:1H'], 'expected BTC-USD:1H entry in pboBySegment');
        assert.equal(report.policy.perSegmentPbo, true);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Phase 3 (TradingResearchDirector): removes Holly canonical bypass when validation fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-phase3-director-'));
    const bars = makeChoppyBars(400);
    const failing = makeCandidate({ id: 'failing-cand', symbol: 'BTC-USD' });
    const holly = new HollyPlaybookEngine({ playbookPath: path.join(root, 'holly-playbook.json') });
    const director = new TradingResearchDirector({
        reportPath: path.join(root, 'director-report.json'),
        holly,
        shadow: new ShadowPortfolioLab({ statePath: path.join(root, 'shadow.json') }),
        diagnosticShadow: new ShadowPortfolioLab({ statePath: path.join(root, 'diag-shadow.json') }),
        backtester: { loadBars: async symbol => ({ bars, symbol, timeframe: '1H' }) },
        vectorbt: {
            search: ({ candidates }) => candidates.map(c => ({ candidate: c, result: { trades: 15, totalPnl: 5, profitFactor: 1.3 } })),
            probe: async () => ({ available: false })
        },
        freqtrade: { exportCandidate: async () => ({ paperOnly: true }), probe: async () => ({ available: false }) }
    });
    try {
        const report = await director.run({ candidates: [failing] });
        assert.equal(report.summary.researchPassed, 0);
        const savedPlaybook = JSON.parse(await fs.readFile(path.join(root, 'holly-playbook.json'), 'utf8'));
        for (const regime of ['trending_bull', 'trending_bear', 'mean_reverting', 'high_volatility']) {
            assert.equal(savedPlaybook.playbook[regime].length, 0, `expected 0 unvalidated Holly picks for ${regime}`);
            assert.equal(report.hollyPlaybook.counts[regime], 0);
        }
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Phase 3 (SimToLiveReconciler): computes continuous audited equity drawdown only from valid 11-stage matched trades', async () => {
    assert.equal(computeContinuousAuditedDrawdownPct([], 10000), null);
    assert.equal(computeContinuousAuditedDrawdownPct([
        { status: 'closed', exit_time: '2026-11-20T01:00:00Z', pnl: 500 },
        { status: 'closed', exit_time: '2026-11-20T02:00:00Z', pnl: -1050 }
    ], 10000), 10);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-phase3-reconciler-'));
    const logger = new TradeLogger(path.join(root, 'trades.db'));
    logger.initialize();
    const simulator = new PaperExecutionSimulator({ rejectProbability: 0 });
    try {
        const paramHash = hashEvidence({ phase3: true });
        const rawEntry = {
            id: 'real-avax-sim',
            source: 'market-simulation-lab',
            paperOnly: true,
            asset: { symbol: 'AVAX-USD', assetClass: 'crypto', allowShort: false },
            strategy: { id: 'vortex', name: 'vortex' },
            paperAccount: { averageDollarPnl: 12 },
            metrics: { trades: 200, winRate: 0.65, profitFactor: 1.8, maxDrawdown: 0.08, averageDollarPnl: 12, prometheusScore: 0.85 },
            dataSource: 'real',
            realDataBars: 720,
            walkForward: { passes: true, grade: 'ROBUST', oos: { trades: 40, totalPnl: 100 } },
            prometheusScore: 0.85
        };
        const compiled = compileMarketLabEntry(rawEntry);
        const identity = {
            strategyId: 'vortex',
            strategyVersion: compiled.compiledStrategy.id,
            symbol: 'AVAX-USD',
            timeframe: '4H',
            signalSource: 'compiled_strategy',
            parameterHash: paramHash,
            ruleVersion: compiled.compiledStrategy.id,
            runId: 'phase3-run'
        };
        const ledgerEntry = {
            ...rawEntry,
            promotionEvidenceBinding: {
                strategyId: identity.strategyId,
                strategyVersion: identity.strategyVersion,
                parameterHash: identity.parameterHash,
                symbol: identity.symbol,
                timeframe: identity.timeframe
            }
        };

        const marketLedgerPath = path.join(root, 'strategy-ledger.json');
        await fs.writeFile(marketLedgerPath, JSON.stringify([ledgerEntry], null, 2), 'utf8');

        // 1. Legacy/merely-tagged row must still yield maxDrawdownPct: null
        const legacyReconciler = new SimToLiveReconciler({
            marketLedgerPath,
            reportPath: path.join(root, 'report-legacy.json'),
            closedTrades: [{ id: 1, symbol: 'AVAX-USD', strategy: 'vortex', status: 'closed', pnl: -50, mode: 'paper' }],
            performanceGuard: { evaluate: () => ({ allowed: true, reasons: [], action: 'allow', stats: {} }) },
            calibrationTracker: { observe() {}, discountFor: () => 1, summary: () => ({}), save() {} }
        });
        const legacyReport = await legacyReconciler.runReconciliation();
        assert.equal(legacyReport.paperQueue[0].paper.maxDrawdownPct, null);
        assert.equal(legacyReport.paperQueue[0].paper.maxDrawdownStatus, 'unavailable_missing_equity_baseline');

        // 2. Two valid 11-stage audited & binding-matched closed trades compute continuous_equity drawdown
        const recordAuditedTrade = (entryRef, exitRef) => {
            const fill = simulator.simulateFill({ symbol: identity.symbol, side: 'buy', qty: 2, referencePrice: entryRef, allowPartialFill: false });
            const id = logger.logTradeEntry({
                orderId: fill.orderId,
                symbol: identity.symbol,
                side: 'buy',
                qty: 2,
                strategy: identity.strategyId,
                attribution: { ...identity, executionMode: 'paper' },
                filledPrice: fill.filledPrice,
                entryPrice: fill.filledPrice,
                entryFee: fill.fee,
                mode: 'paper',
                broker: 'autonomous_paper',
                paperFill: fill,
                paperAdmission: { source: 'RiskGateway', admitted: true, checkedAt: new Date().toISOString(), signal: 'BUY' }
            });
            const exit = simulator.simulateFill({ symbol: identity.symbol, side: 'sell', qty: 2, referencePrice: exitRef, allowPartialFill: false });
            assert.equal(logger.logTradeExit(id, { exitPrice: exit.filledPrice, exitFee: exit.fee, paperFill: exit }), true);
        };
        recordAuditedTrade(100, 120); // Win (~+$40) -> raises peak
        recordAuditedTrade(100, 75);  // Loss (~-$50) -> measurable drawdown from peak

        const closed = logger.getClosedTrades();
        const auditedReconciler = new SimToLiveReconciler({
            marketLedgerPath,
            reportPath: path.join(root, 'report-audited.json'),
            closedTrades: closed,
            baseCapital: 1000,
            performanceGuard: { evaluate: () => ({ allowed: true, reasons: [], action: 'allow', stats: {} }) },
            calibrationTracker: { observe() {}, discountFor: () => 1, summary: () => ({}), save() {} }
        });
        const auditedReport = await auditedReconciler.runReconciliation();
        const item = auditedReport.paperQueue[0];
        assert.equal(item.paper.trades, 2);
        assert.equal(item.paper.maxDrawdownStatus, 'continuous_equity');
        assert.ok(Number.isFinite(item.paper.maxDrawdownPct));
        assert.ok(item.paper.maxDrawdownPct > 0);
    } finally {
        logger.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});
