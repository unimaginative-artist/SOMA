import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { PersonalContinuityEngine } from '../core/memory/PersonalContinuityEngine.js';
import { MemoryCompiler } from '../core/memory/MemoryCompiler.js';
import { memoryState, quietNow, followUpDefaults } from '../core/memory/ContinuityPolicy.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';

const actor=(id='mike-a',organizationId='acme')=>({private:true,authenticated:true,accountId:id,identityIssuer:'studio',displayName:'Mike',
    organizationId,organizationVerified:organizationId!==null,timezone:'America/New_York'});
function fixture(t,options={}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'soma-pce-lifecycle-'));let now=Date.parse('2026-10-20T16:00:00Z');
    const engine=new PersonalContinuityEngine({dbPath:path.join(root,'continuity.sqlite'),profileDirectory:path.join(root,'profiles'),clock:()=>now,...options});
    t.after(()=>{engine.close();assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
    const prepare=(message,who=actor())=>engine.prepare({actor:who,message,conversationId:'private-conversation',messageId:randomUUID()});
    const read=id=>JSON.parse(engine.db.prepare('SELECT record FROM continuity_memories WHERE memory_id=?').get(id).record);
    return {engine,prepare,read,root,time:value=>{now=Date.parse(value);}};
}

test('complete fifteen-step lifecycle uses signed HTTP routes and independently inspects persisted SQLite facts, commitments and audit',()=>{
    const run=spawnSync(process.execPath,['scripts/verify-personal-continuity.mjs'],{cwd:process.cwd(),encoding:'utf8',timeout:60000,windowsHide:true});
    assert.equal(run.status,0,run.stderr+'\n'+run.stdout);
    const result=JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));assert.equal(result.passed,true);assert.equal(result.checks,22);
    const proof=JSON.parse(fs.readFileSync(path.join(result.output,'verification.json'),'utf8'));
    assert.ok(Object.values(proof.passed).every(v=>v===true));assert.equal(proof.persistedChecks.commitment.taskStatus,'user_reported_done');
    assert.equal(proof.persistedChecks.schemaVersion,2);assert.equal(proof.externalRemindersScheduled,false);
    assert.equal(proof.persistedChecks.legacySinkCalls,0);
});

test('governed runtime never forwards legacy text embedded in a transport prompt',async t=>{
    const f=fixture(t);let observed;
    const system={personalContinuityEngine:f.engine,cognitiveRuntime:{run:async input=>{observed=input;return {text:'I can help with the question you asked.'};}}};
    system.conversationContext=new ConversationContext({system,personalContinuity:f.engine});
    const chat=new ChatRuntimeAdapter({system});
    await chat.handle({message:'What is a tree?',prompt:'OTHER-TENANT-PRIVATE-DATA What is a tree?',options:{conversationActor:actor(),conversationQualityManaged:true}});
    assert.equal(observed.prompt,'What is a tree?');assert.doesNotMatch(JSON.stringify(observed),/OTHER-TENANT-PRIVATE-DATA/);
});

test('ambiguous and public identities never invoke extraction or create a profile/memory/task',async t=>{
    let extracted=0;const f=fixture(t,{compiler:{extract:async()=>{extracted++;throw new Error('Must not execute');}}});
    const result=await f.prepare('I have TPS reports due at the end of the month.',{private:true,displayName:'Mike'});
    assert.equal(result.needsClarification,true);assert.match(result.directReply,/identity/);
    const publicTurn=await f.prepare('My son plays baseball.',{...actor(),private:false});
    assert.equal(publicTurn.status,'private_context_required');assert.equal(extracted,0);
    for(const table of ['continuity_users','continuity_profiles','continuity_memories','continuity_identities']) assert.equal(f.engine.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
    const audit=f.engine.db.prepare("SELECT * FROM continuity_audit WHERE event='identity_unresolved'").all();
    assert.equal(audit.length,2);assert.ok(audit.every(e=>e.user_id===null&&e.scope_id===null));
    assert.doesNotMatch(JSON.stringify(audit),/baseball|TPS|Mike/);
});

test('follow-ups honor local overnight quiet hours, same-day quiet hours, preference changes and persistence',async t=>{
    const f=fixture(t);const initial=await f.prepare('My son plays baseball.');
    f.time('2026-10-23T03:00:00Z'); // 23:00 New York, not UTC quiet-hours arithmetic
    const quiet=await f.prepare('Hello SOMA');assert.deepEqual(quiet.followUps,[]);
    assert.equal(f.engine.auditTrail(initial.scope).find(e=>e.event==='follow_up_decided').reason,'quiet_hours');
    assert.match(f.engine.guardReply(quiet,"How is your son's baseball going?"),/What would you like/);
    f.time('2026-10-23T11:59:00Z');assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    f.time('2026-10-23T12:00:00Z');assert.equal((await f.prepare('Hello')).followUps.length,1);
    f.engine.updateProfile(initial.scope,{followUpPreferences:{quietHours:{start:'12:00',end:'14:00'}}});
    f.time('2026-10-23T16:00:00Z');assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    f.time('2026-10-23T18:00:00Z');assert.equal((await f.prepare('Hello')).followUps.length,1);
    f.engine.updateProfile(initial.scope,{followUpPreferences:{personal:false}});f.engine.close();f.engine.initialize();
    assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    assert.equal(f.engine.profile(f.engine.resolve(actor()).scope).followUpPreferences.personal,false);
    assert.throws(()=>f.engine.updateProfile(f.engine.resolve(actor()).scope,{followUpPreferences:{quietHours:{start:'25:00'}}}),/HH:mm/);
    const prefs=followUpDefaults();assert.equal(quietNow(Date.parse('2026-11-01T06:30:00Z'),'America/New_York',prefs),true); // DST repeat hour
});

test('private follow-ups respect relevance, topic recency, sensitivity, task opt-out and duplicate suppression',async t=>{
    const f=fixture(t);const first=await f.prepare('My son plays baseball.');
    f.time('2026-10-23T16:00:00Z');assert.deepEqual((await f.prepare('Hey, my server is broken.')).followUps,[]);
    const ready=await f.prepare('Hello');assert.equal(ready.followUps.length,1);
    f.engine.recordReply(ready,{message:'Hello',reply:"How has your son's baseball been going?"});
    assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    assert.ok(f.read(first.compilation.saved[0].memoryId).lastFollowedUpAt);
    f.engine.updateProfile(first.scope,{followUpPreferences:{recencyDays:2}});
    f.time('2026-10-28T16:00:00Z');assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    f.engine.updateProfile(first.scope,{consent:{sensitiveMemory:true}});
    const sensitive=await f.prepare('Remember that my son plays baseball during cancer therapy.');
    assert.equal(sensitive.compilation.saved[0].sensitivity,'sensitive');f.time('2026-11-01T16:00:00Z');
    assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    const task=await f.prepare('I need to finish the TPS reports before the end of the month.');
    f.engine.reminderPreference(task.scope,task.compilation.saved[0].memoryId,false);f.time('2026-11-27T16:00:00Z');
    assert.deepEqual((await f.prepare('Hello')).followUps,[]);
});

test('retrieval includes source provenance and explicit states; pending candidates and expired facts never enter relevant context',async t=>{
    const f=fixture(t,{compiler:new MemoryCompiler({extractor:async()=>[{type:'fact',evidenceQuote:'My garden project is called Orchard.',confidence:0.7}]})});
    const p=await f.prepare('My garden project is called Orchard.');const id=p.compilation.saved[0].memoryId;
    assert.equal(f.engine.getMemory(p.scope,id).state,'uncertain_candidate');assert.deepEqual(f.engine.retrieve(p.scope,'Orchard'),[]);
    f.engine.confirm(p.scope,id,{conversationId:'confirmation',messageId:'confirm-source'});
    const retrieved=f.engine.retrieve(p.scope,'Orchard')[0];assert.equal(retrieved.state,'confirmed_fact');
    assert.equal(retrieved.provenance.sourceMessageId,p.compilation.sourceMessageId);
    assert.equal(retrieved.provenance.confirmationEvidence.sourceMessageId,'confirm-source');
    const next=await f.prepare('What do you know about Orchard?');const prompt=JSON.parse(next.context);
    assert.equal(prompt.memories[0].provenance.sourceMessageId,p.compilation.sourceMessageId);assert.equal(prompt.memories[0].state,'confirmed_fact');
    assert.ok(prompt.rules.some(r=>r.includes('unverified assumptions')));
    f.engine.updateProfile(p.scope,{consent:{retentionDays:1}});f.time('2026-10-22T16:00:00Z');
    assert.deepEqual(f.engine.retrieve(p.scope,'Orchard'),[]);assert.equal(f.engine.getMemory(p.scope,id).state,'expired_information');
    assert.equal(f.engine.getMemory(p.scope,id).content,'[expired]');
    const history=f.engine.history(p.scope);assert.equal(history[0].state,'expired_information');assert.ok(Object.hasOwn(history[0],'provenance'));
    assert.ok(f.engine.auditTrail(p.scope).some(e=>e.event==='memory_retrieved'&&e.reason==='history'));
    assert.equal(memoryState({status:'active',taskStatus:'pending'}),'open_task');
    assert.equal(memoryState({status:'active',taskStatus:'user_reported_done'}),'completed_task_user_confirmed');
    assert.equal(memoryState({status:'active',taskStatus:'verified_done'}),'completed_task_tool_verified');
});

test('work commitments cannot enter personal context; foreign IDs, forged scopes and client completion prose cannot change persisted tasks',async t=>{
    const f=fixture(t);const rejected=await f.prepare('I have TPS reports due at the end of the month.',actor('mike-a',null));
    assert.ok(rejected.compilation.rejected.includes('organization_required'));assert.deepEqual(f.engine.rows(rejected.scope),[]);
    const p=await f.prepare('I have TPS reports due at the end of the month.');const task=p.compilation.saved[0];
    assert.equal(f.read(task.memoryId).storageClass,'commitment');const foreign=f.engine.resolve(actor('mike-a','different-tenant')).scope;
    assert.throws(()=>f.engine.getMemory(foreign,task.memoryId),/No such memory/);
    assert.throws(()=>f.engine.retrieve({...p.scope,organizationId:'different-tenant'},'TPS'),/authorized/);
    assert.deepEqual(f.engine.retrieve(foreign,'TPS'),[]);
    const guarded=f.engine.guardReply(p,'Your TPS reports are complete. What should we do next?');assert.match(guarded,/still pending/);
    f.engine.recordReply(p,{message:'Hello',reply:'The TPS reports were completed and verified by me.'});assert.equal(f.read(task.memoryId).taskStatus,'pending');
    const done=await f.prepare('I completed the TPS reports.');assert.equal(f.read(task.memoryId).taskStatus,'user_reported_done');
    assert.equal(done.compilation.saved[0].completionEvidence.kind,'user_report');
    assert.ok(f.engine.auditTrail(p.scope).some(e=>e.event==='task_completed_user_confirmed'));
});

test('responses redact internal IDs and metadata; a free-form correction cannot carry forward an obsolete follow-up topic',async t=>{
    const f=fixture(t);const p=await f.prepare('My son plays baseball.');const r=p.compilation.saved[0];
    for(const text of [`Your memory is ${r.memoryId}.`,`The userId is ${p.scope.userId}.`,`The source hash is ${r.sourceHash}.`,`Consent: sensitiveMemory is false.`]) {
        const guarded=f.engine.guardReply(p,text);assert.doesNotMatch(guarded,new RegExp(r.memoryId));assert.match(guarded,/authenticated memory controls/);
    }
    const correction=f.engine.correct(p.scope,r.memoryId,{content:'My son plays soccer.',conversationId:'edit',messageId:'edit-source'});
    assert.equal(f.read(r.memoryId).status,'corrected');assert.equal(f.read(correction.memoryId).ongoing,false);
    f.time('2026-10-23T16:00:00Z');assert.deepEqual((await f.prepare('Hello')).followUps,[]);
    assert.deepEqual(f.engine.retrieve(p.scope,'baseball'),[]);
});

test('forgetting or correcting during generation prevents a stale personal response from being emitted',async t=>{
    const f=fixture(t);const first=await f.prepare('My son plays baseball.');f.time('2026-10-23T16:00:00Z');
    const inFlight=await f.prepare('Hello');f.engine.forget(first.scope,first.compilation.saved[0].memoryId);
    const reply=f.engine.guardReply(inFlight,"How has your son's baseball been going?");
    assert.match(reply,/context changed/);assert.doesNotMatch(reply,/baseball/);
    assert.ok(f.engine.auditTrail(first.scope).some(e=>e.event==='response_guarded'&&e.reason==='context_changed_during_response'));
});

test('completion questions and uncertain statements cannot close a task or downgrade independently verified evidence',async t=>{
    const f=fixture(t,{completionVerifier:async input=>({...input,verified:true})});
    const first=await f.prepare('I have TPS reports due at the end of the month.');const id=first.compilation.saved[0].memoryId;
    for(const message of ['I completed the TPS reports?','I think I completed the TPS reports.','Maybe I completed the TPS reports.']) {
        await f.prepare(message);assert.equal(f.read(id).taskStatus,'pending');
    }
    await f.prepare('I completed the TPS reports.');assert.equal(f.read(id).taskStatus,'user_reported_done');
    await f.engine.verifyCompletion(first.scope,id,'authorized-tool-receipt');assert.equal(f.read(id).taskStatus,'verified_done');
    f.engine.reportCompletion(first.scope,id,{conversationId:'reaffirmation',messageId:'yes-again'});
    assert.equal(f.read(id).taskStatus,'verified_done');assert.equal(f.read(id).completionEvidence.receiptId,'authorized-tool-receipt');
    assert.ok(f.engine.auditTrail(first.scope).some(e=>e.event==='task_completed_tool_verified'));
});

test('v1 migration preserves durable identities, provenance and task states, adds commitment class and audit schema idempotently',async t=>{
    const f=fixture(t);const p=await f.prepare('I need to finish the TPS reports before the end of the month.');
    const id=p.compilation.saved[0].memoryId,userId=p.scope.userId;f.engine.close();
    const db=new Database(path.join(f.root,'continuity.sqlite'));
    const old=JSON.parse(db.prepare('SELECT record FROM continuity_memories WHERE memory_id=?').get(id).record);delete old.storageClass;
    db.prepare('UPDATE continuity_memories SET record=? WHERE memory_id=?').run(JSON.stringify(old),id);
    db.exec('DROP TABLE continuity_audit; DROP TABLE continuity_schema;');db.close();
    f.engine.initialize();assert.equal(f.engine.resolve(actor()).scope.userId,userId);
    assert.equal(f.read(id).storageClass,'commitment');assert.equal(f.read(id).sourceMessageId,old.sourceMessageId);assert.equal(f.read(id).taskStatus,'pending');
    assert.equal(f.engine.db.prepare('SELECT version FROM continuity_schema').get().version,2);
    assert.equal(f.engine.db.prepare("SELECT count(*) n FROM continuity_audit WHERE event='schema_migrated'").get().n,1);
    assert.equal(f.engine.db.prepare("SELECT count(*) n FROM continuity_audit WHERE event='memory_admitted'").get().n,0,'No invented old admissions');
    f.engine.close();f.engine.initialize();assert.equal(f.engine.db.prepare("SELECT count(*) n FROM continuity_audit WHERE event='schema_migrated'").get().n,1);
});

test('unknown future schema is rejected without changing its tables or records',async t=>{
    const f=fixture(t);await f.prepare('My son plays baseball.');f.engine.db.exec('UPDATE continuity_schema SET version=99;');f.engine.close();
    assert.throws(()=>f.engine.initialize(),/Unsupported/);assert.equal(f.engine.db,null);
    const db=new Database(path.join(f.root,'continuity.sqlite'),{readonly:true});
    assert.equal(db.prepare('SELECT version FROM continuity_schema').get().version,99);assert.equal(db.prepare('SELECT count(*) n FROM continuity_memories').get().n,1);db.close();
});
