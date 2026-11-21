import assert from 'node:assert/strict';
import { applyTierProfile, clampTier, evaluatePromotionLadder, getTier, wilsonLowerBound, hasRealOutOfSampleEvidence } from '../server/finance/PromotionLadder.js';

const binding = { strategyId: 'fixture', strategyVersion: 'v1', parameterHash: 'a'.repeat(64), symbol: 'ETH-USD', timeframe: '4H',
    datasetId: 'sealed', datasetVersion: 'v1', startAt: '2026-01-01', endAt: '2026-02-01', runId: 'run-1',
    codeRevision: 'a'.repeat(40), executionCosts: { model: 'fixture', feeBps: 25, spreadBps: 10, slippageBps: 2 } };
const holdout = (trades, pnl) => ({ status: 'completed', best: { trades, pnl, scope: 'out_of_sample', binding } });
const integrity = { expectedBinding: binding, drawdownStatus: 'continuous_equity', lifetimeEligiblePnl: 40, incompleteCount: 0, attributionComplete: true };

function test(name, fn) {
    try {
        fn();
        console.log(`OK ${name}`);
    } catch (error) {
        console.error(`FAIL ${name}: ${error.message}`);
        process.exitCode = 1;
    }
}

test('weak paper evidence stays paper-only', () => {
    const result = evaluatePromotionLadder({
        stats: { totalTrades: 12, winRate: 50, profitFactor: 1.1 },
        activeStrategy: { score: 0.5 },
        testingDays: 1,
        worstTradePct: 8,
        latestTraining: null
    });

    assert.equal(result.maxEligibleTier, 'paper');
    assert.equal(result.liveEligible, false);
    assert.equal(result.nextTier, 'tiny_live');
    assert.ok(result.nextBlockedBy.length > 0);
});

test('wilsonLowerBound computes accurate 95% confidence lower bounds', () => {
    assert.equal(wilsonLowerBound(0, 0), 0);
    assert.equal(wilsonLowerBound(4, 4), 51.01, '4/4 wins only yields 51.01% lower bound (coin toss territory)');
    assert.equal(wilsonLowerBound(80, 125), 55.28, '64% over 125 trades yields 55.28% lower bound');
});

test('hasRealOutOfSampleEvidence requires at least 30 trades and positive PnL', () => {
    assert.equal(hasRealOutOfSampleEvidence(null), false);
    assert.equal(hasRealOutOfSampleEvidence({ best: { score: 0.8 } }), false, 'No trades or pnl fails');
    assert.equal(hasRealOutOfSampleEvidence({ best: { trades: 10, pnl: 50 } }), false, 'Under 30 trades fails');
    assert.equal(hasRealOutOfSampleEvidence({ best: { trades: 35, pnl: -10 } }), false, 'Negative pnl fails');
    assert.equal(hasRealOutOfSampleEvidence({ best: { trades: 35, pnl: 15.2 } }), false, 'Unbound result fails');
    assert.equal(hasRealOutOfSampleEvidence(holdout(35, 15.2), { expectedBinding: binding }), true);
});

test('strong paper evidence unlocks tiny live only', () => {
    const result = evaluatePromotionLadder({
        stats: { totalTrades: 125, winRate: 64, profitFactor: 1.7, profitFactorStatus: 'comparable', totalPnl: 30 },
        activeStrategy: { ...binding, score: 0.78 },
        testingDays: 8,
        worstTradePct: 6,
        latestTraining: holdout(40, 65.2), integrity
    });

    assert.equal(result.maxEligibleTier, 'tiny_live');
    assert.equal(result.liveEligible, true);
    assert.equal(result.tiers.tiny_live.eligible, true);
    assert.equal(result.tiers.small_live.eligible, false);
});

test('live evidence unlocks small live but not normal', () => {
    const result = evaluatePromotionLadder({
        stats: { totalTrades: 200, winRate: 66, profitFactor: 1.9, profitFactorStatus: 'comparable', totalPnl: 45 },
        activeStrategy: { ...binding, score: 0.82 },
        testingDays: 15,
        worstTradePct: 5,
        latestTraining: holdout(50, 110), integrity,
        liveStats: { closedTrades: 80, profitFactor: 1.18, avgSlippagePct: 0.05, emergencyStops: 0, maxDrawdownPct: 3 }
    });

    assert.equal(result.maxEligibleTier, 'small_live');
    assert.equal(result.tiers.small_live.eligible, true);
    assert.equal(result.tiers.normal_live.eligible, false);
});

test('tier profile applies hard trade limits', () => {
    const config = applyTierProfile({ minConfidence: 0.2, maxTradeValue: 9999 }, 'tiny_live');
    assert.equal(config.promotionTier, 'tiny_live');
    assert.equal(config.liveTradingEnabled, true);
    assert.equal(config.maxTradeValue, 25);
    assert.equal(config.maxOpenPositions, 1);
    assert.equal(config.minConfidence, 0.75);
});

test('requested tier is clamped to eligible tier', () => {
    assert.equal(clampTier('normal_live', 'paper'), 'paper');
    assert.equal(clampTier('normal_live', 'tiny_live'), 'tiny_live');
    assert.equal(clampTier('small_live', 'normal_live'), 'small_live');
    assert.equal(getTier('missing').id, 'paper');
});
