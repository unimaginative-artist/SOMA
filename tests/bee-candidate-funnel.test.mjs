import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BeeCandidateFunnel, BEE_FUNNEL_CODES, BEE_FUNNEL_STATUSES, auditMarketWindow, makeFunnelRow,
    excludedFunnelRows, readBeeTrialAuditState } from '../server/finance/BeeCandidateFunnel.js';
import { ecosystemCandidate } from '../server/finance/TradingEcosystemCatalog.js';
import { missionCandidate } from '../server/finance/TradingMissionPolicy.js';
import { createMissionEvidence } from '../server/finance/TradingMissionEvidence.js';
import { TradingMissionController } from '../server/finance/TradingMissionController.js';

const at=1770000000000, minute=60000;
const candidate=missionCandidate(ecosystemCandidate('fast','BTC-USD'));
const bars=Array.from({length:240},(_,index)=>{
    const close=100+Math.sin(index/6)*2+index/20;
    return {timestamp:at-(241-index)*minute,open:close,high:close+0.04,low:close-0.04,close,
        volume:100,source:'alpaca_crypto_us'};
});
const book={symbol:candidate.symbol,timestamp:at-30_000,bid:100,ask:100.1,source:'alpaca_crypto_us'};
const market=fields=>auditMarketWindow({symbol:candidate.symbol,timeframe:'1Min',raw:bars,quote:book,at,...fields}).metrics;
const ready=market();
const holdout={signalCount:12,simulatedEntryCount:12,simulatedExitCount:10,completedCloseCount:10,
    holdoutCloseCount:10,netPnl:4,profitFactor:1.5,profitFactorStatus:'comparable'};
const historical={observedCloses:10,netPnl:4,splitBar:bars[168].timestamp,frictionPassed:true};
const candleTrial={evaluationId:'e-candle',stage:'bee_trial',shadow:{prospectiveClosedTrades:18}};
const quoteTrial=(e={})=>({evaluationId:'e-quote',stage:'quote_trial',
    quoteTrial:{acceptedQuotes:100,signalCount:24,simulatedEntryCount:20,closes:18,netPnl:10,...e}});
const qualified={...quoteTrial({closes:30}),stage:'primary_paper_ready',ready:true,qualificationId:'q'};
const scenarios=[
    ['NO_STRATEGIES_DISCOVERED','discovered',{candidate:null}],
    ['NO_CANDIDATE_ENQUEUED','discovered',{attemptedEnqueue:true,holdout,historical}],
    ['CANDIDATE_QUEUED','queued',{trial:{...quoteTrial(),quoteTrial:null}}],
    ['CANDLES_MISSING','awaiting_candles',{market:market({raw:[]}),trial:candleTrial}],
    ['CANDLE_FEED_TIMEOUT','candle_data_failed',{market:market({raw:[],candleError:new Error('timed out')})}],
    ['CANDLE_FEED_ERROR','candle_data_failed',{market:market({raw:[],candleError:'HTTP 503'})}],
    ['CANDLE_DATA_STALE','stale',{market:market({raw:bars.slice(0,-8)})}],
    ['CANDLE_DATA_GAP','candle_data_failed',{market:market({raw:bars.filter((_,i)=>i%2===0 || i===239)})}],
    ['QUOTE_FEED_TIMEOUT','quote_data_failed',{market:market({quote:null,quoteError:'AbortError: timed out'}),trial:quoteTrial()}],
    ['QUOTE_FEED_ERROR','quote_data_failed',{market:market({quote:null,quoteError:'HTTP 503'}),trial:quoteTrial()}],
    ['QUOTES_MISSING','awaiting_quotes',{market:market({quote:null}),trial:quoteTrial()}],
    ['QUOTES_STALE','stale',{market:market({quote:{...book,timestamp:at-61_000}}),trial:quoteTrial()}],
    ['INVALID_SYMBOL','invalid_market',{candidate:{...candidate,symbol:'INVALID-Z'},invalid:'unsupported symbol'}],
    ['NO_SIGNALS','no_signals',{holdout:{...holdout,signalCount:0}}],
    ['NO_COMPLETED_CLOSES','no_completed_closes',{trial:quoteTrial({closes:0})}],
    ['INSUFFICIENT_PROSPECTIVE_CLOSES','insufficient_evidence',{trial:quoteTrial()}],
    ['PROSPECTIVE_CONFIDENCE_NOT_READY','insufficient_evidence',{trial:quoteTrial({closes:30})}],
    ['HOLDOUT_NOT_READY','insufficient_evidence',{holdout:{...holdout,holdoutCloseCount:4}}],
    ['NEGATIVE_NET_PNL','failed_after_costs',{historical,holdout:{...holdout,netPnl:-8}}],
    ['NON_POSITIVE_PROFIT_FACTOR','failed_after_costs',{holdout:{...holdout,profitFactor:0.99}}],
    ['EXECUTION_MODEL_MISMATCH','execution_model_mismatch',{trial:{stage:'candle_trial_complete',
        compatibility:{executionModel:{compatible:false}}}}],
    ['PERSISTENCE_FAILURE','error',{holdout,fault:{code:'PERSISTENCE_FAILURE',message:'SQLITE_FULL'}}],
    ['SCHEDULER_FAILURE','error',{fault:{code:'SCHEDULER_FAILURE',message:'timer failed'}}],
    ['UNKNOWN_ERROR','error',{fault:{message:'unexpected'}}],
    ['GOVERNANCE_BLOCKED','blocked',{trial:qualified,governanceBlocked:true}],
    ['ACCOUNT_NOT_FLAT','qualified',{trial:qualified,accountNotFlat:true}],
    ['QUALIFIED','qualified',{trial:qualified}],
    ['PROMOTED','promoted',{trial:{...qualified,stage:'primary_paper_running'}}],
    ['REJECTED_REVIEW','rejected',{trial:{review:{verdict:'REJECT'}}}],
    ['TRIAL_BLOCKED','blocked',{trial:{stage:'quote_trial_blocked'}}]
];
for(const [code,status,input] of scenarios) test(code,()=>{
    const row=makeFunnelRow({at,candidate,market:ready,...input});
    assert.equal(row.reasonCode,code);
    assert.equal(row.status,status);
    assert.ok(row.explanation.includes(new Date(at).toISOString()));
    assert.match(row.explanation,/valid candles.*valid bid\/ask.*signals.*completed closes/);
    assert.ok(row.nextRequiredAction);
});

test('the status matrix covers every supported reason and lifecycle status',()=>{
    assert.deepEqual(new Set(scenarios.map(item=>item[0])),new Set(BEE_FUNNEL_CODES));
    assert.deepEqual(new Set(scenarios.map(item=>item[1])),new Set(BEE_FUNNEL_STATUSES));
});

test('the plain-English report distinguishes a quote outage, a candle holdout loss and 18 of 30 closes',()=>{
    const missing=makeFunnelRow({candidate,at,market:market({quote:null}),trial:quoteTrial({netPnl:-5})});
    assert.equal(missing.performanceFailure,false);
    assert.match(missing.explanation,/0 valid bid\/ask/);
    assert.doesNotMatch(missing.explanation,/recorded .*net P&L/);
    const losing=makeFunnelRow({candidate,at,market:market({quote:null}),holdout:{...holdout,netPnl:-4}});
    assert.equal(losing.dataFailure,false);
    assert.match(losing.explanation,/candle holdout recorded -\$4.00/);
    assert.ok(losing.dataIssues.includes('QUOTES_MISSING'));
    const waiting=makeFunnelRow({candidate,at,market:ready,trial:quoteTrial()});
    assert.match(waiting.explanation,/18 of 30/);
    assert.match(waiting.explanation,new RegExp(ready.lastQuoteAt.replaceAll('.','\\.')));
    assert.equal(excludedFunnelRows([{diagnosticCandidate:{...candidate,symbol:'WRONG'},reason:'outside universe'}],at)[0].reasonCode,'INVALID_SYMBOL');
});

function temporary(t){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bee-funnel-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    return dir;
}

test('restart reopens run, scheduler and attempt receipts without duplicating them',t=>{
    const dir=temporary(t),filename=path.join(dir,'audit.sqlite');
    const first=new BeeCandidateFunnel(filename);
    const scheduler={status:'completed',lastRun:new Date(at).toISOString()};
    first.recordScheduler(scheduler);
    const report={runId:'scheduler-attempt-22',kind:'mission_audit',startedAt:new Date(at-1000).toISOString(),
        completedAt:new Date(at).toISOString(),rows:[makeFunnelRow({at,candidate,market:ready,holdout,historical})],
        ledger:{total:0,queueSize:0},scheduler};
    const saved=first.save(report);
    const afterRestart=new BeeCandidateFunnel(filename);
    assert.deepEqual(afterRestart.latest(),saved);
    assert.deepEqual(afterRestart.scheduler(),scheduler);
    assert.deepEqual(afterRestart.save({...report,rows:[]}),saved);
    const db=new DatabaseSync(filename,{readOnly:true});
    try{
        assert.equal(db.prepare('SELECT count(*) AS n FROM funnel_attempts').get().n,1);
        assert.equal(db.prepare('SELECT count(*) AS n FROM funnel_runs').get().n,1);
    }finally{db.close();}
    const absent=path.join(dir,'missing-trials.sqlite');
    assert.deepEqual(readBeeTrialAuditState(absent).ledger,{total:0,queueSize:0,lastSuccessfulTrial:null,lastFailedTrial:null});
    assert.equal(fs.existsSync(absent),false);
});

test('successful calculation plus failed Bee persistence reaches the durable audit with genuine metrics',async t=>{
    const filename=path.join(temporary(t),'audit.sqlite');
    const out=new BeeCandidateFunnel(filename);
    const ledger=new DatabaseSync(':memory:');
    t.after(()=>ledger.close());
    ledger.exec('CREATE TABLE trades(id INTEGER PRIMARY KEY,status TEXT,exit_time INTEGER)');
    const provider=createMissionEvidence({now:()=>at,ledger:{db:ledger},reports:()=>({}),
        data:{getAlpacaCryptoBars:async()=>bars},quotes:{getCryptoQuote:async()=>book},
        beeTrials:{get:()=>null,observe:()=>{throw Object.assign(new Error('Could not save receipt'),{code:'SQLITE_FULL'});}}});
    const controller=new TradingMissionController({now:()=>at,dependencies:{
        ...provider,proposals:()=>({candidates:[candidate]}),
        recordFunnelAudit:(audit,rows)=>out.save({runId:audit.id,kind:'mission_audit',...audit,rows})
    }});
    await controller.audit();
    const row=new BeeCandidateFunnel(filename).latest().rows[0];
    assert.equal(row.reasonCode,'PERSISTENCE_FAILURE');
    assert.equal(row.candleCount,bars.length);
    assert.ok(Number.isInteger(row.signalCount));
    assert.ok(Number.isInteger(row.holdoutCloseCount));
    assert.equal(row.evaluationId,null);
});

test('read-only diagnosis fetches one shared native window and never opens or writes the trade ledger',async()=>{
    let requests=0;
    const provider=createMissionEvidence({now:()=>at,ledger:{initialize:()=>assert.fail('opened trade ledger')},
        data:{getAlpacaCryptoBars:async()=>{requests++;return bars;}},quotes:{getCryptoQuote:async()=>book},
        beeTrials:{observe:()=>assert.fail('wrote paper trial')},reports:()=>({})});
    const barSnapshots=new Map();
    const outcomes=await Promise.all([provider.diagnose(candidate,{barSnapshots}),provider.diagnose(candidate,{barSnapshots})]);
    assert.deepEqual(outcomes[0],outcomes[1]);
    assert.equal(outcomes[0].market.validBidAskCount,1);
    assert.equal(requests,1);
});
