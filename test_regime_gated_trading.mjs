/**
 * test_regime_gated_trading.mjs
 *
 * Verifies the Market Regime Strategy Gate in RiskManager.js:
 * 1. Rejects long buys in TRENDING_BEAR regimes.
 * 2. Rejects momentum/breakout strategies in RANGING regimes.
 * 3. Approves momentum strategies in TRENDING_BULL / BREAKOUT regimes.
 */

import { RiskManager } from './arbiters/RiskManager.js';
import { MarketRegimeDetector } from './arbiters/MarketRegimeDetector.js';
import assert from 'assert';

console.log('═══════════════════════════════════════════════════════════');
console.log('  Testing Market Regime Strategy Gate in RiskManager');
console.log('═══════════════════════════════════════════════════════════\n');

async function testRegimeGate() {
    const riskManager = new RiskManager({ rootPath: process.cwd() });
    await riskManager.initialize();
    await riskManager.resumeTrading();

    riskManager.portfolio.peakValue = 5000;
    riskManager.updatePortfolio({ totalValue: 5000, cash: 5000, positions: new Map() });

    console.log('[Test 1] Trade in TRENDING_BEAR regime (Should REJECT long buy)...');
    const bearTrade = {
        symbol: 'BTC-USD',
        side: 'buy',
        size: 1,
        price: 50000,
        regime: 'TRENDING_BEAR',
        winProbability: 0.65,
        riskRewardRatio: 2.0
    };

    const bearValidation = await riskManager.validateTrade(bearTrade);
    console.log(`  Approved: ${bearValidation.approved ? 'YES ❌ (Failure)' : 'NO ✅ (Correctly Rejected)'}`);
    console.log(`  Violation: ${bearValidation.violations.find(v => v.rule === 'REGIME_MISMATCH')?.message}`);
    assert.strictEqual(bearValidation.approved, false, 'Long buy must be rejected in TRENDING_BEAR');

    console.log('\n[Test 2] Momentum trade in RANGING regime (Should REJECT)...');
    const rangingTrade = {
        symbol: 'ETH-USD',
        side: 'buy',
        size: 1,
        price: 2000,
        strategy: 'momentum',
        regime: 'RANGING',
        winProbability: 0.65,
        riskRewardRatio: 2.0
    };

    const rangingValidation = await riskManager.validateTrade(rangingTrade);
    console.log(`  Approved: ${rangingValidation.approved ? 'YES ❌ (Failure)' : 'NO ✅ (Correctly Rejected)'}`);
    console.log(`  Violation: ${rangingValidation.violations.find(v => v.rule === 'REGIME_MISMATCH')?.message}`);
    assert.strictEqual(rangingValidation.approved, false, 'Momentum trade must be rejected in RANGING regime');

    console.log('\n[Test 3] Momentum trade in TRENDING_BULL regime (Should APPROVE)...');
    const bullTrade = {
        symbol: 'BTC-USD',
        side: 'buy',
        size: 0.05,
        price: 50000,
        strategy: 'momentum',
        regime: 'TRENDING_BULL',
        winProbability: 0.70,
        avgWinPercent: 0.05,
        avgLossPercent: 0.02,
        currentPrice: 50000,
        riskRewardRatio: 2.5
    };

    const bullValidation = await riskManager.validateTrade(bullTrade);
    console.log(`  Approved: ${bullValidation.approved ? 'YES ✅ (Passed)' : 'NO ❌ (Failure)'}`);
    assert.strictEqual(bullValidation.approved, true, 'Momentum trade must be approved in TRENDING_BULL');

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('  🎉 Market Regime Strategy Gate Verification PASSED!');
    console.log('═══════════════════════════════════════════════════════════\n');
}

testRegimeGate().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
