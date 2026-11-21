import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import Database from 'better-sqlite3';

// Real routes + real signed/device-bound sessions + durable SQLite. Fictional users,
// isolated state and controlled model responses; no live-user data or main-server restart.
const workspace=process.cwd(), root=await fs.mkdtemp(path.join(os.tmpdir(),'soma-pce-http-'));
const output=path.resolve(workspace,'data/personal-continuity-proof',new Date().toISOString().replace(/[:.]/g,'-'));
await fs.mkdir(output,{recursive:true});
process.env.STUDIO_STRICT_AUTH='1';process.env.STUDIO_DISABLE_AGENTS='1';process.env.STUDIO_AUTH_SECRET=randomBytes(32).toString('hex');
process.chdir(root);
const {signStudioPayload}=await import('../server/studio/StudioSessionAuth.js');
const {PersonalContinuityEngine}=await import('../core/memory/PersonalContinuityEngine.js');
const {CognitiveRuntime}=await import('../core/CognitiveRuntime.js');
const {ChatRuntimeAdapter}=await import('../core/ChatRuntimeAdapter.js');
const {default:createSomaRoutes}=await import('../server/routes/somaRoutes.js');
const {default:createPersonalRoutes}=await import('../server/routes/personalContinuityRoutes.js');
const sessions=[],headers={};
for(const userId of ['demo-mike-a','demo-mike-b','demo-other-tenant']) {
    const sessionId=`session-${userId}`,deviceId=`device-${userId}`,expiresAt=Date.now()+600000;
    sessions.push({sessionId,userId,deviceId,expiresAt,lastSeenAt:Date.now()});
    const payload=Buffer.from(JSON.stringify({kind:'studio-session',userId,sessionId,deviceId,displayName:'Mike',exp:expiresAt})).toString('base64url');
    headers[userId]={Authorization:`Bearer ${payload}.${signStudioPayload(payload)}`,'x-studio-device-id':deviceId,'Content-Type':'application/json'};
}
await fs.mkdir(path.join(root,'SOMA'),{recursive:true});await fs.writeFile(path.join(root,'SOMA/studio-sessions.json'),JSON.stringify({sessions}));
let now=Date.parse('2026-10-20T16:00:00Z');
const engine=new PersonalContinuityEngine({dbPath:path.join(root,'personal.sqlite'),profileDirectory:path.join(root,'profiles'),clock:()=>now,
    approvedContexts:Object.fromEntries(['demo-mike-a','demo-mike-b','demo-other-tenant'].map(id=>[`account:studio:${id}`,{organizationId:id==='demo-other-tenant'?'demo-other':'demo-acme',timezone:'America/New_York'}]))});
const prompts=[];
const legacyCalls=[];
const legacySink=name=>(..._args)=>{legacyCalls.push(name);return Promise.resolve(null);};
const system={ready:true,personalContinuityEngine:engine,communicationHub:{},quadBrain:{reason:async(message,options)=>{
    prompts.push({message,context:options.systemPrompt,quickResponse:options.quickResponse});
    const context=options.systemPrompt||'';
    const text=/Are my TPS/.test(message)?'You finished the TPS reports. I verified that they were sent.':
        /^Hello/.test(message)&&context.includes('TPS reports')?'The end of the month is approaching. Did you finish the TPS reports, or would you like help reviewing what remains?':
        /^Hello/.test(message)&&context.includes('baseball')?"How did your son's baseball go? You mentioned it before; I don't know the result yet.":
            'I can help keep track of that. Would you like help reviewing what remains?';
    return {text,confidence:0.9};
}}};
system.learningPipeline={logInteraction:legacySink('learning')};
system.conversationHistory={addMessage:legacySink('history-write'),getRecentMessages:legacySink('history-read')};
system.mnemonicArbiter={remember:legacySink('shared-memory-write'),recall:legacySink('shared-memory-read')};
system.curiosityMind={noteBarryContact:legacySink('owner-contact')};
system.ideaCapture={handleRawInput:legacySink('idea-capture')};
system.etherealMemory={dreamPass:legacySink('dream-memory')};
system.outcomeTruth={beginTrace:legacySink('shared-outcome-trace')};
system.cognitiveRuntime=new CognitiveRuntime({ledgerPath:path.join(root,'transactions.jsonl')}).initialize(system);
system.chatRuntime=new ChatRuntimeAdapter({system});
const app=express();app.use(express.json());app.use('/api/soma',createSomaRoutes(system));app.use('/api/personal-continuity',createPersonalRoutes(system));
let server,inspection;
try {
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const base=`http://127.0.0.1:${server.address().port}`;
    async function request(route,{user='demo-mike-a',body,method=body?'POST':'GET'}={}) {
        const response=await fetch(base+route,{method,headers:headers[user],body:body?JSON.stringify(body):undefined});
        const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result;
    }
    let turn=0;
    const chat=(message,sessionId,user='demo-mike-a',extra={})=>request('/api/soma/chat',{user,body:{message,sessionId,messageId:`proof-turn-${++turn}`,...extra}});
    const initial=await chat('My son plays baseball.','first');assert.equal(initial.success,true,JSON.stringify(initial));
    const firstProfile=await request('/api/personal-continuity/profile');
    const firstMemories=await request('/api/personal-continuity/memories');assert.equal(firstMemories.memories.length,1);
    inspection=new Database(path.join(root,'personal.sqlite'),{readonly:true,fileMustExist:true});
    const persisted=id=>{
        const row=inspection.prepare('SELECT scope_id,status,record FROM continuity_memories WHERE memory_id=?').get(id);
        assert.ok(row,'Expected durable SQLite record');return {...JSON.parse(row.record),sqlStatus:row.status,sqlScope:row.scope_id};
    };
    const source=firstMemories.memories[0];
    const initialFact=persisted(source.memoryId);
    assert.equal(initialFact.userId,firstProfile.profile.userId);assert.equal(initialFact.organizationId,'demo-acme');
    assert.equal(initialFact.storageClass,'profile_fact');assert.equal(initialFact.status,'active');
    assert.equal(source.provenance.sourceMessageId,'proof-turn-1');assert.equal(source.provenance.sourceConversationId,'first');
    now=Date.parse('2026-10-28T16:00:00Z');
    const personalFollowUp=await chat('Hello SOMA','fresh');assert.match(personalFollowUp.response,/baseball/);
    assert.match(prompts.at(-1).context,/sourceMessageId.*proof-turn-1/s);
    assert.ok(persisted(source.memoryId).lastFollowedUpAt);
    const other=await chat('Hello SOMA','other-person','demo-mike-b');
    assert.doesNotMatch(prompts.at(-1).context,/baseball/);
    assert.deepEqual((await request('/api/personal-continuity/memories',{user:'demo-mike-b'})).memories,[]);
    const secondProfile=await request('/api/personal-continuity/profile',{user:'demo-mike-b'});
    assert.notEqual(secondProfile.profile.userId,firstProfile.profile.userId);
    await chat('I have TPS reports due at the end of the month.','work');
    const task=(await request('/api/personal-continuity/memories')).memories.find(m=>m.taskStatus);
    assert.equal(task.deadlineDate,'2026-10-31');assert.equal(task.organizationId,'demo-acme');assert.equal(task.taskStatus,'pending');
    assert.equal(persisted(task.memoryId).storageClass,'commitment');assert.equal(persisted(task.memoryId).type,'commitment');
    const exported=(await request('/api/personal-continuity/export')).markdown;
    assert.doesNotMatch(exported.split('## Active profile facts')[1].split('## Commitments')[0],/TPS/);
    now=Date.parse('2026-10-29T16:00:00Z');
    const workFollowUp=await chat('Hello again','fresh-work');assert.match(workFollowUp.response,/TPS reports/);
    assert.match(workFollowUp.response,/Did you finish/);assert.equal(persisted(task.memoryId).taskStatus,'pending');
    const falseCompletion=await chat('Are my TPS reports complete?','completion');assert.match(falseCompletion.response,/still pending/);
    assert.equal((await request('/api/personal-continuity/memories')).memories.find(m=>m.taskStatus).taskStatus,'pending');
    assert.equal(persisted(task.memoryId).taskStatus,'pending');
    await chat('I completed the TPS reports.','completion-confirmed','demo-mike-a',{deepThinking:true,forceCloud:true});
    assert.equal(prompts.at(-1).quickResponse,false,'Deep private chat must remain in the governed runtime');
    const completed=persisted(task.memoryId);assert.equal(completed.taskStatus,'user_reported_done');
    assert.equal(completed.completionEvidence.kind,'user_report');assert.equal(completed.completionEvidence.sourceConversationId,'completion-confirmed');
    await chat('Actually, my son plays soccer, not baseball.','corrected');
    assert.equal(persisted(source.memoryId).status,'corrected');
    assert.equal(persisted(source.memoryId).sqlStatus,'corrected');
    const correction=(await request('/api/personal-continuity/memories?q=soccer')).memories.find(m=>m.content.includes('soccer'));
    assert.ok(correction);assert.equal(persisted(correction.memoryId).correctsMemoryId,source.memoryId);
    assert.deepEqual((await request('/api/personal-continuity/memories?q=baseball')).memories,[]);
    await request(`/api/personal-continuity/memories/${correction.memoryId}`,{method:'DELETE'});
    assert.equal(persisted(source.memoryId).status,'deleted');assert.equal(persisted(correction.memoryId).status,'deleted');
    assert.equal(inspection.prepare('SELECT count(*) n FROM continuity_search WHERE memory_id IN (?,?)').get(source.memoryId,correction.memoryId).n,0);
    assert.deepEqual((await request('/api/personal-continuity/memories?q=soccer')).memories,[]);
    await chat('Hello once more','after-deletion');assert.doesNotMatch(prompts.at(-1).context,/baseball/);
    const foreign=await fetch(base+`/api/personal-continuity/memories/${task.memoryId}`,{headers:headers['demo-other-tenant']});
    assert.equal(foreign.status,404);assert.doesNotMatch(JSON.stringify(await foreign.json()),/TPS|demo-acme/);
    const override=await fetch(base+'/api/personal-continuity/memories?organizationId=demo-acme',{headers:headers['demo-other-tenant']});
    assert.equal(override.status,403);
    const audit=(await request('/api/personal-continuity/audit')).events;
    const expectedEvents=['identity_resolved','scope_authorized','candidates_extracted','admission_decision','memory_admitted','memory_retrieved','commitment_stored',
        'follow_up_decided','follow_up_delivered','response_grounded','audit_receipt_issued','task_completed_user_confirmed','memory_corrected','memory_deleted'];
    for(const event of expectedEvents) {
        assert.ok(audit.some(e=>e.event===event),`Missing lifecycle audit event: ${event}`);
        const row=inspection.prepare('SELECT user_id,organization_id,record FROM continuity_audit WHERE event=? AND user_id=?').get(event,firstProfile.profile.userId);
        assert.ok(row,`Audit event not persisted: ${event}`);assert.equal(row.organization_id,'demo-acme');
    }
    assert.doesNotMatch(JSON.stringify(audit),/My son|baseball|soccer|TPS reports/);
    const foreignAudit=(await request('/api/personal-continuity/audit',{user:'demo-other-tenant'})).events;
    assert.ok(foreignAudit.some(e=>e.event==='access_denied'));
    assert.ok(foreignAudit.every(e=>e.organizationId==='demo-other'&&e.userId!==firstProfile.profile.userId));
    const ledger=await fs.readFile(path.join(root,'transactions.jsonl'),'utf8');assert.doesNotMatch(ledger,/baseball|TPS reports/);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(legacyCalls,[],'Private web chat must not reach shared history, memory or learning, even after response');
    const stableId=firstProfile.profile.userId;inspection.close();inspection=null;engine.close();engine.initialize();
    assert.equal((await request('/api/personal-continuity/profile')).profile.userId,stableId);
    assert.equal((await request(`/api/personal-continuity/memories/${task.memoryId}`)).memory.taskStatus,'user_reported_done');
    assert.ok((await request('/api/personal-continuity/audit')).events.some(e=>e.event==='memory_deleted'));
    const unauthenticated=await fetch(base+'/api/personal-continuity/profile');assert.equal(unauthenticated.status,401);
    const result={verifiedAt:new Date().toISOString(),mode:'Real HTTP routes with real signed/device-bound sessions and a controlled response provider',
        data:'Fictional Mike users only; temporary stores deleted after verification',
        passed:{stableIdentityAfterRestart:true,sameNameDifferentUsersIsolated:true,freshChatFamilyFollowUp:true,organizationBoundTask:true,
            correctMonthEnd:true,pendingTaskFollowUp:true,falseCompletionBlocked:true,forgetRemovesContext:true,rawDialogueOmittedFromRuntimeLedger:true,unauthenticatedAccessDenied:true,
            independentPersistedRecordInspection:true,retrievalProvenance:true,commitmentSeparatedFromProfile:true,explicitUserCompletionPersisted:true,
            correctionSupersedesActiveFact:true,deletionRemovesAllVersionsAndIndex:true,crossTenantLookupDenied:true,auditLifecyclePersisted:true,auditTenantIsolated:true,completionAndAuditSurviveRestart:true,
            deepChatGoverned:true,noOuterRouteLegacyCopies:true},
        persistedChecks:{fact:{userId:initialFact.userId,organizationId:initialFact.organizationId,status:initialFact.status,sourceMessageId:initialFact.sourceMessageId},
            commitment:{organizationId:completed.organizationId,storageClass:completed.storageClass,taskStatus:completed.taskStatus,completionEvidence:completed.completionEvidence},
            auditEvents:expectedEvents,legacySinkCalls:legacyCalls.length,schemaVersion:engine.db.prepare('SELECT version FROM continuity_schema').get().version},
        examples:{personalFollowUp:personalFollowUp.response,workFollowUp:workFollowUp.response,completionGuard:falseCompletion.response,otherUser:other.response},
        productionReloadRequired:true,externalRemindersScheduled:false};
    await fs.writeFile(path.join(output,'verification.json'),JSON.stringify(result,null,2)+'\n');
    console.log(JSON.stringify({output,passed:true,checks:Object.keys(result.passed).length}));
} finally {
    if(server) await new Promise(resolve=>server.close(resolve));inspection?.close();engine.close();process.chdir(workspace);
    const store=(await import('../server/services/CtConversationStore.js')).default;
    assert.ok(path.resolve(store.db.name).startsWith(path.resolve(root)+path.sep));store.db.close();
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(root,{recursive:true,force:true});
}
