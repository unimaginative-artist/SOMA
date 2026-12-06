import paperExecutionSimulator from './PaperExecutionSimulator.js';

export function quoteCostBars(bars, quote) {
    return Number.isFinite(quote?.spreadBps) ? bars.map(bar=>({...bar,spreadBps:quote.spreadBps})) : bars;
}

export function simulateQuotePaperFill({ symbol,side,qty,quote,bars,simulator=paperExecutionSimulator }) {
    return simulator.simulateFill({ symbol,side,qty,referencePrice:quote.price,
        bars:quoteCostBars(bars,quote),allowPartialFill:side==='buy' });
}

export function frozenQuoteExit({ entryPrice,openedAt,peak=0 }, price, now, rules) {
    const pnlPct=(price-entryPrice)/entryPrice;
    const nextPeak=Math.max(peak,pnlPct,0);
    const trail=rules.trailingStopPct;
    const armed=nextPeak>=Math.max(trail*0.5,0.005);
    const reason=pnlPct>=rules.takeProfitPct ? 'TAKE_PROFIT'
        : pnlPct<=-rules.stopLossPct ? 'STOP_LOSS'
            : armed && (nextPeak-pnlPct)/(1+nextPeak)>=trail ? 'TRAILING_STOP'
                : now-openedAt>=rules.maxPositionAgeMs ? 'TIME_EXIT' : null;
    return { peak:nextPeak,reason };
}
