import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BeePaperStrategyTrials, hasDurableQuoteQualification } from '../server/finance/BeePaperStrategyTrials.js';
import { ShadowPortfolioLab } from '../server/finance/ShadowPortfolioLab.js';
import { ecosystemCandidate } from '../server/finance/TradingEcosystemCatalog.js';
import { TradingMissionController } from '../server/finance/TradingMissionController.js';
import { missionCandidate, missionConfig, assessMissionCandidate } from '../server/finance/TradingMissionPolicy.js';

import { paperPromotionDomain, assessPromotionCompatibility, compatiblePromotionDomains } from '../server/finance/PaperPromotionDomain.js';
import { TradeLogger } from '../server/finance/TradeLogger.js';
import { PaperExecutionSimulator } from '../server/finance/PaperExecutionSimulator.js';
import { observeBeeQuote } from '../server/finance/BeeQuoteStrategyTrial.js';
import { backtestBars } from '../server/finance/CompiledStrategyBacktester.js';
import { createMissionEvidence } from '../server/finance/TradingMissionEvidence.js';
import { hashEvidence } from '../server/finance/PaperTradeIntegrity.js';

const hour = 3600000;
const venue = {ready:true,native:true,source:'alpaca_crypto_us',timeframe:'1H',currentBidAskAvailable:true};
const history = {kind:'historical_70_30_split_not_prospective',source:venue.source,
    firstBar:1700000000000,splitBar:1700000000000+200*hour,lastBar:1700000000000+319*hour,
    frictionPassed:true,friction:{roundTripCostPct:0.007},observedCloses:20,netPnl:15,meanNetReturn:0.003};
const empty = {trades:0,netPnl:0,profitFactor:0,meanNetReturn:0,incompleteCount:0};
const supported = {trades:32,netPnl:30,profitFactor:1.4,meanNetReturn:0.004,incompleteCount:0};
const loss = {trades:5,netPnl:-2,profitFactor:0.9,meanNetReturn:-0.002};
function strategy(symbol='BTC-USD') {
    const candidate=structuredClone(ecosystemCandidate('holding',symbol));
    candidate.id='test-trend-recipe';
    candidate.strategyId='test_trend';
    Object.assign(candidate.compiledStrategy.dsl.entry,{mode:'trend',allowedRegimes:['ALL'],fastWindow:3,slowWindow:7,minMomentum:0.001});
    Object.assign(candidate.compiledStrategy.dsl.exit,{takeProfitPct:0.027,stopLossPct:0.01,trailingStopPct:0.019});
    return missionCandidate(candidate);
}

function fixture(t) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'bee-trial-test-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    let price=100;
    const bars=Array.from({length:720},(_,i)=>{
        price*=1+(i%90===0 ? -0.035 : 0.003);
        return {timestamp:1700000000000+i*hour,close:price,open:price,high:price*1.0005,low:price*0.9995,
            volume:1000,source:'alpaca_crypto_us'};
    });
    let now=bars[319].timestamp+hour;
    const options={now:()=>now,statePath:path.join(root,'trials.sqlite')};
    const open=()=>new BeePaperStrategyTrials({...options,
        lab:new ShadowPortfolioLab({statePath:path.join(root,'shadow.json'),now:options.now})});
    const first=bars.slice(0,320);
    const advanced=bars.slice(190,640);
    const advance=()=>{now=advanced.at(-1).timestamp+hour;};
    return {root,open,first,advanced,advance,now:options.now};
}

test('historical or unverified data cannot let a recipe into primary paper trading', t=>{
    const {open,first}=fixture(t);
    const trials=open();
    const candidate=strategy();
    for (const inputs of [{bars:first,data:venue,historical:{...history,netPnl:-3}},
        {bars:first.map(bar=>({...bar,isMock:true})),data:venue,historical:history}]) {
        const trial=trials.observe(candidate,{...inputs,forward:empty});
        assert.equal(trial.stage,'research');
        assert.equal(trial.ready,false);
        assert.equal(assessMissionCandidate({candidate,forward:empty,data:venue,historical:history,beeTrial:trial}).eligible,false);
    }
    assert.equal(trials.status().recentTransitions.length,0);
    assert.throws(()=>trials.observe({...candidate,researchOnly:true},{bars:first,data:venue,historical:history}),/frozen paper/);
});

function quoteObservation(symbol, decisionAt, fields = {}) {
    return { decisionAt, observation:{ symbol, timestamp:decisionAt-100, source:venue.source,
        bid:99.96, ask:100.04, ...fields } };
}

test('a real candle replay cannot promote, and the rejection survives reopening its durable record', t=>{
    const f=fixture(t);
    let trials=f.open();
    const candidate=strategy();
    const inputs={data:venue,forward:empty,historical:history};
    const enrolled=trials.observe(candidate,{...inputs,bars:f.first});
    assert.equal(enrolled.stage,'bee_trial');
    assert.equal(enrolled.shadow.prospectiveClosedTrades,0);
    assert.equal(trials.observe(candidate,{...inputs,bars:f.first}).transitionId,enrolled.transitionId);
    f.advance();
    const completed=f.open().observe(candidate,{...inputs,bars:f.advanced});
    assert.equal(completed.stage,'candle_trial_complete');
    assert.ok(completed.shadow.prospectiveClosedTrades>=30);
    assert.ok(completed.shadow.returnInterval.lower95>0);
    assert.equal(completed.ready,false);
    assert.equal(completed.reason,'execution_model_mismatch');
    assert.equal(completed.compatibility.marketDomain.compatible,true);
    assert.equal(completed.compatibility.costModel.compatible,true);
    assert.equal(completed.compatibility.dataQuality.reason,'missing_bid_ask_evidence');
    assert.equal(assessMissionCandidate({candidate,...inputs,beeTrial:completed}).eligible,false);
    const session={symbol:candidate.symbol,isRunning:true,paperMode:true,config:missionConfig(candidate,'test-run')};
    trials=f.open();
    assert.deepEqual(trials.get(candidate.key).compatibility,completed.compatibility);
    assert.throws(()=>trials.acknowledgePrimary(candidate,session),/execution_model_mismatch/);
    assert.equal(trials.observe(candidate,{...inputs,bars:f.advanced}).transitionId,completed.transitionId);
    assert.equal(trials.status().recentTransitions.filter(event=>event.reason==='execution_model_mismatch').length,1);
    assert.equal(trials.reviewPrimary(candidate,loss).stage,'demoted');
    const alias=missionCandidate({...structuredClone(candidate),strategyId:'renamed_trend'});
    assert.match(trials.observe(alias,{...inputs,bars:f.advanced}).reason,/already have a trial/);
    assert.deepEqual(trials.status().recentTransitions.map(event=>event.stage).reverse(),
        ['bee_trial','candle_trial_complete','demoted']);
});

test('legacy candle approval is revoked once and cannot survive restart as active paper authority',t=>{
    const f=fixture(t);
    const candidate=strategy();
    const trials=f.open();
    const record=trials.observe(candidate,{data:venue,forward:empty,historical:history,bars:f.first});
    trials._persist({...record,qualificationId:'legacy-candle-bridge'},'primary_paper_ready','Legacy bridge');
    assert.equal(f.open().reviewPrimary(candidate,empty).stage,'demoted');
    assert.equal(f.open().reviewPrimary(candidate,empty).reason,'execution_model_mismatch');
    const legacy=f.open().status().recentTransitions.filter(event=>event.stage==='demoted');
    assert.equal(legacy.length,1);
    assert.equal(legacy[0].evidence.previousQualificationId,'legacy-candle-bridge');
});

test('Bee trials compare different recipes on the same symbol without colliding', t=>{
    const f=fixture(t);
    const trials=f.open();
    const first=strategy();
    const recipe={...structuredClone(first),id:'another-trend',strategyId:'second_trend'};
    recipe.compiledStrategy.dsl.entry.minMomentum=0.002;
    const second=missionCandidate(recipe);
    const inputs={bars:f.first,data:venue,forward:empty,historical:history};
    const one=trials.observe(first,inputs);
    const two=trials.observe(second,inputs);
    assert.notEqual(one.id,two.id);
    assert.notEqual(one.evaluationId,two.evaluationId);
    assert.equal(one.lastBarSnapshotId,two.lastBarSnapshotId);
    assert.equal(one.promotionDomainId,two.promotionDomainId);
    assert.deepEqual(trials.activeCandidates().map(candidate=>candidate.symbol),['BTC-USD','BTC-USD']);
    const edited=structuredClone(first);
    edited.compiledStrategy.dsl.exit.stopLossPct=0.02;
    assert.equal(trials.observe(edited,inputs).stage,'demoted');
    assert.equal(trials.get(second.key).stage,'bee_trial');
});

test('the mission protects an old position and promotes an eligible backup only after it is flat', async t=>{
    const f=fixture(t);
    const trials=f.open();
    const primary=strategy('BTC-USD');
    const otherMarket=strategy('ETH-USD');
    const backupRecipe={...structuredClone(primary),strategyId:'backup_trend'};
    backupRecipe.compiledStrategy.dsl.entry.minMomentum=0.002;
    const backup=missionCandidate(backupRecipe);
    const researchRecipe={...structuredClone(primary),strategyId:'research_only_trend'};
    researchRecipe.compiledStrategy.dsl.entry.minMomentum=0.0025;
    const unqualified=missionCandidate(researchRecipe);
    const outcomes=new Map([[primary.key,supported],[backup.key,empty],[otherMarket.key,empty],[unqualified.key,supported]]);
    // This controller test starts from already-qualified quote receipts. Candle replay
    // and the compatibility decision itself are exercised in separate tests.
    for (const candidate of [primary,backup,otherMarket]) {
        const domain=paperPromotionDomain(candidate,'primary');
        const domainId=hashEvidence(domain);
        const quotes=[quoteObservation(candidate.symbol,f.now())];
        const compatibility=assessPromotionCompatibility(domain,domain,{quoteObservations:quotes});
        const evaluationId=hashEvidence({candidate:candidate.key,quotes});
        const qualificationId=hashEvidence({evaluationId,compatibility});
        const receipt={ id:candidate.key, symbol:candidate.symbol, version:candidate.id, candidate,
            recipeHash:hashEvidence(candidate.compiledStrategy.dsl), promotionDomain:domain, targetPromotionDomain:domain,
            primaryDomainId:domainId, evaluationId, qualificationId, compatibility, quoteObservations:quotes };
        trials._persist(receipt,'primary_paper_ready','Persisted quote qualification test fixture');
    }
    f.advance();
    const sessions=[];
    const starts=[];
    const audit=async candidate=>{
        const forward=outcomes.get(candidate.key);
        return {data:venue,forward,historical:history,
            beeTrial:trials.observe(candidate,{data:venue,forward,historical:history,bars:f.advanced})};
    };
    let matchingAvailable=false;
    const dependencies={
        proposals:()=>({candidates:[primary,otherMarket,unqualified,...(matchingAvailable ? [backup] : [])]}), inspect:audit, readiness:async()=>({ready:true}),
        forward:candidate=>outcomes.get(candidate.key), reviewPaperEvidence:(c,forward)=>trials.reviewPrimary(c,forward),
        confirmPrimary:(c,session)=>trials.acknowledgePrimary(c,session),
        sessions:()=>structuredClone(sessions),
        async start(candidate,runId) {
            starts.push(candidate.key);
            sessions.push({symbol:candidate.symbol,isRunning:true,paperMode:true,
                config:missionConfig(candidate,runId,trials.get(candidate.key).qualificationId),openPositions:[]});
            return {success:true};
        },
        async pause(symbol) {
            for (const session of sessions.filter(item=>item.symbol===symbol && item.isRunning)) {
                session.config.entriesPaused=true;
                if (!session.openPositions.length) session.isRunning=false;
            }
        },
    };
    let now=f.now();
    const options={statePath:path.join(f.root,'mission.json'),now:()=>now,dependencies};
    let controller=new TradingMissionController(options);
    controller.run();
    await controller.workPromise;
    assert.deepEqual(starts,[primary.key],JSON.stringify({error:controller.state.lastError,auditErrors:controller.state.audit?.errors,reasons:controller.state.audit?.rows.map(row=>row.reasons)}));
    assert.equal(trials.get(primary.key).stage,'primary_paper_running');
    sessions[0].openPositions=[{id:'paper-position'}];
    outcomes.set(primary.key,loss);
    await controller.reconcile();
    assert.equal(trials.get(primary.key).stage,'demoted');
    assert.equal(sessions[0].config.entriesPaused,true);
    assert.equal(controller.status().protectedPositions,1);
    assert.deepEqual(starts,[primary.key],JSON.stringify({error:controller.state.lastError,auditErrors:controller.state.audit?.errors,reasons:controller.state.audit?.rows.map(row=>row.reasons)}));
    assert.equal(Object.keys(controller.state.rotations).length,1);
    sessions[0].openPositions=[];
    sessions[0].isRunning=false;
    controller=new TradingMissionController(options);
    await controller.reconcile();
    assert.deepEqual(starts,[primary.key],JSON.stringify({error:controller.state.lastError,auditErrors:controller.state.audit?.errors,reasons:controller.state.audit?.rows.map(row=>row.reasons)}));
    assert.equal(trials.get(otherMarket.key).stage,'primary_paper_ready');
    assert.equal(trials.get(unqualified.key).stage,'bee_trial');
    matchingAvailable=true;
    now+=16*60000;
    await controller.reconcile();
    assert.deepEqual(starts,[primary.key,backup.key], JSON.stringify({message:controller.status().message,rows:controller.status().audit.rows.map(r=>({symbol:r.candidate.symbol,reason:r.reasons,trial:r.beeTrial?.stage})),error:controller.status().audit.errors}));
    assert.equal(trials.get(backup.key).stage,'primary_paper_running');
    controller=new TradingMissionController(options);
    await controller.reconcile();
    assert.deepEqual(starts,[primary.key,backup.key]);
    assert.equal(controller.state.events.filter(event=>event.type==='backup_activated').length,1);
    assert.equal(controller.state.events.filter(event=>event.type==='demotion_rotation').length,1);
    assert.ok(sessions.every(session=>session.paperMode && session.config.liveTradingEnabled===false));
});



test('OKX perpetuals cannot masquerade as an Alpaca spot recipe', () => {
    const candidate = structuredClone(strategy());
    Object.assign(candidate.compiledStrategy.dsl.execution, { venue:'okx', instrumentType:'perpetual' });
    delete candidate.promotionDomain;
    assert.throws(()=>missionCandidate(candidate), /execution domain/);
    assert.equal(paperPromotionDomain(candidate), null);
});

test('quote-compatible trial passes all four gates while market, cost and partial-fill changes are isolated',()=>{
    const candidate=strategy();
    const target=paperPromotionDomain(candidate,'primary');
    const at=1700000000000;
    const quoteObservations=[quoteObservation(candidate.symbol,at),quoteObservation(candidate.symbol,at+1000)];
    const accepted=assessPromotionCompatibility(target,target,{quoteObservations});
    assert.equal(accepted.compatible,true);
    assert.equal(accepted.dataQuality.count,2);
    assert.ok(accepted.dataQuality.evidenceHash);
    for (const [axis,change] of [
        ['marketDomain',domain=>{ domain.venue='okx'; domain.instrumentType='perpetual'; }],
        ['costModel',domain=>{ domain.feeSchedule.takerBps++; }],
        ['marketDomain',domain=>{ domain.symbol='ETH-USD'; }],
        ['marketDomain',domain=>{ domain.timeframe='15Min'; }],
        ['costModel',domain=>{ delete domain.fundingModel; }],
        ['marketDomain',domain=>{ domain.dataSource='some_other_bars'; }],
        ['executionModel',domain=>{ domain.executionSimulator.settings.rejectProbability=0; }],
        ['executionModel',domain=>{ domain.executionSimulator.partialFills.entry=false; }]
    ]) {
        const changed=structuredClone(target);
        change(changed);
        const rejected=assessPromotionCompatibility(changed,target,{quoteObservations});
        assert.equal(rejected[axis].compatible,false);
        assert.equal(rejected.compatible,false);
        assert.equal(compatiblePromotionDomains(changed,target),false);
    }
});

test('quote evidence must include native, causal, fresh bid and ask at each decision',()=>{
    const target=paperPromotionDomain(strategy(),'primary');
    const at=1700000000000;
    for (const [samples,reason] of [
        [[], 'missing_bid_ask_evidence'],
        [[quoteObservation(target.symbol,at,{ask:null})], 'missing_bid_ask_evidence'],
        [[quoteObservation(target.symbol,at,{timestamp:at-60001})], 'stale_or_out_of_sequence_quote'],
        [[quoteObservation(target.symbol,at,{timestamp:at+1})], 'stale_or_out_of_sequence_quote'],
        [[quoteObservation(target.symbol,at,{source:'trade_print'})], 'unverified_quote_evidence']
    ]) {
        const result=assessPromotionCompatibility(target,target,{quoteObservations:samples});
        assert.equal(result.executionModel.compatible,true);
        assert.equal(result.dataQuality.reason,reason);
        assert.equal(result.compatible,false);
    }
});

test('a spread-sensitive gain becomes a loss under the quote simulator',()=>{
    const symbol='BTC-USD';
    const at=1700000000000;
    const simulator=new PaperExecutionSimulator({ rejectProbability:0 });
    const roundTrip=(spreadBps)=>{
        const price=100;
        const bars=Array.from({length:12},()=>({close:price,spreadBps}));
        const buy=simulator.simulateFill({symbol,side:'buy',qty:1,referencePrice:price,bars});
        const sell=simulator.simulateFill({symbol,side:'sell',qty:1,referencePrice:100.95,bars});
        return sell.filledPrice-buy.filledPrice-buy.fee-sell.fee;
    };
    const spread=({observation:{bid,ask}})=>(ask-bid)/((ask+bid)/2)*10000;
    assert.ok(roundTrip(spread(quoteObservation(symbol,at)))>0);
    assert.ok(roundTrip(spread(quoteObservation(symbol,at,{bid:99.65,ask:100.35})))<0);
});

test('the candle trial resolves an ambiguous stop and target on the same bar against the position',t=>{
    const f=fixture(t);
    const candidate=strategy();
    const bars=structuredClone(f.advanced);
    const run = input=>backtestBars({candidate,bars:input,includeTrades:true}).tradeLedger;
    const first=run(bars)[0];
    const index=bars.findIndex(bar=>bar.timestamp>first.entryTime);
    bars[index].high=first.entryPrice*1.08;
    bars[index].low=first.entryPrice*0.92;
    const ambiguous=run(bars)[0];
    assert.equal(ambiguous.exitTime,bars[index].timestamp);
    assert.equal(ambiguous.exitReason,'stop_loss');
    assert.ok(ambiguous.pnl<0);
    assert.equal(candidate.promotionDomain.executionSimulator.intrabarSequencing,'stop_before_target_when_both_touch');
});

test('incomplete fills and insufficient historical or prospective holdout cannot qualify', t=>{
    const f=fixture(t);
    const trials=f.open();
    const candidate=strategy();
    const evidence={data:venue,forward:empty,bars:f.first,historical:history};
    assert.equal(trials.observe(candidate,{...evidence,historical:{...history,observedCloses:4}}).ready,false);
    assert.equal(trials.observe(candidate,{...evidence,historical:{...history,friction:{}}}).ready,false);
    assert.equal(trials.observe(candidate,{...evidence,forward:{...empty,incompleteCount:1}}).ready,false);
    assert.equal(trials.observe(candidate,evidence).stage,'bee_trial');
    f.advance();
    assert.equal(trials.observe(candidate,{...evidence,bars:f.advanced.slice(0,300)}).ready,false);
    assert.equal(trials.observe(candidate,{...evidence,bars:f.advanced}).stage,'candle_trial_complete');
    assert.equal(trials.reviewPrimary(candidate,{...supported,incompleteCount:1}).stage,'demoted');
    assert.equal(trials.observe(candidate,{...evidence,bars:f.advanced}).ready,false);
    assert.equal(f.open().status().recentTransitions.filter(event=>event.stage==='demoted').length,1);
});

test('side-by-side research consumes one actual snapshot even after the market cache expires', async t=>{
    const f=fixture(t);
    const trials=f.open();
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    db.exec("CREATE TABLE trades (id INTEGER PRIMARY KEY,status TEXT,exit_time INTEGER)");
    const first=strategy();
    const changed=structuredClone(first);
    changed.strategyId='parallel_trend';
    changed.compiledStrategy.dsl.entry.minMomentum=0.002;
    const second=missionCandidate(changed);
    let now=f.first.at(-1).timestamp+hour+2000;
    let snapshots=0;
    const evidence=createMissionEvidence({ now:()=>now, reports:()=>({}), ledger:{db}, beeTrials:trials,
        data:{ async getAlpacaCryptoBars() { snapshots++; return f.first; } },
        quotes:{ async getCryptoQuote() { return { timestamp:now, source:'alpaca_crypto_us', bid:100, ask:100.1 }; } } });
    const barSnapshots=new Map();
    const a=await evidence.inspect(first,{barSnapshots});
    now+=61000;
    const b=await evidence.inspect(second,{barSnapshots});
    assert.equal(snapshots,1);
    assert.equal(a.data.latestBar,b.data.latestBar);
    for (const key of ['firstBar','splitBar','lastBar']) assert.equal(a.historical[key],b.historical[key]);
    assert.equal(a.forward.incompleteCount,0);
    assert.ok(a.historical.friction.roundTripCostPct>0);
    const candlesOnly=createMissionEvidence({ now:()=>now, reports:()=>({}), ledger:{db}, beeTrials:trials,
        data:{ async getAlpacaCryptoBars() { return f.first; } },
        quotes:{ async getCryptoQuote() { throw new Error('quotes timed out'); } } });
    const unavailable=await candlesOnly.inspect(first);
    assert.equal(unavailable.data.quoteError,'quotes timed out');
    assert.equal(unavailable.data.currentBidAskAvailable,false);
    assert.equal(unavailable.data.ready,false);
    assert.equal(unavailable.data.barsFresh,true);
    assert.equal(unavailable.beeTrial.compatibility.executionModel.reason,'execution_model_mismatch');
});

test('research review queues a native quote trial, produces durable fills and qualifies only after a forward sample',async t=>{
    const f=fixture(t);
    let trials=f.open();
    const candidate=strategy();
    const intro={data:venue,forward:empty,historical:history};
    trials.observe(candidate,{...intro,bars:f.first});
    f.advance();
    const extendedHistory={...history,firstBar:f.advanced[0].timestamp,
        splitBar:f.advanced[225].timestamp,lastBar:f.advanced.at(-1).timestamp};
    const researched=trials.observe(candidate,{...intro,historical:extendedHistory,bars:f.advanced});
    assert.equal(researched.stage,'candle_trial_complete');
    assert.equal(researched.review.verdict,'PASS',JSON.stringify(researched.review));
    assert.equal(researched.review.scenarios.length,6);
    assert.ok(researched.review.scenarios.find(s=>s.name==='spread_plus_50bps').netPnl
        < researched.review.scenarios[0].netPnl);
    assert.equal(trials.quoteCandidates()[0].key,candidate.key);

    let at=f.now()+10_000;
    let bars=f.advanced.slice(-250);
    let mid=bars.at(-1).close;
    let book={symbol:candidate.symbol,source:venue.source,bid:mid*0.9999,ask:mid*1.0001};
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    db.exec("CREATE TABLE trades (id INTEGER PRIMARY KEY,status TEXT,exit_time INTEGER)");
    const provider=()=>createMissionEvidence({beeTrials:trials,ledger:{db},reports:()=>({}),now:()=>at,
        data:{async getAlpacaCryptoBars(){return bars;}},
        quotes:{async getCryptoQuote(){return {...book,timestamp:at-100};}}});
    let evidence=provider();
    for(let n=0;n<46;n++) {
        bars=bars.slice(1);
        const previous=bars.at(-1);
        mid=previous.close*1.003;
        bars.push({...previous,timestamp:previous.timestamp+hour,open:mid,close:mid,high:mid*1.0005,low:mid*0.9995});
        at=bars.at(-1).timestamp+hour+4000;
        book={...book,bid:mid*0.9999,ask:mid*1.0001};
        await evidence.sampleQuoteTrials();
        let persisted=trials.get(candidate.key);
        if (n===10) {
            trials=f.open();
            evidence=provider();
            assert.equal(trials.get(candidate.key).quoteTrial.trades.length,persisted.quoteTrial.trades.length);
        }
        if (!persisted.quoteTrial.position) continue;
        const exit=mid*(n%9===3 ? 0.985 : 1.037);
        for(let retry=0;retry<5 && persisted.quoteTrial.position;retry++) {
            at+=15_000;
            book={...book,bid:exit*0.9999,ask:exit*1.0001};
            await evidence.sampleQuoteTrials();
            persisted=trials.get(candidate.key);
        }
        if (persisted.stage==='primary_paper_ready') break;
    }
    const reopened=f.open();
    const result=reopened.get(candidate.key);
    assert.equal(result.stage,'primary_paper_ready',JSON.stringify(reopened.status().trials[0].quoteTrial));
    assert.ok(result.quoteTrial.trades.length>=30);
    assert.ok(result.quoteTrial.trades.some(row=>row.netPnl<0));
    assert.ok(result.quoteTrial.trades.every(row=>row.entryFill.fee>0 && row.exitFill.fee>0 && row.postmortem.id===row.id));
    assert.equal(result.quoteObservations.length,result.quoteTrial.trades.length*2);
    assert.ok(result.compatibility.dataQuality.compatible);
    assert.ok(hasDurableQuoteQualification(result));
    const altered=structuredClone(result);
    altered.quoteTrial.trades[0].netPnl+=20;
    assert.equal(hasDurableQuoteQualification(altered),false);
    const feedback=reopened.researchFeedback();
    assert.ok(feedback.hypotheses.some(item=>item.evidenceIds.length && item.candidateKeys.includes(candidate.key)));
    assert.ok(result.quoteObservations.every(q=>q.observation.timestamp>result.quoteTrial.startedAt));
    assert.ok(reopened.status().trials[0].quoteTrial.recentPostmortems.length>0);
    const logger=new TradeLogger(path.join(f.root,'primary-test.db'),{recordEvidence:false});
    logger.initialize();
    try {
        const simulator=new PaperExecutionSimulator({rejectProbability:0});
        const entry=simulator.simulateFill({symbol:candidate.symbol,side:'buy',qty:0.2,referencePrice:100});
        const exit=simulator.simulateFill({symbol:candidate.symbol,side:'sell',qty:0.2,referencePrice:100.1});
        const opened=logger.logTradeEntry({orderId:entry.orderId,symbol:candidate.symbol,side:'buy',qty:entry.filledQty,
            filledPrice:entry.filledPrice,entryFee:entry.fee,mode:'paper',broker:'autonomous_paper',strategy:candidate.strategyId,
            paperFill:entry,paperAdmission:{ admitted:true,source:'RiskGateway',checkedAt:new Date().toISOString() },
            attribution:{executionMode:'paper',symbol:candidate.symbol,timeframe:'1H',strategyId:candidate.strategyId,
                strategyVersion:candidate.id,ruleVersion:candidate.id,signalSource:'compiled_strategy',runId:'quote-test',
                parameterHash:hashEvidence(candidate.compiledStrategy.dsl),promotionDomainId:result.primaryDomainId,
                qualificationId:result.qualificationId}},{requirePaperReceipt:true});
        assert.ok(logger.logTradeExit(opened,{paperFill:exit,exitFee:exit.fee,exitPrice:exit.filledPrice}));
        const primary=createMissionEvidence({beeTrials:reopened,ledger:logger,reports:()=>({})});
        assert.equal(primary.forward(candidate).incompleteCount,0);
        primary.forward(candidate);
        const journal=reopened.status().primaryPostmortems;
        assert.equal(journal.length,1);
        assert.equal(journal[0].provenance.tradeId,opened);
        assert.ok(journal[0].provenance.lifecycleReceiptId);
    } finally { logger.close(); }
    const session={symbol:candidate.symbol,paperMode:true,isRunning:true,
        config:missionConfig(candidate,'quote-test',result.qualificationId)};
    assert.equal(reopened.acknowledgePrimary(candidate,session).stage,'primary_paper_running');
    assert.equal(reopened.status().recentTransitions.filter(event=>event.stage==='primary_paper_ready').length,1);
    assert.equal(reopened.status().recentTransitions.find(event=>event.stage==='primary_paper_ready').evidence.tradeEvidenceHash,
        hashEvidence(result.quoteTrial.trades));
});

test('an interrupted quote tape cannot qualify a virtual position or synthesize a replacement fill',()=>{
    const candidate=strategy();
    const at=1700000000000;
    const record={candidate,updatedAt:at,evaluationId:'coverage-test',quoteTrial:{
        startedAt:at, lastDecisionAt:at+1000,lastQuoteAt:at+900,balance:9950,trades:[],
        quoteObservations:[],position:{qty:0.5,entryPrice:100,openedAt:at+1000}
    }};
    const decisionAt=at+122001;
    const updated=observeBeeQuote(record,{...quoteObservation(candidate.symbol,decisionAt),bars:[]});
    assert.equal(updated.blocked,'quote_coverage_gap_with_open_position');
    assert.equal(updated.trades.length,0);
    assert.deepEqual(updated.position,record.quoteTrial.position);
});

test('daily strategies get enough time to collect a minimum forward sample',()=>{
    const recipe=structuredClone(strategy());
    delete recipe.promotionDomain;
    recipe.compiledStrategy.dsl.execution.timeframe='1D';
    const candidate=missionCandidate(recipe);
    const start=1700000000000;
    const day=86400000;
    const record={candidate,updatedAt:start};
    const sample=days=>({...quoteObservation(candidate.symbol,start+days*day),bars:[]});
    assert.equal(observeBeeQuote(record,sample(31)).blocked,undefined);
    assert.equal(observeBeeQuote(record,sample(121)).blocked,'quote_trial_budget_reached');
});
