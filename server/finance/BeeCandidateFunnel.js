import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashEvidence, profitFactorEvidence } from './PaperTradeIntegrity.js';
import { barTimestampMs, timeframeDurationMs, normalizeDecisionBars, completedDecisionBars,
    maxDecisionAgeForTimeframe } from './TradingDataFreshness.js';
import { MISSION_SUPPORTED_SYMBOLS } from './TradingEcosystemCatalog.js';
import { executableStreamQuote, EXECUTABLE_QUOTE_MAX_AGE_MS } from './TradingExecutionQuote.js';

const FILE = path.join(process.cwd(),'data','trading','bee-candidate-funnel.sqlite');
const MIN_CANDLES = 200;
const MIN_PROSPECTIVE_CLOSES = 30;
const count = value => Number.isFinite(value) ? value : null;
const iso = value => Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
const sum = values => values.reduce((total,value)=>total+value,0);
const age = (at,value) => value > 0 ? Math.max(0,at-value) : null;
const isTimeout = error => /timeout|timed out|aborted|ETIMEDOUT/i.test(error?.message || error || '');

export function auditMarketWindow({symbol,timeframe,raw=[],quote=null,candleError=null,quoteError=null,at}) {
    const normalized=normalizeDecisionBars(raw).filter(bar=>!bar.isMock && bar.source==='alpaca_crypto_us');
    const bars=completedDecisionBars(normalized,{timeframe,now:at});
    const step=timeframeDurationMs(timeframe);
    const missingIntervals=[];
    for(let i=1;i<bars.length;i++){
        const start=bars[i-1].timestamp+step;
        if(start<bars[i].timestamp) missingIntervals.push({from:iso(start),until:iso(bars[i].timestamp),count:Math.floor((bars[i].timestamp-start)/step)});
    }
    const lastBar=bars.at(-1)?.timestamp;
    const quoteAt=barTimestampMs({timestamp:quote?.timestamp ?? quote?.Timestamp ?? quote?.t});
    const executable=executableStreamQuote(symbol,quote,at);
    const candleAgeMs=age(at,lastBar),quoteAgeMs=age(at,quoteAt);
    const candleStale=candleAgeMs!=null && candleAgeMs>maxDecisionAgeForTimeframe(timeframe);
    const quoteStale=quoteAgeMs!=null && quoteAgeMs>EXECUTABLE_QUOTE_MAX_AGE_MS;
    return { bars, metrics:{ candleCount:Array.isArray(raw)?raw.length:0,validCandleCount:bars.length,
        firstCandleAt:iso(bars[0]?.timestamp),lastCandleAt:iso(lastBar), firstQuoteAt:iso(quoteAt),lastQuoteAt:iso(quoteAt),
        lastValidQuoteAt:executable?iso(quoteAt):null,candleAgeMs,quoteAgeMs,missingIntervals,
        missingIntervalCount:sum(missingIntervals.map(gap=>gap.count)),quoteCount:quote?1:0,validBidAskCount:executable?1:0,
        staleDataCount:Number(candleStale)+Number(quoteStale),candleStale,quoteStale,
        candleError:candleError?.message || candleError,quoteError:quoteError?.message || quoteError,
        candleReady:!candleError && !candleStale && bars.length>=MIN_CANDLES, quoteReady:Boolean(executable) } };
}

export function holdoutObservations(result,candidate) {
    const closes=(result.tradeLedger || []).filter(trade=>trade.exitReason!=='end_of_data');
    const pnls=closes.map(trade=>trade.pnl);
    const gross=closes.map(trade=>(trade.exitPrice-trade.entryPrice)*trade.qty*(trade.side==='short'?-1:1));
    const fees=closes.map(trade=>trade.modeledVenueFees);
    const knowsFees=fees.every(Number.isFinite);
    let realized=0,peak=0,drawdown=0;
    for(const pnl of pnls){realized+=pnl;peak=Math.max(peak,realized);drawdown=Math.max(drawdown,peak-realized);}
    return { ...result.observations, holdoutCloseCount:closes.length, completedCloseCount:closes.length,
        grossPnl:sum(gross),fees:knowsFees?sum(fees):null,
        funding:candidate.promotionDomain?.fundingModel?.type==='none_spot'?0:null,
        slippage:knowsFees?sum(gross)-sum(pnls)-sum(fees):null, netPnl:sum(pnls),
        winRate:closes.length?pnls.filter(pnl=>pnl>0).length/closes.length:null,
        ...profitFactorEvidence(pnls,{minTrades:5}), drawdown,
        syntheticBoundaryCloses:(result.tradeLedger || []).length-closes.length };
}

const OUTCOMES = {
    NO_STRATEGIES_DISCOVERED:['discovered','Inspect the strategy registry and source filters.'],
    NO_CANDIDATE_ENQUEUED:['discovered','Check admission and whether an eligible recipe was saved to the trial ledger.'],
    CANDIDATE_QUEUED:['queued','Wait for the next Bee trial observation.'],
    CANDLES_MISSING:['awaiting_candles','Wait for 200 completed native candles and check market-data coverage.'],
    CANDLE_FEED_TIMEOUT:['candle_data_failed','Check the Alpaca candle request and retry the read-only probe.'],
    CANDLE_FEED_ERROR:['candle_data_failed','Inspect the candle provider error before scoring the strategy.'],
    CANDLE_DATA_STALE:['stale','Refresh native candles and check whether the interval is current.'],
    CANDLE_DATA_GAP:['candle_data_failed','Check or backfill the missing native candle intervals.'],
    QUOTE_FEED_TIMEOUT:['quote_data_failed','Check the Alpaca quote request and retry the read-only probe.'],
    QUOTE_FEED_ERROR:['quote_data_failed','Inspect the bid/ask provider response.'],
    QUOTES_MISSING:['awaiting_quotes','Wait for a verified native bid and ask.'],
    QUOTES_STALE:['stale','Refresh native bid/ask and verify the exchange timestamp.'],
    INVALID_SYMBOL:['invalid_market','Correct the symbol or venue/instrument mapping before evaluation.'],
    NO_SIGNALS:['no_signals','Inspect the frozen entry rules and test the next independent window.'],
    NO_COMPLETED_CLOSES:['no_completed_closes','Wait for a valid simulated close and review any resting position.'],
    INSUFFICIENT_PROSPECTIVE_CLOSES:['insufficient_evidence','Collect more forward simulated closes under the frozen recipe.'],
    PROSPECTIVE_CONFIDENCE_NOT_READY:['insufficient_evidence','Check the prospective confidence interval and collect more independent closes.'],
    HOLDOUT_NOT_READY:['insufficient_evidence','Collect a sufficiently populated independent holdout.'],
    NEGATIVE_NET_PNL:['failed_after_costs','Review the recorded costs and revise the research hypothesis.'],
    NON_POSITIVE_PROFIT_FACTOR:['failed_after_costs','Review realized gains, losses, and the after-cost return interval.'],
    EXECUTION_MODEL_MISMATCH:['execution_model_mismatch','Collect quote-compatible evidence for the same recipe and market.'],
    PERSISTENCE_FAILURE:['error','Inspect the durable trial receipt and storage error before retrying.'],
    SCHEDULER_FAILURE:['error','Inspect the scheduler error and resume from the last recorded attempt.'],
    UNKNOWN_ERROR:['error','Inspect the recorded error and stage.'],
    GOVERNANCE_BLOCKED:['blocked','Review the recorded runtime authority or trial restriction.'],
    ACCOUNT_NOT_FLAT:['qualified','Wait for protected positions to exit before activating the qualified backup.'],
    QUALIFIED:['qualified','Wait for the paper executor to acknowledge the durable qualification.'],
    PROMOTED:['promoted','Monitor paper outcomes and keep protective exits active.'],
    REJECTED_REVIEW:['rejected','Read the review evidence before proposing a new recipe.'],
    TRIAL_BLOCKED:['blocked','Inspect the recorded trial stop before starting an independent evaluation.']
};
export const BEE_FUNNEL_CODES=Object.freeze(Object.keys(OUTCOMES));
export const BEE_FUNNEL_STATUSES=Object.freeze([...new Set(BEE_FUNNEL_CODES.map(code=>OUTCOMES[code][0]))]);

function selectOutcome({candidate,market,holdout,historical,trial,fault,invalid,accountNotFlat,governanceBlocked,attemptedEnqueue}) {
    if(fault) return fault.code || 'UNKNOWN_ERROR';
    if(invalid) return 'INVALID_SYMBOL';
    if(!candidate) return 'NO_STRATEGIES_DISCOVERED';
    if(trial?.stage==='demoted' || trial?.stage==='quote_trial_blocked') return 'TRIAL_BLOCKED';
    if(['primary_paper_running','paper_incumbent'].includes(trial?.stage)) return 'PROMOTED';
    if(market?.candleError) return isTimeout(market.candleError)?'CANDLE_FEED_TIMEOUT':'CANDLE_FEED_ERROR';
    if(market?.candleStale) return 'CANDLE_DATA_STALE';
    if(market?.missingIntervalCount && !market.candleReady) return 'CANDLE_DATA_GAP';
    if(market && !market.candleReady) return 'CANDLES_MISSING';
    const quoteLane=['quote_trial','primary_paper_ready'].includes(trial?.stage) || (trial?.stage==='candle_trial_complete' && trial.review?.verdict==='PASS');
    if(quoteLane && market?.quoteError) return isTimeout(market.quoteError)?'QUOTE_FEED_TIMEOUT':'QUOTE_FEED_ERROR';
    if(quoteLane && market?.quoteStale) return 'QUOTES_STALE';
    if(quoteLane && market && !market.quoteReady) return 'QUOTES_MISSING';
    if(trial?.stage==='primary_paper_ready' && trial.ready) return accountNotFlat?'ACCOUNT_NOT_FLAT':governanceBlocked?'GOVERNANCE_BLOCKED':'QUALIFIED';
    if(trial?.review?.verdict==='REJECT') return 'REJECTED_REVIEW';
    if(quoteLane) {
        const quote=trial.quoteTrial;
        if(!quote || !quote.acceptedQuotes) return 'CANDIDATE_QUEUED';
        if(quote.signalCount===0) return 'NO_SIGNALS';
        if(quote.closes===0) return 'NO_COMPLETED_CLOSES';
        if(quote.closes<MIN_PROSPECTIVE_CLOSES) return 'INSUFFICIENT_PROSPECTIVE_CLOSES';
        if(quote.netPnl<0) return 'NEGATIVE_NET_PNL';
        if(quote.profitFactorStatus==='comparable' && quote.profitFactor<1.2) return 'NON_POSITIVE_PROFIT_FACTOR';
        return 'PROSPECTIVE_CONFIDENCE_NOT_READY';
    }
    if(trial?.stage==='candle_trial_complete' && trial.compatibility?.executionModel?.compatible===false) return 'EXECUTION_MODEL_MISMATCH';
    if(trial?.stage==='bee_trial' && trial.shadow?.observations?.signalCount===0) return 'NO_SIGNALS';
    if(trial?.stage==='bee_trial' && trial.shadow?.observations?.signalCount>0 && trial.shadow.prospectiveClosedTrades===0) {
        return 'NO_COMPLETED_CLOSES';
    }
    if(holdout?.signalCount===0) return 'NO_SIGNALS';
    if(holdout?.signalCount>0 && holdout.holdoutCloseCount===0) return 'NO_COMPLETED_CLOSES';
    if(holdout && holdout.holdoutCloseCount<5) return 'HOLDOUT_NOT_READY';
    if(holdout?.netPnl<0 || historical?.netPnl<0) return 'NEGATIVE_NET_PNL';
    if(holdout?.profitFactorStatus==='comparable' && holdout.profitFactor<=1) return 'NON_POSITIVE_PROFIT_FACTOR';
    if(trial?.stage==='bee_trial' && trial.shadow?.prospectiveClosedTrades<MIN_PROSPECTIVE_CLOSES) return 'INSUFFICIENT_PROSPECTIVE_CLOSES';
    if(attemptedEnqueue && !trial?.evaluationId && historical?.observedCloses>=5
        && historical.netPnl>0 && historical.frictionPassed===true) return 'NO_CANDIDATE_ENQUEUED';
    return trial?.evaluationId?'CANDIDATE_QUEUED':holdout?'HOLDOUT_NOT_READY':'NO_CANDIDATE_ENQUEUED';
}

const describeCount=value=>value==null?'unknown':String(value);
const money=value=>value==null?'unknown':(value<0?'-$':'$')+Math.abs(value).toFixed(2);

export function makeFunnelRow({candidate=null, market=null, holdout=null, historical=null, trial=null, fault=null,
    invalid=null,accountNotFlat=false,governanceBlocked=false,attemptedEnqueue=false,at=Date.now()}={}) {
    const code=selectOutcome({candidate,market,holdout,historical,trial,fault,invalid,accountNotFlat,governanceBlocked,attemptedEnqueue});
    const [status,nextRequiredAction]=OUTCOMES[code] || OUTCOMES.UNKNOWN_ERROR;
    const dsl=candidate?.compiledStrategy?.dsl;
    const lane=trial?.quoteTrial || trial?.stage==='quote_trial'
        || trial?.stage==='candle_trial_complete' && trial.review?.verdict==='PASS'
        ? 'forward_quotes' : trial?.evaluationId ? 'bee_candle' : 'historical_holdout';
    const quote=trial?.quoteTrial;
    const metrics=quote ? {
        signalCount:count(quote.signalCount),
        simulatedEntryCount:count(quote.simulatedEntryCount),simulatedExitCount:count(quote.closes),
        completedCloseCount:count(quote.closes),grossPnl:count(quote.grossPnl),fees:count(quote.fees),
        funding:count(quote.funding),slippage:count(quote.slippage),netPnl:count(quote.netPnl),
        winRate:count(quote.winRate),profitFactor:count(quote.profitFactor),drawdown:count(quote.drawdown)
    } : trial?.stage==='bee_trial' && trial.shadow?.observations ? {
        ...trial.shadow.observations,completedCloseCount:trial.shadow.prospectiveClosedTrades,
        netPnl:trial.shadow.netPnl,profitFactor:trial.shadow.profitFactor
    } : holdout || {};
    const prospective=quote?.closes ?? trial?.shadow?.prospectiveClosedTrades;
    const newest=market?.lastCandleAt || 'no timestamp recorded';
    const quoteAt=market?.lastQuoteAt || 'no timestamp recorded';
    const n=describeCount;
    const book=n(market?.validBidAskCount);
    const closes=n(metrics.completedCloseCount);
    const net=money(metrics.netPnl ?? historical?.netPnl);
    const recordedNet=metrics.netPnl ?? historical?.netPnl;
    const meanings={
        NO_STRATEGIES_DISCOVERED:'No candidate was created because the strategy registry returned zero strategies.',
        NO_CANDIDATE_ENQUEUED:'No Bee candidate was saved for this recipe.',
        CANDIDATE_QUEUED:'The candidate is queued for its next observation.',
        CANDLES_MISSING:'The candidate has too few valid candles to evaluate.',
        CANDLE_FEED_TIMEOUT:'The candle request timed out. This attempt has no trading outcome.',
        CANDLE_FEED_ERROR:'The candle request failed. This attempt has no trading outcome.',
        CANDLE_DATA_STALE:'The latest native candle is stale. This attempt has no current trading outcome.',
        CANDLE_DATA_GAP:'The candle window has missing intervals and too little valid coverage.',
        QUOTE_FEED_TIMEOUT:'The bid/ask request timed out. No quote-based loss was inferred.',
        QUOTE_FEED_ERROR:'The bid/ask request failed. No quote-based loss was inferred.',
        QUOTES_MISSING:'Waiting on Alpaca quotes. '+book+' valid bid/ask snapshots were available.',
        QUOTES_STALE:'The latest bid/ask observation is stale.',
        INVALID_SYMBOL:'The recipe has an invalid or unsupported market mapping.',
        NO_SIGNALS:'Data arrived and the evaluated lane generated zero eligible signals.',
        NO_COMPLETED_CLOSES:'Signals occurred and no completed simulated exit was observed.',
        INSUFFICIENT_PROSPECTIVE_CLOSES:'Waiting for prospective evidence. '+n(prospective)+' of 30 required closes are recorded.',
        PROSPECTIVE_CONFIDENCE_NOT_READY:'The recorded prospective closes did not establish a sufficient confidence interval.',
        HOLDOUT_NOT_READY:'The holdout does not have enough closes or a qualifying result.',
        NEGATIVE_NET_PNL:'The '+(quote?'quote trial':'candle holdout')+' recorded '+net+' net P&L after modeled costs.',
        NON_POSITIVE_PROFIT_FACTOR:'The evaluated profit factor did not meet the required threshold.',
        EXECUTION_MODEL_MISMATCH:'The candle evidence cannot satisfy the primary engine’s quote requirement.',
        PERSISTENCE_FAILURE:'A write failed and the result could not be verified in durable storage.',
        SCHEDULER_FAILURE:'The scheduler could not complete this attempt.',
        UNKNOWN_ERROR:'An error stopped this attempt.',
        GOVERNANCE_BLOCKED:'The candidate qualified but execution authority is paused or blocked.',
        ACCOUNT_NOT_FLAT:'The candidate qualified but a protected position must exit before backup activation.',
        QUALIFIED:'The candidate has a durable paper qualification and awaits executor acknowledgment.',
        PROMOTED:'The primary paper executor acknowledged the qualification.',
        REJECTED_REVIEW:'The research review rejected the tested recipe.',
        TRIAL_BLOCKED:'The trial was stopped for the recorded reason.'
    };
    const dataIssues=[];
    if(market?.candleError) dataIssues.push(isTimeout(market.candleError)?'CANDLE_FEED_TIMEOUT':'CANDLE_FEED_ERROR');
    if(market?.quoteError) dataIssues.push(isTimeout(market.quoteError)?'QUOTE_FEED_TIMEOUT':'QUOTE_FEED_ERROR');
    else if(market?.quoteStale) dataIssues.push('QUOTES_STALE');
    else if(market && !market.quoteReady) dataIssues.push('QUOTES_MISSING');
    if(market?.candleStale) dataIssues.push('CANDLE_DATA_STALE');
    if(market?.missingIntervalCount) dataIssues.push('CANDLE_DATA_GAP');
    const reasonCodes=[...new Set([code,...dataIssues])];
    if(code!=='NO_STRATEGIES_DISCOVERED' && candidate && !trial?.evaluationId && !reasonCodes.includes('NO_CANDIDATE_ENQUEUED')) {
        reasonCodes.push('NO_CANDIDATE_ENQUEUED');
    }
    const performanceFailure=['NEGATIVE_NET_PNL','NON_POSITIVE_PROFIT_FACTOR','REJECTED_REVIEW'].includes(code);
    const dataFailure=['CANDLE_FEED_TIMEOUT','CANDLE_FEED_ERROR','CANDLE_DATA_STALE','CANDLE_DATA_GAP',
        'QUOTE_FEED_TIMEOUT','QUOTE_FEED_ERROR','QUOTES_MISSING','QUOTES_STALE','INVALID_SYMBOL','CANDLES_MISSING'].includes(code);
    const lastSuccessfulStage= status==='promoted'?'promoted'
        : trial?.qualificationId&&trial.ready?'prospective_qualified'
            : quote?.closes>0?'completed_closes'
                : quote?.simulatedEntryCount>0?'entries'
                    : quote?.signalCount>0?'signals_generated'
                        : quote?.acceptedQuotes>0?'data_ready'
                            : holdout?.holdoutCloseCount>0?'holdout_evaluated'
                                : holdout?.simulatedEntryCount>0?'entries'
                                    : holdout?.signalCount>0?'signals_generated'
                                        : market?.candleReady?'data_ready':trial?.evaluationId?'queued':candidate?'discovered':null;
    return {candidateId:candidate?.key || candidate?.id || (candidate?.strategyId ? candidate.symbol+'|'+candidate.strategyId : null),strategyId:candidate?.strategyId || null,
        version:candidate?.id || null,recipeHash:dsl?hashEvidence(dsl):null,
        venue:candidate?.promotionDomain?.venue || dsl?.execution?.venue || null,
        instrumentType:candidate?.promotionDomain?.instrumentType || dsl?.execution?.instrumentType || null,
        symbol:candidate?.symbol || null,timeframe:dsl?.execution?.timeframe || null,trialLane:lane,
        auditAt:iso(at),dataWindow:{first:market?.firstCandleAt || null,last:market?.lastCandleAt || null,
            holdoutStart:historical?.splitBar!=null?iso(barTimestampMs({timestamp:historical.splitBar})):null,
            prospectiveStart:iso(quote?.startedAt ?? trial?.startedAt)},
        firstMarketDataAt:market?.firstCandleAt || market?.firstQuoteAt || null,
        lastMarketDataAt:[market?.lastCandleAt,market?.lastQuoteAt].filter(Boolean).sort().at(-1) || null,
        market, candleCount:count(market?.candleCount),validCandleCount:count(market?.validCandleCount),
        quoteCount:count(quote?.observedQuoteCount ?? market?.quoteCount),
        validBidAskCount:count(quote?.acceptedQuotes ?? market?.validBidAskCount),
        staleDataCount:count(market?.staleDataCount),missingDataIntervals:market?.missingIntervals ?? null,
        signalCount:count(metrics.signalCount),simulatedEntryCount:count(metrics.simulatedEntryCount),
        simulatedExitCount:count(metrics.simulatedExitCount),completedCloseCount:count(metrics.completedCloseCount),
        prospectiveCloseCount:count(prospective),holdoutCloseCount:count(holdout?.holdoutCloseCount),
        grossPnl:count(metrics.grossPnl),fees:count(metrics.fees),funding:count(metrics.funding),
        slippage:count(metrics.slippage),netPnl:count(recordedNet),winRate:count(metrics.winRate),
        profitFactor:count(metrics.profitFactor),drawdown:count(metrics.drawdown),
        status,reasonCode:code,reasonCodes,dataIssues,dataFailure,performanceFailure,lastSuccessfulStage,nextRequiredAction,
        explanation:(meanings[code] || meanings.UNKNOWN_ERROR)
            +' '+n(market?.validCandleCount)+' valid candles (latest '+newest+'), '+book+' valid bid/ask snapshots (latest '+quoteAt+'), '
            +n(metrics.signalCount)+' signals and '+closes+' completed closes. Audited '+iso(at)+'.',
        evidenceDetail:fault?.message || invalid || trial?.reason || null,
        historical, holdout, quoteTrial:quote || null, evaluationId:trial?.evaluationId || null,
        qualificationId:trial?.qualificationId || null,observedTrialStage:trial?.stage || null };
}

export function summarizeFunnel(rows,{ledger=null,scheduler=null}={}) {
    const candidates=rows.filter(row=>row.candidateId);
    const counts={discovered:candidates.length,queued:candidates.filter(r=>r.evaluationId).length,
        data_ready:candidates.filter(r=>r.market?.candleReady && (r.trialLane!=='forward_quotes'||r.market.quoteReady)).length,
        signals_generated:candidates.filter(r=>r.signalCount>0).length,entries:candidates.filter(r=>r.simulatedEntryCount>0).length,
        completed_closes:candidates.filter(r=>r.completedCloseCount>0).length,
        prospective_qualified:candidates.filter(r=>['qualified','promoted'].includes(r.status)||Boolean(r.qualificationId && r.reasonCode==='GOVERNANCE_BLOCKED')).length,
        holdout_evaluated:candidates.filter(r=>r.holdoutCloseCount!=null).length,
        passed_after_costs:candidates.filter(r=>r.holdout?.holdoutCloseCount>=5 && r.holdout?.netPnl>0 && r.historical?.frictionPassed).length,
        rejected:candidates.filter(r=>r.performanceFailure || r.status==='rejected').length,
        blocked:candidates.filter(r=>r.dataFailure || ['blocked','invalid_market','error','execution_model_mismatch'].includes(r.status)).length,
        promoted:candidates.filter(r=>r.status==='promoted').length};
    const statusCounts=Object.fromEntries(BEE_FUNNEL_STATUSES.map(status=>[status,rows.filter(row=>row.status===status).length]));
    const dataBySymbol={};
    for(const r of candidates.filter(row=>row.symbol && row.market)){
        const symbol=dataBySymbol[r.symbol] ||= {latestCandleAt:null,latestQuoteAt:null,latestValidQuoteAt:null,timeframes:{}};
        for(const [dest,src] of [['latestCandleAt','lastCandleAt'],['latestQuoteAt','lastQuoteAt'],['latestValidQuoteAt','lastValidQuoteAt']]) {
            if(r.market[src] && (!symbol[dest]||r.market[src]>symbol[dest])) symbol[dest]=r.market[src];
        }
        symbol.timeframes[r.timeframe]={latestCandleAt:r.market.lastCandleAt,latestQuoteAt:r.market.lastQuoteAt,
            candleAgeMs:r.market.candleAgeMs,quoteAgeMs:r.market.quoteAgeMs,missingIntervals:r.market.missingIntervals,missingIntervalCount:r.market.missingIntervalCount};
    }
    const blockers=rows.reduce((byReason,row)=>(byReason[row.reasonCode]=(byReason[row.reasonCode]||0)+1,byReason),{});
    const explanation=ledger?.queueSize===0
        ? (ledger.total===0?'The trial ledger contains zero candidate records.':'The trial ledger has records, but none are currently queued.')
            +' '+counts.discovered+' strategies were discovered in this audit. '+Object.entries(blockers).map(([code,n])=>code+'='+n).join(', ')+'.'
        : 'Queue size '+(ledger?.queueSize ?? 'unverified')+'. '+counts.discovered+' strategies were discovered in this audit.';
    return {queueSize:ledger?.queueSize ?? null,ledgerCandidateCount:ledger?.total ?? null,lastSuccessfulTrial:ledger?.lastSuccessfulTrial ?? null,
        lastFailedTrial:ledger?.lastFailedTrial ?? null,lastSchedulerRun:scheduler?.lastRun ?? null,scheduler,
        counts,statusCounts,dataBySymbol,blockers,explanation,
        nextRequiredActions:[...new Set(rows.map(row=>row.nextRequiredAction))] };
}

export class BeeCandidateFunnel {
    constructor(file=FILE){this.file=file;}
    save({runId,kind,startedAt,completedAt,rows,ledger,scheduler}){
        return this._db(db=>{
            const report={runId,kind,startedAt,completedAt,rows,...summarizeFunnel(rows,{ledger,scheduler})};
            const prior=db.prepare('SELECT report FROM funnel_runs ORDER BY completed DESC,rowid DESC LIMIT 1').get();
            const past=prior?JSON.parse(prior.report).dataBySymbol:{};
            for(const data of Object.values(report.dataBySymbol)){
                data.lastSuccessfulCandleAt=data.latestCandleAt;
                data.lastSuccessfulQuoteAt=data.latestValidQuoteAt;
            }
            durableMarketState(report.dataBySymbol,past);
            durableMarketState(report.dataBySymbol,scheduler?.previousMarket);
            db.exec('BEGIN IMMEDIATE');
            try{
                const wrote=db.prepare('INSERT OR IGNORE INTO funnel_runs VALUES(?,?,?,?)')
                    .run(runId,kind,completedAt,JSON.stringify(report));
                if(wrote.changes) {
                    const insert=db.prepare('INSERT INTO funnel_attempts VALUES(?,?,?)');
                    for(const [index,row] of rows.entries()) insert.run(runId,index,JSON.stringify(row));
                }
                db.exec('COMMIT');
                return JSON.parse(db.prepare('SELECT report FROM funnel_runs WHERE id=?').get(runId).report);
            }catch(error){db.exec('ROLLBACK');throw error;}
        });
    }
    recordScheduler(state){
        this._db(db=>db.prepare("INSERT INTO funnel_scheduler VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state")
            .run(JSON.stringify(state)));
    }
    scheduler(){
        if(!fs.existsSync(this.file)) return null;
        const db=new DatabaseSync(this.file,{readOnly:true});
        try {
            const table=db.prepare("SELECT 1 FROM sqlite_master WHERE name='funnel_scheduler'").get();
            const row=table?db.prepare('SELECT state FROM funnel_scheduler WHERE id=1').get():null;
            return row?JSON.parse(row.state):null;
        } finally { db.close(); }
    }
    latest(kind=null){
        if(!fs.existsSync(this.file)) return null;
        const db=new DatabaseSync(this.file,{readOnly:true});
        try{
            const found=kind?db.prepare('SELECT report FROM funnel_runs WHERE kind=? ORDER BY completed DESC,rowid DESC LIMIT 1').get(kind)
                :db.prepare("SELECT report FROM funnel_runs WHERE kind!='quote_samples' ORDER BY completed DESC,rowid DESC LIMIT 1").get();
            return found?JSON.parse(found.report):null;
        }finally{db.close();}
    }
    _db(work){
        fs.mkdirSync(path.dirname(this.file),{recursive:true});
        const db=new DatabaseSync(this.file);
        try{
            db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS funnel_runs(id TEXT PRIMARY KEY,kind TEXT,completed TEXT,report TEXT); '
                +'CREATE TABLE IF NOT EXISTS funnel_scheduler(id INTEGER PRIMARY KEY,state TEXT); '
                +'CREATE TABLE IF NOT EXISTS funnel_attempts(run_id TEXT,ordinal INTEGER,record TEXT,PRIMARY KEY(run_id,ordinal));');
            return work(db);
        }finally{db.close();}
    }
}


export function readBeeTrialAuditState(file=path.join(process.cwd(),'data','trading','bee-strategy-trials.sqlite')) {
    let records=[],events=[];
    if(fs.existsSync(file)) {
        const db=new DatabaseSync(file,{readOnly:true});
        try{
            records=db.prepare('SELECT record FROM trials ORDER BY rowid').all().map(row=>JSON.parse(row.record));
            events=db.prepare('SELECT seq,id,stage,at,reason FROM trial_events ORDER BY seq DESC').all();
        }finally{db.close();}
    }
    const snapshot=event=>event?{...event,at:iso(event.at)}:null;
    return { records, ledger:{ total:records.length,
        queueSize:records.filter(row=>['bee_trial','quote_trial'].includes(row.stage)
            || row.stage==='candle_trial_complete' && row.review?.verdict==='PASS').length,
        lastSuccessfulTrial:snapshot(events.find(event=>['candle_trial_complete','primary_paper_ready','primary_paper_running','paper_incumbent'].includes(event.stage))),
        lastFailedTrial:snapshot(events.find(event=>['demoted','quote_trial_blocked'].includes(event.stage))) } };
}

export function excludedFunnelRows(excluded=[],at=Date.now()){
    return excluded.filter(item=>item.diagnosticCandidate).map(item=>{
        const marketFailure=!MISSION_SUPPORTED_SYMBOLS.includes(item.diagnosticCandidate.symbol)
            || /symbol|venue|domain|instrument/i.test(item.reason);
        return makeFunnelRow({ candidate:item.diagnosticCandidate,at,
            invalid:marketFailure?item.reason:null,
            fault:marketFailure?null:{code:'REJECTED_REVIEW',message:item.reason} });
    });
}

export function recordedMarketState(audit){
    const state={};
    for(const row of audit?.rows || []){
        if(!row.candidate?.symbol || !row.data) continue;
        const {symbol}=row.candidate;
        const market=state[symbol] ||= {};
        const candle=iso(barTimestampMs({timestamp:row.data.latestBar}));
        const quote=iso(barTimestampMs({timestamp:row.data.quoteTimestamp}));
        if(row.data.native && candle && (!market.lastSuccessfulCandleAt||candle>market.lastSuccessfulCandleAt)) market.lastSuccessfulCandleAt=candle;
        if(row.data.currentBidAskAvailable && quote && (!market.lastSuccessfulQuoteAt||quote>market.lastSuccessfulQuoteAt)) market.lastSuccessfulQuoteAt=quote;
    }
    return state;
}

export function durableMarketState(current, previous={}){
    for(const [symbol,record] of Object.entries(previous)){
        current[symbol] ||= {};
        for(const field of ['lastSuccessfulCandleAt','lastSuccessfulQuoteAt']) {
            const earlier=record[field];
            if(earlier && (!current[symbol][field] || earlier>current[symbol][field])) current[symbol][field]=earlier;
        }
    }
    return current;
}
