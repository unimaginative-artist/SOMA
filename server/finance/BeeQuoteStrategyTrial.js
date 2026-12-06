import { barTimestampMs, assessDecisionDataFreshness, maxDecisionAgeForTimeframe, timeframeDurationMs } from './TradingDataFreshness.js';
import { executableStreamQuote } from './TradingExecutionQuote.js';
import { evaluateCompiledStrategyDecision } from './CompiledStrategyBacktester.js';
import { paperPromotionDomain, governedPaperSize } from './PaperPromotionDomain.js';
import { frozenQuoteExit, simulateQuotePaperFill } from './PaperQuoteExecution.js';
import { conservativeReturnInterval } from './TradingResearchValidator.js';
import { hashEvidence, profitFactorEvidence } from './PaperTradeIntegrity.js';
import { paperSignalPostmortem } from './BeeStrategyReview.js';

const MAX_OBSERVATION_GAP_MS = 120_000;
const MAX_CLOSED_TRADES = 120;
const MIN_TRIAL_BUDGET_MS = 21 * 86_400_000;

export function observeBeeQuote(record,{bars,observation,observationError,decisionAt},{entryGate,simulator}={}) {
    const {candidate}=record;
    const domain=paperPromotionDomain(candidate,'primary');
    const quote=executableStreamQuote(candidate.symbol,observation,decisionAt);
    const timestamp=barTimestampMs(quote || {});
    const state=structuredClone(record.quoteTrial || {startedAt:record.updatedAt,balance:10000,trades:[],
        quoteObservations:[], rejectedFills:0, acceptedQuotes:0, sampleIntervalMs:15_000 });
    if (state.blocked) return state;
    if (observation) state.observedQuoteCount=(state.observedQuoteCount ?? state.acceptedQuotes ?? 0)+1;
    const blocked = reason=>({...state, blocked:reason});
    const timeBudget=Math.max(MIN_TRIAL_BUDGET_MS,120*timeframeDurationMs(domain.timeframe));
    if (decisionAt-state.startedAt>timeBudget || state.trades.length>=MAX_CLOSED_TRADES) return blocked('quote_trial_budget_reached');
    if (state.position && decisionAt-state.lastDecisionAt>MAX_OBSERVATION_GAP_MS) return blocked('quote_coverage_gap_with_open_position');
    if (!quote || timestamp>decisionAt || timestamp<=state.startedAt) return {...state, waiting:observationError || 'missing_stale_or_pretrial_quote'};
    if (timestamp<=state.lastQuoteAt || decisionAt<state.lastDecisionAt) return state;
    const timeframe=domain.timeframe;
    if (!Array.isArray(bars) || bars.length<50 || !bars.every(bar=>!bar.isMock && bar.source===domain.dataSource)
        || !assessDecisionDataFreshness(bars,{now:decisionAt,maxAgeMs:maxDecisionAgeForTimeframe(timeframe)}).validForEntry) {
        return {...state, waiting:'native_decision_bars_unavailable'};
    }
    state.waiting=null;
    state.lastDecisionAt=decisionAt;
    state.lastQuoteAt=timestamp;
    state.acceptedQuotes++;
    const dsl=candidate.compiledStrategy.dsl;
    const sample={decisionAt,observation:quote};
    const lastBar=barTimestampMs(bars.at(-1));
    const signal = lastBar !== state.lastDecisionBar
        ? evaluateCompiledStrategyDecision({ bars,candidate,position:state.position }) : null;
    if (signal && signal.action!=='HOLD') state.lastDecisionBar=lastBar;
    if (!state.position && signal?.action==='BUY' && signal.confidence>=0.62) state.signalCount=(state.signalCount || 0)+1;
    const fillAt=(side,qty)=>simulateQuotePaperFill({symbol:candidate.symbol,side,qty,quote,bars,simulator});
    if (state.position) {
        const position=state.position;
        const exit=frozenQuoteExit(position,quote.price,decisionAt,dsl.exit);
        position.peak=exit.peak;
        const reason=exit.reason || (signal?.action==='SELL' && signal.confidence>=0.62 ? 'SIGNAL_EXIT' : null);
        if (!reason) return state;
        const fill=fillAt('sell',position.qty);
        if (!fill.accepted) { state.rejectedFills++; return state; }
        const netPnl=(fill.filledPrice-position.entryPrice)*position.qty-position.entryFee-fill.fee;
        state.balance+=fill.filledPrice*position.qty-fill.fee;
        state.peakBalance=Math.max(state.peakBalance || 10000,state.balance);
        state.drawdown=Math.max(state.drawdown || 0,state.peakBalance-state.balance);
        const id=hashEvidence({evaluationId:record.evaluationId,entry:position.entryFill.fillId,exit:fill.fillId});
        const postmortem=paperSignalPostmortem({id, quoteEntry:position.entryQuote, quoteExit:quote.price,
            entryPrice:position.entryPrice,exitPrice:fill.filledPrice,qty:position.qty,
            fees:position.entryFee+fill.fee,netPnl,reason});
        state.trades.push({id,netPnl, netReturn:netPnl/(position.entryPrice*position.qty),
            entryObservationIndex:position.entryObservationIndex,exitObservationIndex:state.quoteObservations.length,
            entryFill:position.entryFill,exitFill:fill, signal:position.signal,postmortem});
        state.quoteObservations.push(sample);
        state.position=null;
        state.lastExitAt=decisionAt;
        return state;
    }
    const cooldown=candidate.ecosystemLane==='fast' ? 60_000 : 30*60_000;
    if (!(signal?.action==='BUY' && signal.confidence>=0.62) || decisionAt-(state.lastExitAt || 0)<cooldown) return state;
    const {qty}=governedPaperSize(domain,{equity:state.balance,buyingPower:state.balance,price:quote.price,stopLossPct:dsl.exit.stopLossPct});
    if (!qty) return state;
    if (entryGate) {
        const verdict=entryGate({candidate,bars,quote,qty,decisionAt});
        if (!verdict.allowed) return {...state, skippedSignal:verdict};
    }
    const fill=fillAt('buy',qty);
    if (!fill.accepted) { state.rejectedFills++; return state; }
    const cost=fill.filledPrice*fill.filledQty+fill.fee;
    if (cost>state.balance) return state;
    state.balance-=cost;
    state.simulatedEntryCount=(state.simulatedEntryCount || 0)+1;
    state.position={ side:'long',entryPrice:fill.filledPrice,qty:fill.filledQty,entryFee:fill.fee,entryFill:fill,
        entryObservationIndex:state.quoteObservations.length,entryQuote:quote.price,openedAt:decisionAt,peak:0,
        signal:{bar:signal.metadata?.signalBar,executionBar:lastBar,barsHash:hashEvidence(bars),reason:signal.reason,confidence:signal.confidence} };
    state.quoteObservations.push(sample);
    return state;
}

export function summarizeBeeQuoteTrial(state) {
    return { closes:state.trades.length, netPnl:state.trades.reduce((n,t)=>n+t.netPnl,0),
        ...profitFactorEvidence(state.trades.map(trade=>trade.netPnl)),
        returnInterval:conservativeReturnInterval(state.trades.map(trade=>trade.netReturn)),
        meanNetReturn:state.trades.length ? state.trades.reduce((n,trade)=>n+trade.netReturn,0)/state.trades.length : null,
        sampleIntervalMs:state.sampleIntervalMs, startedAt:state.startedAt, through:state.lastDecisionAt ?? null,
        signalCount:state.signalCount ?? null,simulatedEntryCount:state.simulatedEntryCount ?? null,
        grossPnl:state.trades.reduce((n,trade)=>n+(trade.exitFill.referencePrice-trade.entryFill.referencePrice)*trade.entryFill.filledQty,0),
        fees:state.trades.reduce((n,trade)=>n+trade.postmortem.fees,0),funding:0,
        slippage:state.trades.reduce((n,trade)=>n+trade.entryFill.impactPerUnit*trade.entryFill.filledQty
            +trade.exitFill.impactPerUnit*trade.exitFill.filledQty+trade.entryFill.spreadPerUnit*trade.entryFill.filledQty
            +trade.exitFill.spreadPerUnit*trade.exitFill.filledQty,0),
        winRate:state.trades.length?state.trades.filter(trade=>trade.netPnl>0).length/state.trades.length:null,
        drawdown:state.drawdown ?? null, observedQuoteCount:state.observedQuoteCount ?? null, acceptedQuotes:state.acceptedQuotes,rejectedFills:state.rejectedFills,openPosition:Boolean(state.position),
        blocked:state.blocked ?? null,waiting:state.waiting ?? null,
        recentPostmortems:state.trades.slice(-8).map(trade=>trade.postmortem),
        failurePostmortems:state.trades.filter(trade=>trade.netPnl<=0).slice(-8).map(trade=>trade.postmortem) };
}
