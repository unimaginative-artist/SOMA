import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { PersonalContinuityEngine } from '../core/memory/PersonalContinuityEngine.js';
import { MemoryCompiler } from '../core/memory/MemoryCompiler.js';
import { monthEnd } from '../core/memory/ContinuityIdentity.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity, continuityScope } from '../core/ConversationContinuity.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import createPersonalContinuityRoutes from '../server/routes/personalContinuityRoutes.js';
import { createDiscordConversationAdapter } from '../server/discord/DiscordConversationAdapter.js';

const actor=(id='mike-1',org='acme')=>({id:`studio:${id}`,memoryUserId:id,authenticated:true,accountId:id,identityIssuer:'studio',private:true,
    displayName:'Mike',timezone:'America/New_York',...(org?{organizationId:org,organizationVerified:true}:{})});
function fixture(t,options={}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'soma-personal-'));
    let time=Date.parse('2026-10-20T16:00:00Z');
    const engine=new PersonalContinuityEngine({dbPath:path.join(root,'continuity.sqlite'),profileDirectory:path.join(root,'profiles'),clock:()=>time,...options});
    t.after(()=>{engine.close();assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
    const prepare=(message,who=actor(),extra={})=>engine.prepare({actor:who,message,conversationId:'conversation-1',messageId:randomUUID(),...extra});
    return {root,engine,prepare,setTime:value=>{time=Date.parse(value);},scope:who=>engine.resolve(who||actor()).scope};
}

test('identity uses authorized IDs, never the display name; names alone need clarification',async t=>{
    const f=fixture(t); const a=f.scope(), b=f.scope(actor('mike-2'));
    assert.notEqual(a.userId,b.userId); assert.equal(f.scope().userId,a.userId);
    assert.equal(f.engine.resolve({id:'Mike',displayName:'Mike',private:true}).status,'identity_uncertain');
    const ambiguous=await f.prepare('Remember that my son plays baseball.',{id:'Mike',displayName:'Mike',private:true});
    assert.equal(ambiguous.needsClarification,true); assert.match(ambiguous.directReply,/sign in|approved identity/);
    assert.equal(f.engine.resolve({...actor(),private:false}).status,'private_context_required');
    const profile=f.engine.profile(a);
    for(const field of ['userId','displayName','aliases','platformIdentities','preferredName','timezone','relationship','context','permissions','createdAt','updatedAt','lastInteractionAt']) assert.ok(Object.hasOwn(profile,field),field);
});

test('cross-platform identity conflicts cannot auto-merge; an approved verified link remains stable',async t=>{
    const f=fixture(t,{identityLinkVerifier:async({proof})=>proof==='verified-host-proof'});
    const a=f.scope();
    await assert.rejects(f.engine.linkIdentity(a,{provider:'platform:discord',externalId:'123'},'name-is-Mike'),/verification/);
    await f.engine.linkIdentity(a,{provider:'platform:discord',externalId:'123'},'verified-host-proof');
    assert.equal(f.engine.resolve({id:'discord:123',memoryUserId:'123',private:true}).scope.userId,a.userId);
    const email=f.engine.resolve({private:true,emailVerified:true,email:'another@example.org'}).scope;
    assert.notEqual(email.userId,a.userId);
    assert.equal(f.engine.resolve({...actor(),emailVerified:true,email:'another@example.org'}).status,'identity_conflict');
});

test('personal records and retrieval indexes isolate both user and organization',async t=>{
    const f=fixture(t);await f.prepare('My son plays baseball.');
    assert.match(f.engine.retrieve(f.scope(),'baseball')[0].content,/baseball/);
    assert.deepEqual(f.engine.retrieve(f.scope(actor('mike-2')),'baseball'),[]);
    assert.deepEqual(f.engine.retrieve(f.scope(actor('mike-1','other-company')),'baseball'),[]);
    assert.throws(()=>f.engine.retrieve({userId:f.scope().userId,organizationId:'acme',scopeId:f.scope().scopeId},'baseball'),/authorized/);
});

test('compiler retains useful human facts with provenance; ordinary dialogue, quotations and assistant guesses do not become durable facts',async t=>{
    const f=fixture(t);
    for(const text of ['Hi there!','Thanks, that is helpful.','Mike said "I prefer tea."','For example, my son plays baseball.']) await f.prepare(text);
    assert.equal(f.engine.rows(f.scope()).length,0);
    const p=await f.prepare('My son plays baseball.',actor(),{messageId:'source-1'});const record=p.compilation.saved[0];
    for(const key of ['memoryId','userId','type','subject','content','sourceConversationId','sourceMessageId','confidence','sensitivity','status','firstObservedAt','lastConfirmedAt','expiresAt','consent','createdAt','updatedAt']) assert.ok(Object.hasOwn(record,key),key);
    assert.equal(record.sourceMessageId,'source-1');assert.equal(record.verification,'user_statement');
    const duplicate=await f.prepare('My son plays baseball.',actor(),{messageId:'source-1'});
    assert.equal(duplicate.compilation.status,'already_processed');assert.equal(f.engine.rows(f.scope()).length,1);
    await assert.rejects(f.prepare('My son plays soccer.',actor(),{messageId:'source-1'}),/different content/);
    f.engine.recordReply(p,{message:'My son plays baseball.',reply:'The baseball team won 9–0.'});
    assert.doesNotMatch(JSON.stringify(f.engine.rows(f.scope())),/9–0|won/);
});

test('profiles survive restart and offer a private personal follow-up without inventing its outcome',async t=>{
    const f=fixture(t);await f.prepare('My son plays baseball.');const userId=f.scope().userId;
    f.engine.close();f.engine.initialize();assert.equal(f.scope().userId,userId);
    f.setTime('2026-10-23T16:00:00Z');const next=await f.prepare('Hey SOMA');
    assert.match(next.followUps[0].text,/baseball.*How has that been going/s);
    assert.doesNotMatch(next.context,/won|lost/);
    const filename=path.join(f.root,'profiles',next.scope.scopeId+'.md');
    assert.match(fs.readFileSync(filename,'utf8'),/baseball/);
    f.engine.recordReply(next,{message:'Hey SOMA',reply:'How did your son’s baseball go?'});
    assert.deepEqual((await f.prepare('Hey SOMA')).followUps,[]);
});

test('TPS task gets an organization-bound pending state, month-end date and a timely follow-up',async t=>{
    const f=fixture(t);const first=await f.prepare('I have to finish the TPS reports before the end of the month.');
    const r=first.compilation.saved[0];assert.equal(r.domain,'work');assert.equal(r.organizationId,'acme');assert.equal(r.taskStatus,'pending');
    assert.equal(r.deadlineDate,'2026-10-31');assert.equal(r.deadlineTimezone,'America/New_York');
    assert.match(f.engine.guardReply(first,'I can keep track of that.'),/reminder or help/);
    f.setTime('2026-10-28T16:00:00Z');const next=await f.prepare('Hello SOMA');
    assert.match(next.followUps[0].text,/TPS reports.*2026-10-31.*finished/s);
    assert.equal(next.followUps[0].taskStatus,'pending');
    const unknown=await f.prepare('I need to finish the TPS reports before the end of the month.',actor('new-user',null));
    assert.match(unknown.directReply,/organization/);assert.equal(f.engine.rows(unknown.scope).length,0);
});

test('relative month-end uses the user timezone and handles leap years',()=>{
    const boundary=Date.parse('2026-11-01T01:00:00Z');
    assert.equal(monthEnd(boundary,'America/New_York'),'2026-10-31');
    assert.equal(monthEnd(boundary,'Pacific/Auckland'),'2026-11-30');
    assert.equal(monthEnd(Date.parse('2028-02-20T12:00:00Z'),'UTC'),'2028-02-29');
});

test('deadline corrections and reopened tasks replace stale task state',async t=>{
    const f=fixture(t);const p=await f.prepare('I need to finish the TPS reports by EOM.');
    assert.equal(p.compilation.saved[0].taskSubject,'tps reports');
    const corrected=await f.prepare('Actually, the TPS reports are due 2026-11-05.');
    assert.equal(corrected.compilation.saved[0].deadlineDate,'2026-11-05');
    assert.equal(f.engine.rows(p.scope).filter(r=>r.taskStatus).length,1);
    await f.prepare('I finished the TPS reports.');assert.equal(f.engine.rows(p.scope)[0].taskStatus,'user_reported_done');
    const reopened=await f.prepare('I need to finish the TPS reports by EOM.');
    assert.equal(reopened.compilation.saved[0].taskStatus,'pending');
});

test('assistant completion/reminder claims never change task state; user completion is attributed',async t=>{
    const f=fixture(t);const p=await f.prepare('I need to finish the TPS reports before the end of the month.');
    assert.match(f.engine.guardReply(p,'You finished the TPS reports. I verified it.'),/still pending/);
    assert.equal(f.engine.rows(p.scope)[0].taskStatus,'pending');
    assert.match(f.engine.guardReply(p,"I'll remind you tomorrow."),/not been scheduled/);
    const done=await f.prepare('I completed the TPS reports.');assert.equal(done.compilation.saved[0].taskStatus,'user_reported_done');
    const query=await f.prepare('Are my TPS reports complete?');
    assert.match(f.engine.guardReply(query,'I verified the TPS reports are complete.'),/reported completing.*independent/s);
    await assert.rejects(f.engine.verifyCompletion(p.scope,p.compilation.saved[0].memoryId,'made-up-receipt'),/verifier/);
});

test('verified completion requires a host receipt bound to this person, organization and task',async t=>{
    let receipt;
    const f=fixture(t,{completionVerifier:async()=>receipt});
    const p=await f.prepare('I have to finish the TPS reports before the end of the month.');const id=p.compilation.saved[0].memoryId;
    receipt={verified:true,receiptId:'receipt-1',userId:'other',organizationId:'acme',memoryId:id};
    await assert.rejects(f.engine.verifyCompletion(p.scope,id,'receipt-1'),/does not verify/);
    receipt={...receipt,userId:p.scope.userId};
    assert.equal((await f.engine.verifyCompletion(p.scope,id,'receipt-1')).taskStatus,'verified_done');
    assert.deepEqual(f.engine.followUps(p.scope,'Hello'),[]);
});

test('late verification cannot resurrect a forgotten task',async t=>{
    let release;const f=fixture(t,{completionVerifier:()=>new Promise(resolve=>{release=resolve;})});
    const p=await f.prepare('I have to finish the TPS reports.');const id=p.compilation.saved[0].memoryId;
    const pending=f.engine.verifyCompletion(p.scope,id,'receipt-1');f.engine.forget(p.scope,id);
    release({verified:true,receiptId:'receipt-1',userId:p.scope.userId,organizationId:'acme',memoryId:id});
    await assert.rejects(pending,/changed/);assert.equal(f.engine.rows(p.scope).length,0);
});

test('corrections replace prior claims; forgetting removes all versions, indexes and the derived profile content',async t=>{
    const f=fixture(t);const first=await f.prepare('My son plays baseball.');
    const second=await f.prepare('Actually, my son plays soccer, not baseball.');
    assert.equal(second.compilation.saved[0].type,'correction');
    assert.equal(f.engine.rows(first.scope)[0].content,'My son plays soccer.');
    assert.deepEqual(f.engine.retrieve(first.scope,'baseball'),[]);
    const forgotten=await f.prepare('Forget baseball.');assert.equal(forgotten.status,'deleted');
    assert.deepEqual(f.engine.rows(first.scope),[]);
    assert.doesNotMatch(fs.readFileSync(path.join(f.root,'profiles',first.scope.scopeId+'.md'),'utf8'),/baseball|soccer/);
    assert.doesNotMatch(JSON.stringify(f.engine.rows(first.scope,true)),/baseball|soccer/);
    const repeated=await f.prepare('My son plays baseball.');assert.ok(repeated.compilation.rejected.includes('previously_deleted'));
    const explicit=await f.prepare('Remember that my son plays baseball.');assert.equal(explicit.compilation.saved.length,1);
});

test('secrets are prohibited and sensitive facts need explicit consent plus the sensitive-memory setting',async t=>{
    const f=fixture(t);const secret=await f.prepare('Remember that my password is SUPERSECRET-PASSWORD-42.');
    assert.deepEqual(secret.compilation.saved,[]);assert.ok(secret.compilation.rejected.includes('prohibited_secret'));
    assert.match(f.engine.guardReply(secret,"I've saved that."),/have not saved/);
    const sensitive=await f.prepare('Remember that I was diagnosed with cancer.');assert.ok(sensitive.compilation.rejected.includes('sensitive_consent_required'));
    f.engine.updateProfile(sensitive.scope,{consent:{sensitiveMemory:true}});
    const explicit=await f.prepare('Remember that I was diagnosed with cancer.');assert.equal(explicit.compilation.saved[0].consent,'explicit');
    assert.doesNotMatch(JSON.stringify(f.engine.rows(secret.scope,true)),/SUPERSECRET/);
});

test('unconfirmed semantic proposals require exact human evidence and explicit approval before retrieval',async t=>{
    const compiler=new MemoryCompiler({extractor:async()=>[
        {type:'fact',evidenceQuote:'I secretly own a spaceship.',confidence:1},
        {type:'fact',evidenceQuote:'My garden project is called Orchard.',confidence:0.99}
    ]});
    const f=fixture(t,{compiler});const p=await f.prepare('My garden project is called Orchard.');
    assert.equal(p.compilation.saved.length,1);assert.equal(p.compilation.saved[0].status,'candidate');
    assert.deepEqual(f.engine.retrieve(p.scope,'Orchard'),[]);
    f.engine.confirm(p.scope,p.compilation.saved[0].memoryId,{conversationId:'confirm',messageId:'confirm-1'});
    assert.equal(f.engine.retrieve(p.scope,'Orchard').length,1);
});

test('an additional family sport is a conflict candidate, not an inferred replacement',async t=>{
    const f=fixture(t);const first=await f.prepare('My son plays baseball.');
    const second=await f.prepare('My son plays soccer.');
    assert.equal(second.compilation.saved[0].status,'candidate');
    assert.equal(second.compilation.saved[0].potentialConflictWith,first.compilation.saved[0].memoryId);
    assert.match(f.engine.rows(first.scope)[0].content,/baseball/);assert.deepEqual(f.engine.retrieve(first.scope,'soccer'),[]);
});

test('an in-flight compiler cannot restore data after a later forget or consent change',async t=>{
    const f=fixture(t);const first=await f.prepare('My son plays baseball.');
    let release;f.engine.compiler={extract:()=>new Promise(resolve=>{release=resolve;})};
    const pending=f.prepare('Remember that my son plays baseball.');
    f.engine.forget(first.scope,first.compilation.saved[0].memoryId);
    release([{type:'relationship',key:'family.son.sport',content:'My son plays baseball.',confidence:0.94,sensitivity:'normal',consent:'explicit',evidenceQuote:'Remember that my son plays baseball.',domain:'personal'}]);
    await assert.rejects(pending,/changed during extraction/);assert.deepEqual(f.engine.rows(first.scope),[]);
});

test('retention expires content and derived files; disabling memory purges and prevents extraction',async t=>{
    const f=fixture(t);const scope=f.scope();f.engine.updateProfile(scope,{consent:{retentionDays:1}});
    await f.prepare('I prefer brief replies.');f.setTime('2026-10-23T16:00:00Z');
    assert.deepEqual(f.engine.retrieve(scope,'brief'),[]);
    assert.doesNotMatch(fs.readFileSync(path.join(f.root,'profiles',scope.scopeId+'.md'),'utf8'),/brief replies/);
    await f.prepare('My son plays baseball.');f.engine.updateProfile(scope,{consent:{memoryEnabled:false}});
    let called=false;f.engine.compiler={extract:async()=>{called=true;return[];}};
    await f.prepare('My son plays soccer.');assert.equal(called,false);assert.deepEqual(f.engine.rows(scope),[]);
});

test('a future family event is not followed up before it happens',async t=>{
    const f=fixture(t);const p=await f.prepare('My son has a baseball game on Saturday.');
    assert.equal(p.compilation.saved[0].eventDate,'2026-10-24');
    f.setTime('2026-10-23T16:00:00Z');assert.deepEqual((await f.prepare('Hello SOMA')).followUps,[]);
    f.setTime('2026-10-25T16:00:00Z');assert.match((await f.prepare('Hello SOMA')).followUps[0].text,/baseball/);
});

test('unresolved event dates and unsupported task dates do not become fabricated calendar commitments',async t=>{
    const f=fixture(t);await f.prepare('My son has baseball next Saturday.');
    f.setTime('2026-10-23T16:00:00Z');assert.deepEqual((await f.prepare('Hello SOMA')).followUps,[]);
    const task=await f.prepare('I need to finish the TPS reports by Friday.');
    assert.match(task.directReply,/exact calendar date/);assert.equal(task.compilation.saved[0].deadlineDate,null);
});

test('shortened retention and sensitive-consent withdrawal apply to existing memories',async t=>{
    const f=fixture(t);const p=await f.prepare('I prefer brief replies.');f.setTime('2026-10-23T16:00:00Z');
    f.engine.updateProfile(p.scope,{consent:{retentionDays:1}});assert.deepEqual(f.engine.rows(p.scope),[]);
    f.engine.updateProfile(p.scope,{consent:{sensitiveMemory:true}});await f.prepare('Remember that I was diagnosed with cancer.');
    f.engine.updateProfile(p.scope,{consent:{sensitiveMemory:false}});assert.deepEqual(f.engine.rows(p.scope),[]);
    assert.doesNotMatch(fs.readFileSync(path.join(f.root,'profiles',p.scope.scopeId+'.md'),'utf8'),/diagnosed|cancer/);
});

test('reminder opt-in records a conversational preference without scheduling or sending notifications',async t=>{
    const f=fixture(t);const p=await f.prepare('I need to finish the TPS reports before the end of the month.');
    const yes=await f.prepare('Yes, remind me.');assert.match(yes.directReply,/No external reminder/);
    assert.equal(f.engine.rows(p.scope)[0].reminderConsent,'granted');
    await f.prepare("Don't remind me.");f.setTime('2026-10-28T16:00:00Z');assert.deepEqual(f.engine.followUps(p.scope,'Hello'),[]);
});

test('governed chat avoids legacy recall/history and shared learning; raw dialogue is omitted from the transaction ledger',async t=>{
    const f=fixture(t);const calls=[];
    const system={ready:true,quadBrain:{reason:async(message,options)=>{calls.push({message,options});return {text:'I can help keep track of that. Would you like help reviewing what remains?'};}},
        mnemonicArbiter:{recall:()=>{throw new Error('Legacy recall must not run');}},learningPipeline:{logInteraction:()=>{throw new Error('No private learning');}}};
    system.conversationContext=new ConversationContext({system,personalContinuity:f.engine,continuity:new ConversationContinuity({filePath:null}),voiceReferencePath:null});
    system.cognitiveRuntime=new CognitiveRuntime({ledgerPath:path.join(f.root,'transactions.jsonl')}).initialize(system);
    const chat=new ChatRuntimeAdapter({system});
    const result=await chat.handle({channel:'web_chat',message:'My son plays baseball.',sessionId:'first',options:{conversationActor:actor(),history:[{role:'user',content:'OTHER-USER-SECRET'}],systemPrompt:'UNSCOPED-SECRET'}});
    assert.equal(result.personalContinuity.savedCount,1);assert.doesNotMatch(calls[0].options.systemPrompt,/OTHER-USER-SECRET|UNSCOPED-SECRET/);
    assert.equal(calls[0].options.workingState,null);
    const originalTaskScope=continuityScope(calls[0].options.conversationActor);
    await chat.handle({message:'Hello',options:{conversationActor:actor('mike-1','other-company')}});
    assert.notEqual(continuityScope(calls.at(-1).options.conversationActor),originalTaskScope);
    assert.doesNotMatch(calls.at(-1).options.systemPrompt,/baseball/);
    const ledger=fs.readFileSync(path.join(f.root,'transactions.jsonl'),'utf8');assert.doesNotMatch(ledger,/baseball|OTHER-USER-SECRET/);assert.match(ledger,/contentOmitted/);
    f.setTime('2026-10-23T16:00:00Z');await chat.handle({message:'Hey SOMA',sessionId:'fresh',options:{conversationActor:actor()}});
    assert.match(calls.at(-1).options.systemPrompt,/baseball/);
    await chat.handle({message:'Forget baseball.',options:{conversationActor:actor()}});
    await chat.handle({message:'Hello again',options:{conversationActor:actor()}});assert.doesNotMatch(calls.at(-1).options.systemPrompt,/baseball/);
});

test('an unavailable personal store cannot produce a successful-save claim',async()=>{
    const system={cognitiveRuntime:{run:async()=>({text:"I've saved that memory.",cognitiveTransaction:{lane:'inference',toolsUsed:[]}})}};
    system.conversationContext=new ConversationContext({system,personalContinuity:{prepare:async()=>{throw new Error('storage failed');}},voiceReferencePath:null});
    const result=await new ChatRuntimeAdapter({system}).handle({message:'I prefer brief replies.',options:{conversationActor:actor()}});
    assert.match(result.text,/have not saved/);
});

test('self-service HTTP controls enforce user scope, origin and editable fields',async t=>{
    const f=fixture(t);const p=await f.prepare('My son plays baseball.');const id=p.compilation.saved[0].memoryId;
    const authenticate=(req,res,next)=>{const who=req.get('authorization');if(!['a','b'].includes(who)) return res.status(401).json({success:false});
        req.studioActor={userId:who==='a'?'mike-1':'mike-2',authenticated:true,displayName:'Mike',organizationId:'acme',organizationVerified:true};next();};
    const app=express();app.use(express.json());app.use('/api/personal-continuity',createPersonalContinuityRoutes({}, {engine:f.engine,authenticate}));
    const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});t.after(()=>new Promise(resolve=>server.close(resolve)));
    const request=(route,method='GET',body,who='a',extra={})=>fetch(`http://127.0.0.1:${server.address().port}/api/personal-continuity${route}`,{method,headers:{Authorization:who,'Content-Type':'application/json',...extra},body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal((await request('/profile','GET',undefined,'none')).status,401);
    assert.equal((await request(`/memories/${id}`,'DELETE',undefined,'b')).status,404);
    assert.equal((await request('/profile','PATCH',{userId:'mike-2'})).status,400);
    assert.equal((await request('/profile','GET',undefined,'a',{Origin:'https://unrelated.example'})).status,403);
    const a=await(await request('/memories')).json();assert.equal(a.memories.length,1);
    const b=await(await request('/memories','GET',undefined,'b')).json();assert.deepEqual(b.memories,[]);
    const deleted=await(await request(`/memories/${id}`,'DELETE')).json();assert.equal(deleted.status,'deleted');
    assert.doesNotMatch((await(await request('/export')).json()).markdown,/baseball/);
});

test('Discord direct-provider fallback uses governed continuity without legacy recall or shared outcome traces',async t=>{
    const f=fixture(t);const calls=[];
    const system={personalContinuityEngine:f.engine,mnemonicArbiter:{recall:()=>{throw new Error('No unscoped recall');}},
        outcomeTruth:{beginTrace:()=>{throw new Error('Private statements are not shared training traces');}}};
    const adapter=createDiscordConversationAdapter({system,brain:{reason:async(_p,options)=>{calls.push(options);return {text:'That gives me something useful to keep in mind for our next conversation together.'};}}});
    const ctx={userId:'mike-discord',author:'Mike',guildId:'DM',channelId:'dm-1',sessionId:'discord-1'};
    await adapter.processQuery('My son plays baseball.',ctx);
    f.setTime('2026-10-23T16:00:00Z');await adapter.processQuery('Hello SOMA',ctx);
    assert.match(calls.at(-1).systemPrompt,/baseball/);assert.equal(calls.at(-1).personalContinuity,true);
    await adapter.processQuery('Hello SOMA',{...ctx,userId:'different-mike',sessionId:'discord-2'});
    assert.doesNotMatch(calls.at(-1).systemPrompt,/baseball/);
});

test('Discord DM resolves first-person context and time from plain text without asking the model to select a memory',async t=>{
    const f=fixture(t);let calls=0;
    const adapter=createDiscordConversationAdapter({system:{personalContinuityEngine:f.engine},brain:{
        reason:async()=>{calls++;return {text:'Thanks for telling me about your preference.'};}
    }});
    const ctx={userId:'robin-discord',author:'Robin',guildId:'DM',channelId:'dm-r',sessionId:'discord-r'};
    let turn=0;
    const say=async(text,c=ctx)=>{const result=await adapter.processQuery(text,{...c,messageId:'fixture-msg-'+(++turn)});
        return result.response||result.text;};
    await say('I prefer amber for my studio dashboard.');
    await say('Actually, I prefer teal for my studio dashboard.');
    await say('I prefer violet for my cabin dashboard.');
    const afterWrites=calls;
    assert.match(await say('What color do I prefer for my studio dashboard?'),/teal/i);
    assert.match(await say('What color did I previously prefer for my studio dashboard?'),/amber/i);
    assert.match(await say('What colour do I prefer for my cabin dashboard?'),/violet/i);
    assert.match(await say('What color do I prefer?'),/which/i);
    assert.doesNotMatch(await say('What color do I prefer for my studio dashboard?',{...ctx,userId:'casey-discord',channelId:'dm-c',sessionId:'discord-c'}),/teal|amber|violet/i);
    assert.equal(calls,afterWrites);
});

test('an unmarked competing preference needs confirmation and cannot become the answer by recency',async t=>{
    const f=fixture(t);
    await f.prepare('I prefer blue for my kitchen.');
    const pending=await f.prepare('I prefer green for my kitchen.');
    assert.equal(pending.compilation.saved[0].status,'candidate');
    assert.equal((await f.prepare('Which color do I prefer for my kitchen now?')).status,'clarification_required');
    await f.prepare('confirm that memory');
    assert.match((await f.prepare('Which color do I prefer for my kitchen now?')).directReply,/prefer green/);
    assert.match((await f.prepare('What color did I prefer for my kitchen before?')).directReply,/preferred blue/);
    assert.equal((await f.prepare('What color did I prefer for my kitchen?')).status,'clarification_required');
});

test('color lookup checks scope, source receipts and retirement; it does not resurrect deleted history',async t=>{
    const f=fixture(t);
    const old=(await f.prepare('I prefer red for my desk.')).compilation.saved[0];
    const next=(await f.prepare('Correction: I prefer gold for my desk.')).compilation.saved[0];
    assert.equal((await f.prepare('What color do I prefer for my desk?',actor('mike-1','other-org'))).status,'clarification_required');
    f.engine.db.prepare('DELETE FROM continuity_messages WHERE scope_id=? AND message_id=?').run(f.scope().scopeId,old.sourceMessageId);
    assert.equal((await f.prepare('What color did I previously prefer for my desk?')).status,'clarification_required');
    assert.match((await f.prepare('What color do I prefer for my desk?')).directReply,/prefer gold/);
    f.engine.forget(f.scope(),next.memoryId);
    for(const q of ['What color do I prefer for my desk?','What color did I previously prefer for my desk?']){
        const r=await f.prepare(q);
        assert.equal(r.status,'clarification_required');
        assert.doesNotMatch(r.directReply,/\b(?:gold|red)\b/);
    }
});
