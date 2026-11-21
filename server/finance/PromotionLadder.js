import { hashEvidence } from './PaperTradeIntegrity.js';

export const PROMOTION_TIERS = [
    {
        id: 'paper',
        label: 'Paper Trading',
        liveTradingEnabled: false,
        profile: {
            maxTradeValue: 1000,
            maxDailyLoss: 500,
            maxDailyTrades: 50,
            maxOpenPositions: 3,
            maxPositionPct: 0.08,
            minConfidence: 0.52,
            cooldownMs: 120000,
            maxPaperTradeValue: 1000
        }
    },
    {
        id: 'tiny_live',
        label: 'Tiny Live',
        liveTradingEnabled: true,
        typedConfirmation: 'ENABLE TINY LIVE',
        profile: {
            maxTradeValue: 25,
            maxDailyLoss: 10,
            maxDailyTrades: 5,
            maxOpenPositions: 1,
            maxPositionPct: 0.01,
            minConfidence: 0.75,
            cooldownMs: 300000,
            maxSessionDrawdownPct: 0.01
        }
    },
    {
        id: 'small_live',
        label: 'Small Live',
        liveTradingEnabled: true,
        typedConfirmation: 'ENABLE SMALL LIVE',
        profile: {
            maxTradeValue: 100,
            maxDailyLoss: 35,
            maxDailyTrades: 8,
            maxOpenPositions: 2,
            maxPositionPct: 0.025,
            minConfidence: 0.72,
            cooldownMs: 240000,
            maxSessionDrawdownPct: 0.02
        }
    },
    {
        id: 'normal_live',
        label: 'Normal Live',
        liveTradingEnabled: true,
        typedConfirmation: 'ENABLE NORMAL LIVE',
        profile: {
            maxTradeValue: 500,
            maxDailyLoss: 125,
            maxDailyTrades: 12,
            maxOpenPositions: 3,
            maxPositionPct: 0.05,
            minConfidence: 0.68,
            cooldownMs: 180000,
            maxSessionDrawdownPct: 0.035
        }
    }
];

const TIER_INDEX = new Map(PROMOTION_TIERS.map((tier, index) => [tier.id, index]));

function finite(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function normalizeWinRate(value) {
    const n = finite(value, 0);
    return n <= 1 ? n * 100 : n;
}

function gate(id, label, passed, detail, value = null, threshold = null) {
    return { id, label, passed: !!passed, detail, value, threshold };
}

/**
 * Wilson score 95% lower bound on win rate. A point estimate of 60% over 100
 * trades can be a lucky 53% strategy; the lower bound is what we can actually
 * claim with confidence. Returns percent (0-100).
 */
export function wilsonLowerBound(wins, trades, z = 1.96) {
    const n = finite(trades, 0);
    if (n <= 0) return 0;
    const p = Math.min(1, Math.max(0, finite(wins, 0) / n));
    const z2 = z * z;
    const denominator = 1 + z2 / n;
    const centre = p + z2 / (2 * n);
    const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
    return Number((((centre - margin) / denominator) * 100).toFixed(2));
}

/**
 * Real out-of-sample evidence: the latest training/backtest best must have a
 * meaningful sample AND be profitable. Previously any completed training job
 * with a `best` field passed — including a 1-trade, $0.0003 trial.
 */
export const PROMOTION_BINDING_FIELDS = ['strategyId', 'strategyVersion', 'parameterHash', 'symbol', 'timeframe',
    'datasetId', 'datasetVersion', 'startAt', 'endAt', 'runId', 'codeRevision', 'executionCosts'];

export function hasRealOutOfSampleEvidence(latestTraining, { minTrades = 30, expectedBinding } = {}) {
    const best = latestTraining?.best;
    const actual = best?.binding;
    if (!actual || !expectedBinding || latestTraining.status !== 'completed' || best.scope !== 'out_of_sample'
        || !Number.isInteger(best.trades) || best.trades < Math.max(30, minTrades)
        || !Number.isFinite(best.pnl) || best.pnl <= 0) return false;
    const costs = actual.executionCosts;
    if (!costs || typeof costs.model !== 'string' || !costs.model.trim()
        || !['feeBps', 'spreadBps'].every(key => Number.isFinite(costs[key]) && costs[key] >= 0)
        || !(Number.isFinite(costs.slippageBps) && costs.slippageBps >= 0 || typeof costs.impactModel === 'string' && costs.impactModel.trim())) return false;
    return PROMOTION_BINDING_FIELDS.every(key => key === 'executionCosts'
        ? Boolean(expectedBinding[key]) && hashEvidence(actual[key]) === hashEvidence(expectedBinding[key])
        : typeof actual[key] === 'string' && actual[key].trim() !== '' && actual[key] === expectedBinding[key])
        && /^[a-f0-9]{64}$/.test(actual.parameterHash)
        && /^[a-f0-9]{7,64}$/i.test(actual.codeRevision)
        && Date.parse(actual.startAt) < Date.parse(actual.endAt);
}

export function getTier(id = 'paper') {
    return PROMOTION_TIERS.find(tier => tier.id === id) || PROMOTION_TIERS[0];
}

export function clampTier(id = 'paper', maxEligibleTierId = 'paper') {
    const requested = TIER_INDEX.get(id) ?? 0;
    const eligible = TIER_INDEX.get(maxEligibleTierId) ?? 0;
    return PROMOTION_TIERS[Math.min(requested, eligible)]?.id || 'paper';
}

export function evaluatePromotionLadder({
    stats = {},
    activeStrategy = {},
    testingDays = 0,
    worstTradePct = 0,
    latestTraining = null,
    liveStats = {},
    policy = {},
    integrity = {}
} = {}) {
    const paperPolicy = {
        minClosedTrades: policy.minClosedTrades ?? 100,
        minTestingDays: policy.minTestingDays ?? 7,
        minWinRate: policy.minWinRate ?? 60,
        minWinRateWilsonLB: policy.minWinRateWilsonLB ?? 52,
        minProfitFactor: policy.minProfitFactor ?? 1.4,
        maxDrawdownPct: policy.maxDrawdownPct ?? 12,
        minMarketLabScore: policy.minMarketLabScore ?? 0.72,
        requireOutOfSample: policy.requireOutOfSample ?? true
    };

    const closedTrades = finite(stats.totalTrades, 0);
    const winRate = normalizeWinRate(stats.winRate);
    const wins = finite(stats.wins, Math.round((winRate / 100) * closedTrades));
    const winRateLB = wilsonLowerBound(wins, closedTrades);
    const profitFactor = finite(stats.profitFactor, 0);
    const marketLabScore = finite(activeStrategy.score, 0);
    const drawdownPct = Number.isFinite(worstTradePct) && integrity.drawdownStatus === 'continuous_equity' ? Math.abs(worstTradePct) : null;
    const binding = integrity.expectedBinding;
    const identityBound = Boolean(binding && ['strategyId', 'strategyVersion', 'parameterHash', 'symbol', 'timeframe']
        .every(key => typeof activeStrategy[key] === 'string' && activeStrategy[key] === binding[key]));
    const outOfSampleReady = identityBound && hasRealOutOfSampleEvidence(latestTraining, { expectedBinding: binding });
    const incompleteCount = integrity.incompleteCount;
    const maxIncomplete = Math.max(0, Number.isInteger(policy.maxIncompleteProvenance) ? policy.maxIncompleteProvenance : 0);

    const tinyGates = [
        gate('closedTrades', 'Closed paper trades', closedTrades >= paperPolicy.minClosedTrades, `${closedTrades}/${paperPolicy.minClosedTrades} closed paper trades`, closedTrades, paperPolicy.minClosedTrades),
        gate('testingAge', 'Testing age', finite(testingDays, 0) >= paperPolicy.minTestingDays, `${finite(testingDays, 0).toFixed(2)}/${paperPolicy.minTestingDays} calendar days`, finite(testingDays, 0), paperPolicy.minTestingDays),
        gate('winRate', 'Win rate', winRate >= paperPolicy.minWinRate, `${winRate.toFixed(1)}%/${paperPolicy.minWinRate}%`, winRate, paperPolicy.minWinRate),
        gate('winRateLB', 'Win rate (95% lower bound)', winRateLB >= paperPolicy.minWinRateWilsonLB, `${winRateLB.toFixed(1)}%/${paperPolicy.minWinRateWilsonLB}% Wilson LB over ${closedTrades} trades`, winRateLB, paperPolicy.minWinRateWilsonLB),
        gate('profitFactor', 'Profit factor', profitFactor >= paperPolicy.minProfitFactor, `${profitFactor.toFixed(2)}/${paperPolicy.minProfitFactor}`, profitFactor, paperPolicy.minProfitFactor),
        gate('drawdown', 'Drawdown cap', drawdownPct !== null && drawdownPct <= paperPolicy.maxDrawdownPct, drawdownPct === null ? 'continuous equity evidence unavailable' : `${drawdownPct.toFixed(2)}%/${paperPolicy.maxDrawdownPct}% max`, drawdownPct, paperPolicy.maxDrawdownPct),
        gate('accounting', 'Eligible P&L', Number.isFinite(integrity.lifetimeEligiblePnl) && integrity.lifetimeEligiblePnl > 0
            && Number.isFinite(stats.totalPnl) && stats.totalPnl > 0, 'requires positive eligible lifetime and window P&L', integrity.lifetimeEligiblePnl ?? null, 0),
        gate('provenance', 'Evidence integrity', identityBound && integrity.attributionComplete === true
            && Number.isInteger(incompleteCount) && incompleteCount >= 0 && incompleteCount <= maxIncomplete
            && stats.profitFactorStatus === 'comparable', 'requires exact candidate attribution, complete provenance and comparable metrics'),
        gate('marketLabScore', 'Market Lab score', marketLabScore >= paperPolicy.minMarketLabScore, `${marketLabScore.toFixed(3)}/${paperPolicy.minMarketLabScore}`, marketLabScore, paperPolicy.minMarketLabScore),
        gate('outOfSample', 'Out-of-sample check', outOfSampleReady, outOfSampleReady ? 'profitable holdout evidence (≥30 trades) present' : 'requires profitable out-of-sample evidence with ≥30 trades', outOfSampleReady, true)
    ];

    const liveTrades = finite(liveStats.closedTrades, 0);
    const liveProfitFactor = finite(liveStats.profitFactor, 0);
    const liveSlippageOk = Math.abs(finite(liveStats.avgSlippagePct, 0)) <= 0.35;
    const liveEmergencyStops = finite(liveStats.emergencyStops, 0);
    const liveDrawdown = Math.abs(finite(liveStats.maxDrawdownPct, 0));

    const smallGates = [
        gate('tinyLiveTrades', 'Tiny-live sample', liveTrades >= 50, `${liveTrades}/50 tiny-live closed trades`, liveTrades, 50),
        gate('tinyLiveProfitFactor', 'Live profit factor', liveProfitFactor >= 1.1, `${liveProfitFactor.toFixed(2)}/1.10`, liveProfitFactor, 1.1),
        gate('tinyLiveSlippage', 'Slippage', liveSlippageOk, `${Math.abs(finite(liveStats.avgSlippagePct, 0)).toFixed(3)}% avg slippage`, finite(liveStats.avgSlippagePct, 0), 0.35),
        gate('tinyLiveStops', 'Emergency stops', liveEmergencyStops === 0, `${liveEmergencyStops} emergency stops`, liveEmergencyStops, 0),
        gate('tinyLiveDrawdown', 'Live drawdown', liveDrawdown <= 6, `${liveDrawdown.toFixed(2)}%/6%`, liveDrawdown, 6)
    ];

    const normalGates = [
        gate('smallLiveTrades', 'Small-live sample', liveTrades >= 150, `${liveTrades}/150 live closed trades`, liveTrades, 150),
        gate('smallLiveProfitFactor', 'Live profit factor', liveProfitFactor >= 1.2, `${liveProfitFactor.toFixed(2)}/1.20`, liveProfitFactor, 1.2),
        gate('smallLiveDrawdown', 'Live drawdown', liveDrawdown <= 10, `${liveDrawdown.toFixed(2)}%/10%`, liveDrawdown, 10)
    ];

    // Paper-proven: a strategy that has EARNED its stripes on live paper alone —
    // the six rigorous performance gates below, WITHOUT the two offline-only gates
    // (marketLabScore, outOfSample) that a live paper canary can never have. This is
    // a review/nomination signal ONLY — it never flips liveEligible or triggers auto
    // promotion (real money still requires the full offline evidence + a human). It
    // gives a paper learning canary an honest path to graduate from "anonymous
    // canary" to "Owner, this one is worth a look" based purely on real forward paper.
    const PAPER_PERF_GATE_IDS = new Set(['closedTrades', 'testingAge', 'winRate', 'winRateLB', 'profitFactor', 'drawdown', 'accounting', 'provenance']);
    const paperPerfGates = tinyGates.filter(g => PAPER_PERF_GATE_IDS.has(g.id));
    const paperProven = paperPerfGates.every(g => g.passed);
    const paperProvenBlockedBy = paperPerfGates.filter(g => !g.passed);

    const tinyEligible = tinyGates.every(g => g.passed);
    const smallEligible = tinyEligible && smallGates.every(g => g.passed);
    const normalEligible = smallEligible && normalGates.every(g => g.passed);
    const maxEligibleTier = normalEligible ? 'normal_live' : smallEligible ? 'small_live' : tinyEligible ? 'tiny_live' : 'paper';
    const nextTier = maxEligibleTier === 'paper' ? 'tiny_live' : maxEligibleTier === 'tiny_live' ? 'small_live' : maxEligibleTier === 'small_live' ? 'normal_live' : null;
    const nextGates = nextTier === 'tiny_live' ? tinyGates : nextTier === 'small_live' ? smallGates : nextTier === 'normal_live' ? normalGates : [];

    return {
        maxEligibleTier,
        nextTier,
        paperProven,
        paperProvenBlockedBy,
        liveEligible: maxEligibleTier !== 'paper',
        tiers: {
            paper: { eligible: true, gates: [] },
            tiny_live: { eligible: tinyEligible, gates: tinyGates },
            small_live: { eligible: smallEligible, gates: smallGates },
            normal_live: { eligible: normalEligible, gates: normalGates }
        },
        nextBlockedBy: nextGates.filter(g => !g.passed),
        evaluatedAt: new Date().toISOString()
    };
}

export function applyTierProfile(baseConfig = {}, tierId = 'paper') {
    const tier = getTier(tierId);
    return {
        ...baseConfig,
        ...tier.profile,
        promotionTier: tier.id,
        liveTradingEnabled: tier.liveTradingEnabled
    };
}
