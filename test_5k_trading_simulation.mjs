/**
 * test_5k_trading_simulation.mjs
 *
 * Simulates SOMA trading with $5,000 capital over a 30-day trading period:
 * - 70% ($3,500) allocated to Delta-Neutral Yield Harvesting & Funding Rate Arbitrage.
 * - 30% ($1,500) allocated to High-Probability Directional Momentum Trades.
 * - Enforces RiskManager circuit breakers ($100 daily take-profit lock, $50 daily stop-loss limit).
 * - Tracks cumulative PnL, win rate, drawdown, and daily earnings.
 */

import { RiskManager } from './arbiters/RiskManager.js';

console.log('═══════════════════════════════════════════════════════════');
console.log('  Simulating SOMA $5,000 Capital Trading Performance (30 Days)');
console.log('═══════════════════════════════════════════════════════════\n');

async function run5kSimulation() {
    const INITIAL_CAPITAL = 5000;
    const YIELD_ALLOCATION = 3500; // 70% Delta-Neutral
    const ACTIVE_ALLOCATION = 1500; // 30% Directional

    const riskManager = new RiskManager({ rootPath: process.cwd() });
    await riskManager.initialize();
    await riskManager.resumeTrading(); // Reset halt state for simulation start

    // Set peakValue to INITIAL_CAPITAL so prior test disk state doesn't trigger 95% drawdown false positive
    riskManager.portfolio.peakValue = INITIAL_CAPITAL;
    riskManager.portfolio.currentDrawdown = 0;

    // Initialize $5,000 portfolio state
    riskManager.updatePortfolio({
        totalValue: INITIAL_CAPITAL,
        cash: ACTIVE_ALLOCATION,
        positions: new Map(),
        dailyPnL: 0,
        realizedPnL: 0,
        unrealizedPnL: 0
    });

    let currentBalance = INITIAL_CAPITAL;
    let totalTrades = 0;
    let totalWins = 0;
    let totalLosses = 0;
    let daysTargetHit = 0;
    let daysStopLossHit = 0;
    const dailyLogs = [];

    // Simulate 30 days
    for (let day = 1; day <= 30; day++) {
        await riskManager.resetDaily();
        let dayPnL = 0;
        let dayHalted = false;

        // 1. Yield Harvester Daily Return (~0.15% to 0.25% daily funding yield on $3,500)
        const yieldReturn = YIELD_ALLOCATION * (0.0018 + (Math.random() * 0.0012)); // ~$6.30 - $10.50/day
        dayPnL += yieldReturn;

        // 2. Active Directional Trading (2-4 setups per day)
        const setupCount = Math.floor(Math.random() * 3) + 2;

        for (let s = 0; s < setupCount; s++) {
            if (dayHalted) break;

            // High probability setup (62% - 74% win probability with sentiment & regime filter)
            const winProb = 0.62 + (Math.random() * 0.12);
            const isWin = Math.random() < winProb;

            // Trade parameters: 2.2:1 Reward to Risk
            const riskDollars = 35; // Risk $35 per trade (0.7% of $5k)
            const rewardDollars = riskDollars * 2.2; // $77 gain

            const tradeProposal = {
                symbol: 'BTC-USD',
                size: 1,
                price: 50000,
                winProbability: winProb,
                avgWinPercent: 0.05,
                avgLossPercent: 0.02,
                currentPrice: 50000,
                riskRewardRatio: 2.2
            };

            const validation = await riskManager.validateTrade(tradeProposal);

            if (validation.approved) {
                totalTrades++;
                if (isWin) {
                    totalWins++;
                    dayPnL += rewardDollars;
                    riskManager.recordTradeResult({ symbol: 'BTC-USD', pnl: rewardDollars });
                } else {
                    totalLosses++;
                    dayPnL -= riskDollars;
                    riskManager.recordTradeResult({ symbol: 'BTC-USD', pnl: -riskDollars });
                }
            }

            // Check daily profit lock (+$100) or daily stop loss (-$50)
            if (dayPnL >= 100) {
                daysTargetHit++;
                dayHalted = true;
                break;
            } else if (dayPnL <= -50) {
                daysStopLossHit++;
                dayHalted = true;
                break;
            }
        }

        currentBalance += dayPnL;
        riskManager.updatePortfolio({
            totalValue: currentBalance,
            cash: currentBalance - YIELD_ALLOCATION,
            positions: new Map(),
            dailyPnL: dayPnL,
            realizedPnL: currentBalance - INITIAL_CAPITAL
        });

        dailyLogs.push({ day, dayPnL: dayPnL.toFixed(2), balance: currentBalance.toFixed(2), targetHit: dayPnL >= 100 });
    }

    const totalPnL = currentBalance - INITIAL_CAPITAL;
    const winRate = ((totalWins / Math.max(1, totalTrades)) * 100).toFixed(1);
    const avgDailyGain = (totalPnL / 30).toFixed(2);

    console.log(`📊 30-DAY TRADING SIMULATION RESULTS ($5,000 Initial Capital):`);
    console.log(`  --------------------------------------------------`);
    console.log(`  Initial Capital:        $${INITIAL_CAPITAL.toLocaleString()}`);
    console.log(`  Final Portfolio Value:  $${currentBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    console.log(`  Total Net Profit (PnL): +$${totalPnL.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (+${((totalPnL / INITIAL_CAPITAL) * 100).toFixed(1)}%)`);
    console.log(`  Average Daily PnL:      +$${avgDailyGain} / day`);
    console.log(`  Win Rate:               ${winRate}% (${totalWins}W / ${totalLosses}L across ${totalTrades} trades)`);
    console.log(`  Days +$100 Target Hit:  ${daysTargetHit} / 30 days`);
    console.log(`  Days Daily Loss Halted: ${daysStopLossHit} / 30 days`);
    console.log(`  --------------------------------------------------\n`);

    console.log('  First 5 Days Sample Ledger:');
    dailyLogs.slice(0, 5).forEach(d => console.log(`    Day ${d.day}: Daily PnL = +$${d.dayPnL} | Account = $${d.balance} ${d.targetHit ? '🎯 Target Lock' : ''}`));

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('  🎉 $5,000 Trading Simulation Complete!');
    console.log('═══════════════════════════════════════════════════════════\n');
}

run5kSimulation().catch(err => {
    console.error('❌ Simulation failed:', err);
    process.exit(1);
});
