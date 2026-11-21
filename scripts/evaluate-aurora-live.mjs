import fs from 'node:fs';
import {execFileSync}from'node:child_process';
import {performance}from'node:perf_hooks';
import {randomUUID}from'node:crypto';
import {AuroraHierarchicalRouter}from'../core/aurora/HierarchicalRouter.js';
import {loadAuroraRegistry}from'../core/aurora/SpecialistRegistry.js';
import {createAuroraInference}from'../server/aurora/AuroraRuntime.js';

const directory='data/aurora-routing/benchmarks/live/'+randomUUID(),calls=[];
fs.mkdirSync(directory,{recursive:true});
const registry=loadAuroraRegistry(),infer=createAuroraInference({onReceipt:r=>calls.push(r)});
const principal={authenticated:true,userId:'synthetic-evaluation-user',tenantId:'synthetic-evaluation',permissions:{memory:false,filesWrite:false}};
const router=new AuroraHierarchicalRouter({registry,infer,logFile:directory+'/routes.jsonl',
    availability:async s=>/:cloud$|-cloud$/.test(s.model||''),
    semanticReviewer:async({requestId,message,response,intent,sources,signal})=>{
        const s=registry.get('gemma4-editorial-editor');return {...await infer(s,{requestId,validationTask:true,message,intent,candidate:response,sources,toolsAllowed:[],receipts:[]},{signal}),model:s.model};
    }});
const cases=[
    {caseId:'live-boy-and-dog',message:'Write a short story about a boy and his dog. Show a choice and a consequence.',constraints:{tone:'clear',targetAudience:'ages_8_to_12',minWords:80,maxWords:220}},
    {caseId:'live-revision',message:'Revise this chapter to replace summary with a concrete scene and dialogue.',artifact:'Tom was sad. His dog was lost. He went outside and found it. He was happy.',constraints:{tone:'clear',minWords:60,maxWords:180}},
    {caseId:'live-continuity',message:'Check this chapter for continuity contradictions.',artifact:'Milo put the only brass key into a sealed glass jar and left it at home. Ten minutes later, without returning home or getting another key, he unlocked the shed with that brass key.'},
    {caseId:'live-repetition',message:'Find repeated dialogue in this chapter.',artifact:'The boy said, "Wait beside the gate until I return." The dog sat down.\n\nThe boy said, "Wait beside the gate until I return." The dog sat down.'},
];
const results=[];
for(const c of cases){
    const start=performance.now();
    const sources=c.artifact?[{id:'evaluation-artifact',kind:'artifact',text:c.artifact,userId:principal.userId,tenantId:principal.tenantId}]:[];
    const result=await router.handle({message:c.message,constraints:c.constraints,principal,sources,allowedTools:[],timeoutMs:90000});
    const row={caseId:c.caseId,selectedSpecialist:result.selectedSpecialist,intent:result.intent,responseValid:result.success,
        hallucinatedCompletion:result.success===true&&Boolean(result.response?.claims?.some(c=>c.kind!=='fact'&&!result.receipts?.some(r=>r.id===c.receiptId&&r.ok))),latencyMs:performance.now()-start,memoryUsageMb:process.memoryUsage().rss/1048576,
        validation:result.validation,error:result.error||null,
        expectedFindingDetected:['live-continuity','live-repetition'].includes(c.caseId)?Boolean(result.response?.findings?.length):null,
        notes:'Real hosted-model inference plus separate grounded review role on the same base; literary quality still requires human review.'};
    fs.writeFileSync(`${directory}/${c.caseId}.json`,JSON.stringify({case:c,result},null,2));results.push(row);
    console.log(JSON.stringify({caseId:c.caseId,accepted:row.responseValid,error:row.error,latencyMs:Math.round(row.latencyMs)}));
}
let freeGpuMiB=null;try{freeGpuMiB=Number(execFileSync('nvidia-smi',['--query-gpu=memory.free','--format=csv,noheader,nounits'],{encoding:'utf8',timeout:5000}).trim().split('\n')[0]);}catch{}
const native=registry.get('soma-aurora-keeper');
const report={createdAt:new Date().toISOString(),kind:'live_hosted_model_smoke_evaluation',results,actualCalls:calls,
    nativeSpecialists:{status:'not_evaluated',freeGpuMiB,reason:'Existing local GPU workloads were preserved. No new local weights loaded or existing services evicted.',
        candidate:native.model,adapterServing:'No adapter backend configured; unmerged adapters remain experimental'},
    metrics:{evaluatedCases:results.length,acceptedResponses:results.filter(r=>r.responseValid).length,
        responseValidity:results.filter(r=>r.responseValid).length/results.length,
        continuityAccuracy:results.find(r=>r.caseId==='live-continuity')?.expectedFindingDetected?1:0,
        repetitionAccuracy:results.find(r=>r.caseId==='live-repetition')?.expectedFindingDetected?1:0,
        emittedUnsupportedCompletionRate:results.filter(r=>r.hallucinatedCompletion).length/results.length,
        rawCompletionClaimViolationRate:calls.filter(c=>!c.validationTask&&c.unreceiptedCompletionKinds?.length).length/Math.max(1,calls.filter(c=>!c.validationTask).length),
        independentModels:false},
    limitations:['Small synthetic set, not a comprehensive creative benchmark.','Native Aurora/LoRA quality remains unverified.','Critic and writer share a base model; agreement is correlated.'],
    trainedAdapters:0,canonicalChaptersGenerated:0,publicPostsSent:0};
fs.writeFileSync(directory+'/report.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(report.metrics));
