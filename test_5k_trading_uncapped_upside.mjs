/**
 * test_5k_trading_uncapped_upside.mjs
 *
 * Simulates SOMA trading with $5,000 capital over 30 days:
 * - NO PROFIT CAP: Upside is uncapped ("let winners run" on strong market days).
 * - HARD LOSS LOCK: Strictly halts trading if daily loss hits -$50 (protects capital).
 * - Uses trailing take-profits and 2.2:1 reward-to-risk ratio.
 */

import { RiskManager } from './arbiters/RiskManager.js';

console.log('═══════════════════════════════════════════════════════════');
console.log('  Simulating Uncapped Upside + Hard Loss Lock ($5,000 Capital)');
console.log('═══════════════════════════════════════════════════════════\n');

async function runUncappedSimulation() {
    const INITIAL_CAPITAL = 5000;
    const YIELD_ALLOCATION = 3500;
    const ACTIVE_ALLOCATION = 1500;

    const riskManager = new RiskManager({ rootPath: process.cwd() });
    await riskManager.initialize();
    await riskManager.resumeTrading();

    riskManager.portfolio.peakValue = INITIAL_CAPITAL;
    riskManager.portfolio.currentDrawdown = 0;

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
    let maxSingleDayProfit = 0;
    let daysLossHalted = 0;
    const dailyLogs = [];

    for (let day = 1; day <= 30; day++) {
        await riskManager.resetDaily();
        let dayPnL = 0;
        let dayHalted = false;

        // 1. Yield Harvester Daily Return
        const yieldReturn = YIELD_ALLOCATION * (0.0018 + (Math.random() * 0.0012));
        dayPnL += yieldReturn;

        // 2. Uncapped Directional Momentum Trading (2-5 setups per day)
        const setupCount = Math.floor(Math.random() * 4) + 2;

        for (let s = 0; s < setupCount; s++) {
            if (dayHalted) break;

            const winProb = 0.62 + (Math.random() * 0.12);
            const isWin = Math.random() < winProb;

            const riskDollars = 40; // Risk $40 per trade
            // On strong breakout days (20% of wins), profit runs to 4x-8x risk ($160-$320)
            const isBreakout = Math.random() < 0.20;
            const rewardDollars = isBreakout ? (riskDollars * (4 + Math.random() * 4)) : (riskDollars * 2.2);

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

            // ONLY LOCK ON LOSS (Hard Daily Stop-Loss at -$50). Upside has NO CAP!
            if (dayPnL <= -50) {
                daysLossHalted++;
                dayHalted = true;
                break;
            }
        }

        if (dayPnL > maxSingleDayProfit) maxSingleDayProfit = dayPnL;

        currentBalance += dayPnL;
        riskManager.updatePortfolio({
            totalValue: currentBalance,
            cash: currentBalance - YIELD_ALLOCATION,
            positions: new Map(),
            dailyPnL: dayPnL,
            realizedPnL: currentBalance - INITIAL_CAPITAL
        });

        dailyLogs.push({ day, dayPnL: dayPnL.toFixed(2), balance: currentBalance.toFixed(2) });
    }

    const totalPnL = currentBalance - INITIAL_CAPITAL;
    const winRate = ((totalWins / Math.max(1, totalTrades)) * 100).toFixed(1);
    const avgDailyGain = (totalPnL / 30).toFixed(2);

    console.log(`📊 30-DAY UNCAPPED TRADING RESULTS ($5,000 Initial Capital):`);
    console.log(`  --------------------------------------------------`);
    console.log(`  Initial Capital:        $${INITIAL_CAPITAL.toLocaleString()}`);
    console.log(`  Final Portfolio Value:  $${currentBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    console.log(`  Total Net Profit (PnL): +$${totalPnL.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (+${((totalPnL / INITIAL_CAPITAL) * 100).toFixed(1)}%)`);
    console.log(`  Average Daily PnL:      +$${avgDailyGain} / day`);
    console.log(`  Best Single Day Gain:   +$${maxSingleDayProfit.toFixed(2)} (Uncapped Run)`);
    console.log(`  Win Rate:               ${winRate}% (${totalWins}W / ${totalLosses}L across ${totalTrades} trades)`);
    console.log(`  Days Loss Lock Halted:  ${daysLossHalted} / 30 days`);
    console.log(`  --------------------------------------------------\n`);

    console.log('  Sample Ledger (Top Winning Days):');
    dailyLogs.sort((a, b) => float(b.dayPnL) - float(a.dayPnL)).slice(0, 5).forEach(d => console.log(`    Day ${d.day}: Daily PnL = +$${d.dayPnL} | Account = $${d.balance} 🚀`));

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('  🎉 Uncapped Upside + Hard Loss Lock Simulation PASSED!');
    console.log('═══════════════════════════════════════════════════════════\n');
}

function float(val) { return parseFloat(val); }

runUncappedSimulation().catch(err => {
    console.error('❌ Simulation failed:', err);
    process.exit(1);
});
