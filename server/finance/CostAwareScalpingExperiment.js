import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backtestBars } from './CompiledStrategyBacktester.js';
import { ecosystemCandidate } from './TradingEcosystemCatalog.js';
import { missionCandidate } from './TradingMissionPolicy.js';
import { paperPromotionDomain } from './PaperPromotionDomain.js';
import paperExecutionSimulator from './PaperExecutionSimulator.js';
import { quoteCostBars } from './PaperQuoteExecution.js';
import { observeBeeQuote, summarizeBeeQuoteTrial } from './BeeQuoteStrategyTrial.js';
import { barTimestampMs } from './TradingDataFreshness.js';
import { executableStreamQuote } from './TradingExecutionQuote.js';
import { hashEvidence } from './PaperTradeIntegrity.js';

export const EXPERIMENT_ID='btc-1min-cost-aware-scalping-v1';
const MINUTE=60_000;
const INTERVAL=15_000;
const DURATION=48*60*MINUTE;
const REQUIRED_CLOSES=30;
const MIN_COVERAGE=0.95;
const SCOPE='alpaca_crypto_us';
const revision=hashEvidence(['CostAwareScalpingExperiment.js','CompiledStrategyBacktester.js','BeeQuoteStrategyTrial.js',
    'PaperQuoteExecution.js','PaperExecutionSimulator.js','PaperPromotionDomain.js','ScalpingSignal.js','TradingExecutionQuote.js']
    .map(file=>fs.readFileSync(new URL(file,import.meta.url),'utf8')));
const sum=values=>values.reduce((n,v)=>n+v,0);
const mean=values=>values.length ? sum(values)/values.length : null;
const median=values=>{
    const ordered=[...values].sort((a,b)=>a-b);
    if(!ordered.length) return null;
    const middle=Math.floor(ordered.length/2);
    return ordered.length%2 ? ordered[middle] : (ordered[middle-1]+ordered[middle])/2;
};
const quantile=(values,p)=>{
    const ordered=[...values].sort((a,b)=>a-b);
    return ordered.length ? ordered[Math.floor((ordered.length-1)*p)] : null;
};

export function freezeScalpingExperiment({bars,firstBar,lastBar,reportId,lockedAt=Date.now(),marginFloorBps=5}){
    if(!Number.isFinite(marginFloorBps)||marginFloorBps<0||marginFloorBps>100) throw Error('Safety margin floor must be 0–100 bps.');
    if(!Array.isArray(bars)||bars.length<200||bars.some((bar,index)=>bar.source!==SCOPE || bar.isMock
        || index>0 && barTimestampMs(bar)<=barTimestampMs(bars[index-1]))
        || barTimestampMs(bars[0])!==firstBar || barTimestampMs(bars.at(-1))!==lastBar
        || lastBar+MINUTE>lockedAt || !reportId) throw Error('Research bars must match the recorded prior research window.');
    const baseline=missionCandidate(ecosystemCandidate('fast','BTC-USD'));
    const result=backtestBars({bars,candidate:baseline,includeTrades:true});
    const researchTrades=result.tradeLedger.filter(trade=>trade.exitReason!=='end_of_data');
    const costRates=researchTrades.map(trade=>(trade.entryFee+trade.exitFee)/(trade.entryPrice*trade.qty));
    if(costRates.length<5||costRates.some(value=>!(value>0))) throw Error('Research window lacks five complete cost observations.');
    const typical=median(costRates);
    const upper=quantile(costRates,0.75);
    const safetyMargin=Math.ceil(Math.max(marginFloorBps/10000,upper-typical)*1000000)/1000000;
    const variant=structuredClone(baseline);
    const policy={expectedMove:'half_median_range_last_20_completed_candles_capped_at_frozen_target',
        safetyMargin,marginFloorBps,comparison:'strict_greater_than',scope:'offline_research_only'};
    variant.compiledStrategy.dsl.entry.costAware=policy;
    variant.id=EXPERIMENT_ID+'-'+hashEvidence(variant.compiledStrategy.dsl).slice(0,12);
    variant.key=variant.symbol+'|'+variant.strategyId+'|'+variant.id;
    variant.compiledStrategy.id=variant.id;
    variant.researchOnly=true;
    // Round forward, with enough lead time to persist the receipt before the holdout begins.
    const start=Math.ceil((lockedAt+MINUTE)/MINUTE)*MINUTE;
    const plan={id:EXPERIMENT_ID,lockedAt,revision,baseline,variant,policy,
        research:{reportId,firstBar,lastBar,barsHash:hashEvidence(bars),closedTrades:researchTrades.length,
            medianRoundTripCost:typical,p75RoundTripCost:upper,
            selectionRule:'ceil to 0.01 bps of max(configured floor, P75 research round-trip cost minus median cost)'},
        holdout:{start,end:start+DURATION,intervalMs:INTERVAL,minimumCloses:REQUIRED_CLOSES,
            minimumQuoteCoverage:MIN_COVERAGE,maximumQuoteAgeMs:60_000},
        domain:paperPromotionDomain(variant,'primary'),paperOnly:true,ordersAllowed:false,liveApproved:false};
    return {...plan,lockHash:hashEvidence(plan)};
}

export function costAwareEntry({candidate,bars,quote,qty,decisionAt}){
    const policy=candidate.compiledStrategy.dsl.entry.costAware;
    const closed=bars.slice(-20);
    const range=quantile(closed.map(bar=>(bar.high-bar.low)/bar.close),0.5);
    const expectedMove=closed.length===20 && Number.isFinite(range)
        ? Math.min(range*0.5,candidate.compiledStrategy.dsl.exit.takeProfitPct) : null;
    const estimate=paperExecutionSimulator.estimateCostPct({symbol:candidate.symbol,referencePrice:quote.price,qty,
        bars:quoteCostBars(bars,quote)});
    const estimatedFees=2*estimate.feePct,estimatedSlippage=2*(estimate.halfSpreadPct+estimate.impactPct);
    const modeledCost=estimatedFees+estimatedSlippage;
    const requiredMinimumMove=modeledCost+policy.safetyMargin;
    const complete=expectedMove!=null && Number.isFinite(requiredMinimumMove) && estimatedFees>0 && estimatedSlippage>=0;
    const allowed=complete && expectedMove>requiredMinimumMove;
    return {allowed,symbol:candidate.symbol,timestamp:decisionAt,strategyVersion:candidate.id,expectedMove,
        estimatedFees,estimatedSlippage,safetyMargin:policy.safetyMargin,requiredMinimumMove,
        reason:allowed?null:complete?'expected_move_does_not_clear_costs':'incomplete_cost_or_move_estimate',
        costCoverageRatio:complete ? expectedMove/modeledCost : null};
}

function replay(plan,candidate,bars,tape,gated){
    let state=null,index=0;
    const skipped=[], estimates=[];
    const entryGate=details=>{
        const verdict=costAwareEntry(details);
        estimates.push(verdict);
        if(!verdict.allowed) skipped.push(verdict);
        return verdict;
    };
    for(const {decisionAt,observation} of tape){
        if(state?.blocked) break;
        while(index<bars.length && barTimestampMs(bars[index])+MINUTE+1500<=decisionAt) index++;
        const closed=bars.slice(Math.max(0,index-250),index);
        const simulator={simulateFill:params=>paperExecutionSimulator.simulateFill({...params,simulatedAt:decisionAt})};
        state=observeBeeQuote({candidate,updatedAt:plan.holdout.start,evaluationId:plan.id,quoteTrial:state},
            {bars:closed,observation,decisionAt},{entryGate:gated?entryGate:undefined,simulator});
    }
    state ||= {trades:[],quoteObservations:[],acceptedQuotes:0};
    const metrics=summarizeBeeQuoteTrial(state);
    const held=state.trades.map(trade=>({
        entryAt:state.quoteObservations[trade.entryObservationIndex].decisionAt,
        exitAt:state.quoteObservations[trade.exitObservationIndex].decisionAt,netPnl:trade.netPnl,
        fees:trade.postmortem.fees,notional:trade.entryFill.referencePrice*trade.entryFill.filledQty,
        gross:(trade.exitFill.referencePrice-trade.entryFill.referencePrice)*trade.entryFill.filledQty,
        slippage:trade.entryFill.filledQty*(trade.entryFill.filledPrice-trade.entryFill.referencePrice)
            +trade.exitFill.filledQty*(trade.exitFill.referencePrice-trade.exitFill.filledPrice)
    }));
    const completeEstimates=estimates.filter(row=>row.costCoverageRatio!=null);
    return {metrics:{...metrics,signalCount:metrics.signalCount??0,skippedSignalCount:skipped.length,
        averageGrossMove:mean(held.map(trade=>trade.gross/trade.notional)),
        averageTotalCost:mean(held.map(trade=>(trade.fees+trade.slippage)/trade.notional)),
        medianNetTrade:median(held.map(trade=>trade.netPnl)),
        exposureMs:sum(held.map(trade=>trade.exitAt-trade.entryAt))
            +(state.position?plan.holdout.end-state.position.openedAt:0),
        costCoverageRatio:completeEstimates.length ? sum(completeEstimates.map(row=>row.expectedMove))
            /sum(completeEstimates.map(row=>row.estimatedFees+row.estimatedSlippage)):null},
        skipped,held,completeEstimates:completeEstimates.length,estimateCount:estimates.length};
}

export function evaluateScalpingHoldout(plan,{bars,tape},now=Date.now()){
    const {lockHash,...frozen}=plan;
    if(hashEvidence(frozen)!==lockHash || plan.revision!==revision) throw Error('Frozen plan or execution code changed.');
    if(now<plan.holdout.end) throw Error('The unopened forward holdout has not ended.');
    const {start,end,intervalMs}=plan.holdout;
    const domain=paperPromotionDomain(plan.variant,'primary');
    const slots=(end-start)/intervalMs;
    const validBooks=tape.filter(({decisionAt,observation})=>observation
        && observation.symbol===plan.variant.symbol && observation.source===SCOPE
        && barTimestampMs(observation)>start && barTimestampMs(observation)<=decisionAt
        && executableStreamQuote(plan.variant.symbol,observation,decisionAt)).length;
    const gridMatches=tape.length===slots && tape.every(({decisionAt},index)=>decisionAt===start+(index+1)*intervalMs);
    const causalBars=bars.length>=250 && bars.every((bar,index)=>bar.source===SCOPE && !bar.isMock
        && barTimestampMs(bar)<end && (index===0 || barTimestampMs(bar)>barTimestampMs(bars[index-1])));
    const candleSlots=(end-start)/MINUTE;
    const inWindowCandles=bars.filter(bar=>barTimestampMs(bar)>=start && barTimestampMs(bar)<end).length;
    const reasons=[];
    if(!gridMatches || !causalBars || hashEvidence(domain)!==hashEvidence(plan.domain)) reasons.push('execution_domain_or_window_mismatch');
    if(inWindowCandles/candleSlots<0.95) reasons.push('inadequate_candle_coverage');
    if(validBooks/slots<plan.holdout.minimumQuoteCoverage) reasons.push('inadequate_quote_freshness');
    const data={datasetHash:hashEvidence({bars,tape}),slots,validBooks,candleSlots,inWindowCandles,quoteCoverage:validBooks/slots};
    const scored=reasons.length ? null : replay(plan,plan.variant,bars,tape,true);
    const baseline=scored ? replay(plan,plan.baseline,bars,tape,false) : null;
    if(scored){
        if(scored.metrics.blocked) reasons.push(scored.metrics.blocked);
        if(scored.metrics.closes<REQUIRED_CLOSES) reasons.push('insufficient_completed_closes');
        if(scored.completeEstimates!==scored.estimateCount || !plan.domain?.feeSchedule?.takerBps
            || plan.domain?.fundingModel?.type!=='none_spot' || !Number.isFinite(scored.metrics.slippage)) reasons.push('incomplete_cost_model');
        if(scored.metrics.netPnl<=0) reasons.push('non_positive_after_cost_pnl');
        if(scored.metrics.grossPnl>0 && scored.metrics.netPnl<=0) reasons.push('only_positive_before_costs');
        if(!(scored.metrics.profitFactor>=1.2) || !(scored.metrics.returnInterval.lower95>0)) reasons.push('existing_evidence_gate_not_met');
    }
    const skippedAt=new Set(scored?.skipped.map(row=>row.timestamp));
    const counterfactual=baseline?.held.filter(trade=>skippedAt.has(trade.entryAt)) || [];
    const body={id:plan.id,lockHash,status:reasons.length?'rejected':'research_passed',reasons,data,
        classification:reasons.includes('non_positive_after_cost_pnl') && scored.metrics.closes>0
            ? 'The strategy does not produce enough movement per trade to overcome execution costs.'
            : reasons.length?'Evidence is inadequate for a conclusion about after-cost edge.':null,
        variant:scored?.metrics ?? null,baseline:baseline?.metrics ?? null,rejectedSignals:scored?.skipped ?? [],
        missedOpportunities:{matchingBaselineCloses:counterfactual.length,
            positiveAfterCosts:counterfactual.filter(trade=>trade.netPnl>0).length,
            matchingBaselineNetPnl:sum(counterfactual.map(trade=>trade.netPnl))},
        evaluatedAt:now,requiresNewEconomicHypothesis:reasons.length>0,liveApproved:false,ordersSent:0};
    return {...body,receiptHash:hashEvidence(body)};
}

export class CostAwareExperimentStore {
    constructor(file=path.join('data','trading','cost-aware-scalping-experiment.sqlite')){this.file=file;}
    _run(fn){
        fs.mkdirSync(path.dirname(this.file),{recursive:true});
        const db=new DatabaseSync(this.file);
        try{
            db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS experiment(id TEXT PRIMARY KEY,stage TEXT NOT NULL,plan TEXT NOT NULL,receipt TEXT); CREATE TABLE IF NOT EXISTS sealed_inputs(id TEXT PRIMARY KEY, payload TEXT NOT NULL, digest TEXT NOT NULL);");
            return fn(db);
        }finally{db.close();}
    }
    status(){
        if(!fs.existsSync(this.file)) return null;
        return this._run(db=>{
            const row=db.prepare('SELECT * FROM experiment WHERE id=?').get(EXPERIMENT_ID);
            return row?{stage:row.stage,plan:JSON.parse(row.plan),receipt:row.receipt?JSON.parse(row.receipt):null}:null;
        });
    }
    lock(plan){
        if(Date.now()>=plan.holdout.start) throw Error('Holdout started before the plan could be saved.');
        this._run(db=>db.prepare("INSERT INTO experiment VALUES(?,'locked',?,NULL)").run(plan.id,JSON.stringify(plan)));
        return this.status();
    }
    evaluate(dataset,now=Date.now()){
        const saved=this.status();
        if(saved?.stage!=='locked') throw Error('Experiment is unlocked or already consumed. A new economic hypothesis is required.');
        if(now<saved.plan.holdout.end) throw Error('The locked forward holdout has not ended.');
        this._run(db=>{
            db.exec('BEGIN IMMEDIATE');
            try {
                const claim=db.prepare("UPDATE experiment SET stage='scoring' WHERE id=? AND stage='locked'").run(EXPERIMENT_ID);
                if(!claim.changes) throw Error('An evaluation already owns this holdout.');
                db.prepare('INSERT INTO sealed_inputs VALUES(?,?,?)').run(EXPERIMENT_ID,JSON.stringify(dataset),hashEvidence(dataset));
                db.exec('COMMIT');
            } catch(error) {
                db.exec('ROLLBACK');
                throw error;
            }
        });
        let receipt;
        try{receipt=evaluateScalpingHoldout(saved.plan,dataset,now);}
        catch(error){
            const blocked={id:EXPERIMENT_ID,lockHash:saved.plan.lockHash,status:'blocked',reason:error.message,evaluatedAt:now,ordersSent:0,liveApproved:false};
            receipt={...blocked,receiptHash:hashEvidence(blocked)};
        }
        this._run(db=>db.prepare("UPDATE experiment SET stage='evaluated',receipt=? WHERE id=? AND stage='scoring'")
            .run(JSON.stringify(receipt),EXPERIMENT_ID));
        return this.status().receipt;
    }
}
