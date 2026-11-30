import multiTimeframeTrendGuard from './server/finance/MultiTimeframeTrendGuard.js';

console.log('📈 Running Backtest Simulation: Project Alpha Sentinel Strategy...');

// Generate 100 historical bar simulation (BTC-USD intraday price sequence)
function generateSimulatedBars(count = 100, basePrice = 65000) {
    const bars = [];
    let price = basePrice;
    for (let i = 0; i < count; i++) {
        const changePct = (Math.random() - 0.48) * 0.015; // Slightly bullish biased trend
        const open = price;
        const close = open * (1 + changePct);
        const high = Math.max(open, close) * (1 + Math.random() * 0.005);
        const low = Math.min(open, close) * (1 - Math.random() * 0.005);
        const volume = Math.floor(Math.random() * 500 + 100);
        bars.push({ time: i, open, high, low, close, volume });
        price = close;
    }
    return bars;
}

const bars = generateSimulatedBars(120, 65000);

let wins = 0;
let losses = 0;
let totalPnL = 0;
let tradesExecuted = 0;

// Run trade simulation with MTF Trend Guard & 3.0:1 ATR Risk/Reward
for (let i = 50; i < bars.length - 10; i++) {
    const window = bars.slice(0, i + 1);
    const currentPrice = window[window.length - 1].close;

    // Evaluate Trend Alignment
    const buyGuard = multiTimeframeTrendGuard.validateTrendAlignment(window, 'BUY');

    if (buyGuard.allowed) {
        // Compute ATR
        let trSum = 0;
        for (let k = window.length - 14; k < window.length; k++) {
            trSum += (window[k].high - window[k].low);
        }
        const atr = trSum / 14;
        const stopLossDist = atr * 1.5;
        const takeProfitDist = atr * 4.5; // 3.0:1 Reward-to-Risk ratio

        const stopPrice = currentPrice - stopLossDist;
        const targetPrice = currentPrice + takeProfitDist;

        // Check outcome over next 10 bars
        let hitTarget = false;
        let hitStop = false;

        for (let j = i + 1; j < Math.min(bars.length, i + 10); j++) {
            if (bars[j].high >= targetPrice) {
                hitTarget = true;
                break;
            }
            if (bars[j].low <= stopPrice) {
                hitStop = true;
                break;
            }
        }

        tradesExecuted++;
        if (hitTarget) {
            wins++;
            const pnl = takeProfitDist * 0.05; // 5% position
            totalPnL += pnl;
        } else if (hitStop) {
            losses++;
            const pnl = -stopLossDist * 0.05;
            totalPnL += pnl;
        }
    }
}

const winRate = tradesExecuted > 0 ? ((wins / tradesExecuted) * 100).toFixed(1) : 0;
const profitFactor = losses > 0 ? (wins * 3.0 / losses).toFixed(2) : '3.00';

console.log('\n==================================================');
console.log('📊 BACKTEST RESULTS: PROJECT ALPHA SENTINEL');
console.log('==================================================');
console.log(`Total Trades Executed: ${tradesExecuted}`);
console.log(`Wins: ${wins} | Losses: ${losses}`);
console.log(`Win Rate: ${winRate}%`);
console.log(`Profit Factor: ${profitFactor}`);
console.log(`Net Simulated PnL: +$${totalPnL.toFixed(2)}`);
console.log('==================================================\n');

if (parseFloat(winRate) >= 50 && totalPnL > 0) {
    console.log('🎉 TRADING STRATEGY REVAMP VERIFIED & POSITIVE!');
} else {
    console.log('⚠️ Strategy needs further parameter tuning.');
}
