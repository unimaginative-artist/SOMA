import fs from 'node:fs';
import {randomUUID,createHash}from'node:crypto';
import 'dotenv/config';
import {ensureOperatorCredential}from'../server/loaders/operatorCredential.js';

const headers={'Content-Type':'application/json','X-Operator-Token':ensureOperatorCredential()};
// Strict Studio deployments require their existing device-bound session as well.
// Supply it privately; never write credentials into the verification artifact.
if(process.env.SOMA_VERIFY_STUDIO_SESSION){
    headers['X-Studio-Session']=process.env.SOMA_VERIFY_STUDIO_SESSION;
    headers['X-Studio-Device-Id']=process.env.SOMA_VERIFY_STUDIO_DEVICE||'';
}
const base='http://127.0.0.1:3001',file='data/aurora-routing/verification/writing-flow-live.json';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const legacyBefore=hash(fs.readFileSync('SOMA/aurora-story.json'));
let ready=false;
for(let n=0;n<120;n++){
    try{const r=await fetch(base+'/api/aurora/status',{headers,signal:AbortSignal.timeout(2000)});if(r.ok){ready=true;break;}}catch{}
    await new Promise(resolve=>setTimeout(resolve,1000));
}
if(!ready)throw new Error('Aurora API did not become ready');
const cases=[
    {id:'ordinary-private-draft',message:'Write a standalone fictional scene about a girl and her dog returning a lost lunchbox. For ages 8–12, use 100–160 words. Include a choice and a consequence.',specialist:'gemma4-editorial-writer',min:100,max:160},
    {id:'pasted-scene-revision',message:'Revise this chapter for ages 8–12 in 100–160 words. Add a concrete scene and dialogue.\n\nLena was sad. Her dog Pip was missing. She asked a neighbor for help. They found him behind the bakery. She was happy.',specialist:'gemma4-editorial-editor',min:100,max:160},
    {id:'visible-continuity-findings',message:'Check this chapter for continuity and recommend a repair that preserves established facts.\n\nIris sealed her only library pass in a locker before leaving for the greenhouse. She did not return to the locker or obtain another pass. At the greenhouse gate she used that same pass to enter.',specialist:'gemma4-editorial-editor',findingsVisible:true},
    {id:'ambiguous-operation',message:'Can you look at this chapter?',clarification:true},
    {id:'missing-source',message:'Revise this chapter.',clarification:true},
    {id:'local-only-editor-boundary',message:'Revise this chapter.\n\nLena was sad. Her dog was lost. She asked for help and found him.',forceLocal:true,expectedFailure:'unsupported_operation'},
];
const sessionId='aurora-writing-function-check-'+randomUUID(),results=[];
for(const c of cases){
    const started=Date.now();let row;
    try{
        const r=await fetch(base+'/api/soma/chat',{method:'POST',headers,body:JSON.stringify({message:c.message,sessionId,messageId:randomUUID(),context:{source:'floating-chat'},forceLocal:c.forceLocal===true}),signal:AbortSignal.timeout(45000)});
        const body=await r.json(),meta=body.metadata||{},routing=meta.auroraRouting||{},words=routing.validation?.wordCount;
        const callsFile='data/aurora-routing/model-calls.jsonl';
        const calls=fs.existsSync(callsFile)?fs.readFileSync(callsFile,'utf8').trim().split('\n').flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}}).filter(call=>call.requestId===routing.requestId):[];
        const passed=r.ok&&(c.clarification?meta.needsClarification===true&&calls.length===0
            :c.expectedFailure?body.success===false&&meta.errorCode===c.expectedFailure&&calls.length===0
            :body.success===true&&routing.specialist===c.specialist&&routing.validation?.valid===true
                &&meta.provider==='ollama-cloud'&&meta.brain==='AURORA'&&meta.model==='gemma4:31b-cloud'
                &&(!c.min||words>=c.min&&words<=c.max)&&(!c.findingsVisible||/\n\n1\./.test(body.message)));
        row={caseId:c.id,request:c,http:r.status,passed,latencyMs:Date.now()-started,modelCalls:calls,body};
    }catch(error){row={caseId:c.id,passed:false,error:error.message,latencyMs:Date.now()-started};}
    results.push(row);fs.writeFileSync(file,JSON.stringify({createdAt:new Date().toISOString(),sessionId,results,phase:'running'},null,2));
    console.log(JSON.stringify({caseId:c.id,passed:row.passed,http:row.http,model:row.body?.metadata?.model,provider:row.body?.metadata?.provider,error:row.error||row.body?.metadata?.errorCode,latencyMs:row.latencyMs}));
}
const legacyAfter=hash(fs.readFileSync('SOMA/aurora-story.json'));
const control=JSON.parse(fs.readFileSync('SOMA/stories/editorial/control.json'));
const record={createdAt:new Date().toISOString(),sessionId,results,phase:'complete',metrics:{cases:results.length,passed:results.filter(r=>r.passed).length},
    legacyBefore,legacyAfter,legacyUnchanged:legacyBefore===legacyAfter,publicPostingPaused:control.publicPostingPaused,
    canonicalChaptersGenerated:0,trainingStarted:false,largerModelsLoaded:false};
fs.writeFileSync(file,JSON.stringify(record,null,2));console.log(JSON.stringify(record.metrics));
if(record.metrics.passed!==cases.length||!record.legacyUnchanged||control.publicPostingPaused!==true)process.exitCode=1;
