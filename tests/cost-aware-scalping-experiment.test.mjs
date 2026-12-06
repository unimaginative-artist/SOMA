import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CostAwareExperimentStore, costAwareEntry, evaluateScalpingHoldout, freezeScalpingExperiment } from '../server/finance/CostAwareScalpingExperiment.js';
import { hashEvidence } from '../server/finance/PaperTradeIntegrity.js';

const minute=60_000;
function candle(timestamp,index){
    const close=100+Math.sin(index/9)*1.3;
    return {timestamp,close,open:close,high:close*1.0001,low:close*0.9999,volume:100,source:'alpaca_crypto_us'};
}
function setup(){
    const lockedAt=Date.now(),firstBar=Math.floor(lockedAt/minute)*minute-721*minute;
    const bars=Array.from({length:720},(_,index)=>candle(firstBar+index*minute,index));
    const plan=freezeScalpingExperiment({bars,firstBar,lastBar:bars.at(-1).timestamp,reportId:'archived-research',lockedAt});
    return {bars,plan};
}

test('freezing creates a separate immutable recipe and derives exactly one margin from prior costs',()=>{
    const {plan}=setup();
    assert.notEqual(plan.baseline.id,plan.variant.id);
    assert.equal(plan.baseline.compiledStrategy.dsl.entry.costAware,undefined);
    assert.equal(plan.variant.researchOnly,true);
    assert.ok(plan.holdout.start>plan.lockedAt);
    assert.equal(plan.policy.safetyMargin,Math.ceil(Math.max(0.0005,plan.research.p75RoundTripCost
        -plan.research.medianRoundTripCost)*1000000)/1000000);
    assert.equal(plan.liveApproved,false);
});

test('gate records the full rejection and permits a move only when it clears all costs and margin',()=>{
    const {bars,plan}=setup();
    const details={candidate:plan.variant,bars,quote:{price:100,spreadBps:8},qty:2,decisionAt:plan.holdout.start+15000};
    const result=costAwareEntry(details);
    assert.equal(result.allowed,false);
    assert.equal(result.reason,'expected_move_does_not_clear_costs');
    assert.equal(result.strategyVersion,plan.variant.id);
    assert.equal(result.requiredMinimumMove,result.estimatedFees+result.estimatedSlippage+result.safetyMargin);
    assert.equal(result.costCoverageRatio,result.expectedMove/(result.estimatedFees+result.estimatedSlippage));
    const wider=bars.map(bar=>({...bar,high:bar.close*1.02,low:bar.close*0.98}));
    assert.equal(costAwareEntry({...details,bars:wider}).allowed,true);
});

test('locked dataset is consumed once, including rejection for unavailable quote data',t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'soma-fee-experiment-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const filename=path.join(root,'experiment.sqlite');
    const {plan}=setup();
    const store=new CostAwareExperimentStore(filename);
    store.lock(plan);
    assert.throws(()=>store.lock(plan));
    assert.throws(()=>store.evaluate({bars:[],tape:[]},plan.holdout.end-1),/has not ended/);
    assert.equal(store.status().stage,'locked');
    const result=store.evaluate({bars:[],tape:[]},plan.holdout.end);
    assert.equal(result.status,'rejected');
    assert.ok(result.reasons.includes('inadequate_quote_freshness'));
    assert.ok(result.reasons.includes('execution_domain_or_window_mismatch'));
    const reopened=new CostAwareExperimentStore(filename);
    assert.deepEqual(reopened.status().receipt,result);
    assert.throws(()=>reopened.evaluate({bars:[],tape:[]},plan.holdout.end),/already consumed/);
    const {receiptHash,...body}=result;
    assert.equal(hashEvidence(body),receiptHash);
});

test('the quote replay records skipped signals on the same tape used by the unchanged baseline',()=>{
    const {plan}=setup();
    const {start,end,intervalMs}=plan.holdout;
    const bars=Array.from({length:(end-start)/minute+250},(_,i)=>candle(start+(i-250)*minute,i));
    const tape=Array.from({length:(end-start)/intervalMs},(_,i)=>{
        const decisionAt=start+(i+1)*intervalMs;
        const price=100+Math.sin((i/4+250)/9)*1.3;
        return {decisionAt,observation:{symbol:'BTC-USD',source:'alpaca_crypto_us',timestamp:decisionAt-10,
            bid:price*0.9999,ask:price*1.0001}};
    });
    const report=evaluateScalpingHoldout(plan,{bars,tape},end);
    assert.equal(report.data.quoteCoverage,1);
    assert.ok(report.variant.signalCount>0);
    assert.equal(report.variant.skippedSignalCount,report.rejectedSignals.length);
    assert.ok(report.variant.skippedSignalCount>0 && report.baseline.closes>0);
    assert.equal(report.variant.closes,0);
    assert.ok(report.reasons.includes('insufficient_completed_closes'));
    assert.ok(report.rejectedSignals.every(row=>row.timestamp>start && row.timestamp<=end && row.strategyVersion===plan.variant.id));
    assert.ok(report.missedOpportunities.matchingBaselineCloses>0);
    assert.equal(report.ordersSent,0);
});
