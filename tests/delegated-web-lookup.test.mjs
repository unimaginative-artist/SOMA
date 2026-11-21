import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { createReferenceResearchGoal } from '../core/ReferenceResearch.js';
import { isDelegatedWebLookup } from '../core/DelegatedWebLookup.js';
import { CuriosityMind } from '../core/CuriosityMind.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ReferenceLibrary } from '../server/research/ReferenceLibrary.js';

const message = 'Search for anything soma whatever you want';
test('delegated public search is not workspace inspection and cannot broaden permissions', () => {
    assert.equal(CognitiveRuntime.prototype.classify({message}).domain,'research');
    const goal = createReferenceResearchGoal({objective:message});
    assert.equal(goal.metadata.publicLookupOnly,true);
    assert.ok(!goal.metadata.goalContract.allowedTools.includes('library_acquire'));
    for (const text of ["Don't search for anything", 'Search for anything in my files',
        'Search for anything and send the results to Discord', 'Could she search for anything?'])
        assert.equal(isDelegatedWebLookup(text),false);
    assert.equal(goal.metadata.needsPublicQuestion,true);
});

test('provider failure reports policy and HTTP status without provider response contents',async t=>{
    t.mock.method(globalThis,'fetch',async()=>new Response('sensitive response',{status:503}));
    const e = new SomaAgenticExecutor();
    await assert.rejects(()=>e._callDirectAPI('instructions','bounded task',true,{action:'research'}),
        err=>/DeepSeek: local routing policy; Ollama: HTTP 503/.test(err.message) && !err.message.includes('sensitive'));
});

for (const outcome of ['offline','supported','unsupported']) test('delegated Discord research, persisted curiosity outcome: '+outcome,async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'soma-delegated-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const calls=[],replies=[],url='https://example.org/puzzles';
    const mind=new CuriosityMind({autoStart:false,paths:{state:path.join(root,'state.json'),journal:path.join(root,'journal.jsonl')}});
    mind.addThread({question:'How do birds solve physical puzzles?',interest:0.5,domain:'biology_nature'});
    mind.addThread({question:'How do birds solve private project Alpha?',interest:1,domain:'biology_nature'});
    mind.addThread({question:'How do memory and learning compare?',interest:1,domain:'biology_nature',relatesToBarry:true});
    const choice=mind.choosePublicLookup(), passage='Some birds solve physical puzzles by learning a sequence of movements.';
    assert.equal(choice.topic,'How do birds solve physical puzzles?');
    const system={curiosityMind:mind,executionJobStore:new ExecutionJobStore({root}),referenceLibrary:new ReferenceLibrary({root,config:{
        sourceRoot:root,cataloguePath:'cat.json',acquisitionRoot:path.join(root,'new')}}),
        referenceWebURLValidator:async u=>{assert.equal(u,url);return u;},
        toolRegistry:{getTool:n=>['web_search','web_fetch'].includes(n)?{name:n}:null,
            execute:async(n,args)=>{calls.push(n);if(n==='web_search'){assert.equal(args.query,choice.query);return {results:[{title:'Fixture study',url}]};}
                return {content:passage};}}};
    const e=new SomaAgenticExecutor();e.system=system;system.agenticExecutor=e;
    const fork=e.forkReferenceResearch.bind(e);
    e.forkReferenceResearch=()=>{const f=fork();f._callDirectAPI=async()=>{calls.push('model');
        if (outcome==='offline') throw new Error('Ollama: HTTP 503');
        return {text:JSON.stringify({tool:'record_observation',args:{summary:'The fixture describes learning movements.',evidence:[url],
            sourcePassage:outcome==='supported'?passage:'All birds can solve every kind of physical puzzle.'}})};
    };return f;};
    const host={system,client:{user:{id:'self'}},_isSovereignOperator:()=>true,_handleSourceInspection:async()=>({handled:false})};
    const msg={id:'request',channelId:'channel',author:{id:'owner'},reply:async value=>{replies.push(value);return {id:String(replies.length)};}};
    const r=await DiscordArbiter.prototype._handleDiscordCommand.call(host,msg,message,{});
    assert.deepEqual(calls,['web_search','web_fetch','model']);
    assert.equal(r.goal.metadata.curiosityThread.threadId,choice.threadId);
    assert.equal(r.result.verification.passed,outcome!=='offline');
    assert.ok(replies.at(-1).content.includes(url));
    assert.ok(replies[0].includes(choice.topic) && replies[0].includes(choice.why));
    if(outcome==='offline') assert.match(replies.at(-1).content,/unavailable to summarize/);
    if(outcome==='unsupported') assert.match(replies.at(-1).content,/still open/);
    mind.recordPublicLookup(r.goal,r.result);
    const saved=JSON.parse(await fs.readFile(mind.paths.state,'utf8')).threads.find(q=>q.id===choice.threadId);
    assert.equal(saved.publicLookups.length,1);
    assert.equal(saved.status,'open');
    assert.equal(saved.publicLookups[0].outcome,outcome==='supported'?'source_lead':'no_supported_finding');
    assert.equal(saved.publicLookups[0].passage,outcome==='supported'?passage:undefined);
    assert.equal(system.executionJobStore.getJob(r.goal.id).reporting.discordMessageId,'2');
});
