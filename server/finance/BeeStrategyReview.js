import { backtestBars } from './CompiledStrategyBacktester.js';
import paperExecutionSimulator from './PaperExecutionSimulator.js';
import { hashEvidence } from './PaperTradeIntegrity.js';

export const BEE_REVIEW_VERSION = 'bee-robustness-v1';
const SCENARIOS = [
    { name:'baseline' },
    { name:'spread_plus_25bps', extraSpreadBps:25 },
    { name:'spread_plus_50bps', extraSpreadBps:50 },
    { name:'slippage_impact_tripled', impactMultiplier:3 },
    { name:'risk_parameters_tighter', riskMultiplier:0.85 },
    { name:'risk_parameters_wider', riskMultiplier:1.15 }
];

export function reviewBeeStrategy(candidate,bars,{holdoutStart}={}) {
    const start=bars.findIndex(bar=>bar.timestamp===holdoutStart);
    if (start<1) return { version:BEE_REVIEW_VERSION, verdict:'REVISE', reasons:['holdout_boundary_missing'],scenarios:[] };
    const scenarios=SCENARIOS.map(({name,extraSpreadBps,riskMultiplier,impactMultiplier})=>{
        const recipe=structuredClone(candidate);
        const exit=recipe.compiledStrategy.dsl.exit;
        if (riskMultiplier) for (const field of ['stopLossPct','takeProfitPct','trailingStopPct']) exit[field]*=riskMultiplier;
        // Spread is a stress proxy for execution friction. These are candle
        // scenarios and never provide executable quote evidence.
        const input=extraSpreadBps ? bars.map(bar=>({...bar,spreadBps:Math.max(6,Number(bar.spreadBps)||0)+extraSpreadBps})) : bars;
        const simulator=impactMultiplier ? {
            estimateCostPct(options) {
                const cost=paperExecutionSimulator.estimateCostPct(options);
                return {...cost,perSidePct:cost.perSidePct+cost.impactPct*(impactMultiplier-1)};
            }
        } : paperExecutionSimulator;
        const result=backtestBars({ bars:input,candidate:recipe,tradeStartIndex:start,includeTrades:true,simulator });
        const closes=result.tradeLedger.filter(trade=>trade.exitReason!=='end_of_data');
        return { name, closes:closes.length, netPnl:closes.reduce((sum,trade)=>sum+trade.pnl,0),
            boundaryLiquidations:result.tradeLedger.length-closes.length, frictionPassed:result.frictionCheck.passed,
            maxDrawdownPct:result.maxDrawdownPct };
    });
    const [baseline,moderate,severe,slippage,tighter,wider]=scenarios;
    const reasons=[];
    if (baseline.closes<5) reasons.push('insufficient_holdout_closes');
    if (baseline.netPnl<=0 || !baseline.frictionPassed) reasons.push('baseline_loses_or_cost_buffer_failed');
    if (moderate.netPnl<=0 || !moderate.frictionPassed) reasons.push('moderate_execution_cost_fragility');
    if (slippage.netPnl<=0 || !slippage.frictionPassed) reasons.push('slippage_fragility');
    if (severe.netPnl<=0) reasons.push('severe_execution_cost_fragility');
    if ([tighter,wider].some(result=>result.closes<5 || result.netPnl<=0)) reasons.push('parameter_instability');
    const reject=baseline.netPnl<=0 && baseline.closes>=5;
    const verdict=reject ? 'REJECT' : reasons.some(reason=>reason!=='severe_execution_cost_fragility') ? 'REVISE' : 'PASS';
    const review={version:BEE_REVIEW_VERSION,verdict,reasons,scenarios,holdoutStart,
        barsHash:hashEvidence(bars),recipeHash:hashEvidence(candidate.compiledStrategy.dsl),
        scope:'candle_research_only'};
    return {...review,id:hashEvidence(review)};
}

export function paperSignalPostmortem({ id, quoteEntry, quoteExit, entryPrice, exitPrice, qty, fees, netPnl, reason }) {
    const gross=(exitPrice-entryPrice)*qty;
    const diagnosis=netPnl>0 ? 'positive_after_cost'
        : gross>0 && fees>0 ? 'positive_move_consumed_by_costs'
            : quoteEntry!=null && quoteExit!=null && quoteExit>quoteEntry ? 'positive_quote_move_consumed_by_execution'
                : 'directional_long_hypothesis_not_supported';
    return { id, expectedDirection:'long', grossPnl:gross, fees, netPnl, reason, diagnosis,
        nextHypothesis:diagnosis.includes('consumed') ? 'Test a larger entry edge or a maximum-spread filter in a fresh holdout.'
            : diagnosis==='directional_long_hypothesis_not_supported'
                ? 'Compare losing signals with a frozen regime filter on a fresh holdout.'
                : 'Check whether the observed outcome persists across later windows.' };
}
