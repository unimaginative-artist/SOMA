import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFileSync}from'node:child_process';
import {randomUUID}from'node:crypto';
import {performance}from'node:perf_hooks';
import scheduler from '../server/core/InferenceScheduler.js';
import {withStandardModelResources,registerModelResourceChild}from'../core/LargeModelResourceGate.js';
import {inspectGgufHeader}from'../core/aurora/GgufMetadata.js';
import {sha256,evaluationPrompt,objectiveChecks,validateWritingGrade,GRADER_SYSTEM}from'./lib/aurora-writing-evaluation.mjs';

const root=process.cwd(),protocolFile='config/aurora-writing-benchmark.v1.json';
const protocol=JSON.parse(fs.readFileSync(protocolFile,'utf8'));
const resumeIndex=process.argv.indexOf('--resume'),resumeDirectory=resumeIndex>=0?path.resolve(process.argv[resumeIndex+1]||''):null;
if(resumeDirectory&&!resumeDirectory.startsWith(path.resolve('data/aurora-routing/evaluations')+path.sep))throw new Error('Resume must target an existing evaluation run');
const runId=resumeDirectory?JSON.parse(fs.readFileSync(path.join(resumeDirectory,'protocol.json'))).runId:new Date().toISOString().replaceAll(':','-')+'-'+randomUUID().slice(0,8);
const directory=resumeDirectory||path.resolve('data/aurora-routing/evaluations',runId);fs.mkdirSync(directory,{recursive:true});
if(resumeDirectory&&JSON.parse(fs.readFileSync(path.join(directory,'protocol.json'))).protocolSha256!==sha256(fs.readFileSync(protocolFile)))throw new Error('Cannot resume with changed task protocol');
const save=(file,value)=>fs.writeFileSync(path.join(directory,file),JSON.stringify(value,null,2));
const progress=value=>{save('progress.json',{at:new Date().toISOString(),...value});console.log(JSON.stringify(value));};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const get=async url=>{const r=await fetch(url,{signal:AbortSignal.timeout(5000)});if(!r.ok)throw new Error(`HTTP ${r.status}`);return r.json();};
const post=async(url,body,signal)=>{const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});if(!r.ok)throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0,180)}`);return r.json();};
function telemetry(){
    let gpu=null;try{gpu=execFileSync('nvidia-smi',['--query-gpu=memory.used,memory.free','--format=csv,noheader,nounits'],{encoding:'utf8',timeout:4000,windowsHide:true}).trim();}catch{}
    return {at:new Date().toISOString(),freeRamMiB:os.freemem()/1048576,nodeRssMiB:process.memoryUsage().rss/1048576,gpuUsedFreeMiB:gpu};
}
async function services(){
    const result={telemetry:telemetry()};
    for(const [name,url]of Object.entries({soma:'http://127.0.0.1:3001/health',max:'http://127.0.0.1:3100/health',qwen:'http://127.0.0.1:8084/health'}))try{const j=await get(url);result[name]={reachable:true,status:j.status||j.ok};}catch{result[name]={reachable:false};}
    try{result.ollama=(await get('http://127.0.0.1:11434/api/ps')).models.map(m=>({model:m.name,digest:m.digest,context:m.context_length}));}catch{}
    return result;
}
const messages=c=>[{role:'system',content:protocol.systemPrompt},{role:'user',content:evaluationPrompt(c)}];
const optionsFor=c=>({seed:protocol.seed,temperature:c.kind==='audit'?.1:.35,maxTokens:c.kind==='audit'?900:800});

const candidates=resumeDirectory?JSON.parse(fs.readFileSync(path.join(directory,'model-key.json'))):[
    {id:'max-coder',model:'max-coder:v3',transport:'resident_ollama',kind:'configured_current_baseline'},
    {id:'gemma-cloud',model:'gemma4:31b-cloud',transport:'hosted_ollama',kind:'configured_editorial_baseline'},
    {id:'aurora-keeper',model:'soma-aurora-keeper:latest',transport:'isolated_cpu_gguf',kind:'registered_native_aurora',aliases:['soma-aurora:latest','soma-aurora-q4:latest']},
    {id:'aurora-v2',model:'soma-aurora:v2',transport:'isolated_cpu_gguf',kind:'registered_native_aurora'},
];
// Labels are assigned randomly and never passed with model identities to graders.
if(!resumeDirectory)for(const c of candidates)c.blindId='sample-'+randomUUID().slice(0,8);
if(!resumeDirectory)save('protocol.json',{...protocol,protocolSha256:sha256(fs.readFileSync(protocolFile)),runId,
    design:'Same prompt, synthetic facts, sampling settings and output budget. Native GGUF CPU execution bypasses Ollama role prompts intentionally to compare weight behavior. Deployed prompt/workflow quality is a separate test.',
    grading:'Identity-blinded hosted grader for every output; optional distinct registered remote grader. Local critic loading/inference is excluded after the recorded RAM incident.',
    limitations:['Seven cases and one seed per model; results are exploratory.','CPU and GPU/hosted latency are not directly comparable.','Hosted grader shares the hosted candidate base; independent cross-checks require a verified available remote provider.','No raw adapter was served; export-to-adapter lineage remains unverified.']});
if(!resumeDirectory)save('model-key.json',candidates);
const before=resumeDirectory?JSON.parse(fs.readFileSync(path.join(directory,'services-before.json'))):await services();if(!resumeDirectory)save('services-before.json',before);
const results=resumeDirectory?JSON.parse(fs.readFileSync(path.join(directory,'outputs.json'))):[];
const errors=resumeDirectory?JSON.parse(fs.readFileSync(path.join(directory,'generation-errors.json'))):[];
const lifecycle=resumeDirectory?JSON.parse(fs.readFileSync(path.join(directory,'runner-lifecycle.json'))):[];let ownedRunner=null;
const binary=process.env.SOMA_LLAMA_SERVER_EXE||'C:\\Users\\owner\\Documents\\Soma\\Runtimes\\llama.cpp\\b10734\\bin\\llama-server.exe';

async function invokeOllama(candidate,c,signal){
    const o=optionsFor(c),cloud=candidate.transport==='hosted_ollama';
    if(!cloud){const resident=(await get('http://127.0.0.1:11434/api/ps')).models.find(m=>m.name===candidate.model);
        if(!resident)throw new Error('Baseline is not resident; refusing an evaluation-triggered reload or eviction');}
    const j=await post('http://127.0.0.1:11434/api/chat',{model:candidate.model,messages:messages(c),stream:false,format:'json',think:false,keep_alive:'2m',
        options:{seed:o.seed,temperature:o.temperature,num_predict:o.maxTokens,...(!cloud?{num_ctx:8192}:{})}},signal);
    if(j.error||j.done!==true||!j.message?.content)throw new Error('Incomplete Ollama response');
    return {raw:j.message.content,servedModel:j.model,finishReason:j.done_reason,usage:{inputTokens:j.prompt_eval_count,outputTokens:j.eval_count},
        inferenceNs:j.eval_duration,promptNs:j.prompt_eval_duration,loadNs:j.load_duration};
}
async function invokeCpu(candidate,c,endpoint,signal){
    const o=optionsFor(c),j=await post(endpoint+'/v1/chat/completions',{messages:messages(c),stream:false,temperature:o.temperature,seed:o.seed,
        max_tokens:o.maxTokens,response_format:{type:'json_object'},chat_template_kwargs:{enable_thinking:false}},signal);
    if(!j.choices?.[0]?.message?.content)throw new Error('CPU model returned no visible content');
    return {raw:j.choices[0].message.content,servedModel:j.model,finishReason:j.choices[0].finish_reason,usage:j.usage,timings:j.timings};
}
async function recordOutput(candidate,c,invoke){
    const started=performance.now(),resourceBefore=telemetry();progress({phase:'generating',candidate:candidate.id,caseId:c.id});
    let row;
    try{
        const result=await invoke();row={candidateId:candidate.id,blindId:candidate.blindId,caseId:c.id,transport:candidate.transport,
            success:true,...result,latencyMs:performance.now()-started,objective:objectiveChecks(c,result.raw,result),resourceBefore,resourceAfter:telemetry()};
    }catch(error){row={candidateId:candidate.id,blindId:candidate.blindId,caseId:c.id,success:false,error:error.message,latencyMs:performance.now()-started,resourceBefore,resourceAfter:telemetry()};errors.push({candidate:candidate.id,caseId:c.id,error:error.message});}
    results.push(row);save(candidate.id+'--'+c.id+'.json',row);save('outputs.json',results);
    progress({phase:'generated',candidate:candidate.id,caseId:c.id,success:row.success,words:row.objective?.wordCount,json:row.objective?.jsonValid,truncated:row.objective?.truncated,latencyMs:Math.round(row.latencyMs),error:row.error});
}
async function unusedPort(){const s=net.createServer();await new Promise((resolve,reject)=>s.once('error',reject).listen(0,'127.0.0.1',resolve));const p=s.address().port;await new Promise(resolve=>s.close(resolve));return p;}
async function stopOwnedRunner(){
    const child=ownedRunner;if(!child)return;ownedRunner=null;
    if(child.exitCode===null){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),sleep(5000)]);if(child.exitCode===null)child.kill('SIGKILL');}
    lifecycle.push({event:'stopped_owned_cpu_runner',pid:child.pid,at:new Date().toISOString(),exitCode:child.exitCode});save('runner-lifecycle.json',lifecycle);
}
process.once('SIGINT',()=>{stopOwnedRunner().finally(()=>process.exit(130));});
process.once('SIGTERM',()=>{stopOwnedRunner().finally(()=>process.exit(143));});

try{
    for(const candidate of resumeDirectory?[]:candidates){
        if(candidate.transport!=='isolated_cpu_gguf'){
            for(const c of protocol.cases){
                const cloud=candidate.transport==='hosted_ollama';
                await recordOutput(candidate,c,()=>scheduler.schedule({resource:cloud?'cloud:aurora-comparison':'gpu:local-models',priority:'human',source:'aurora_writing_comparison',model:candidate.model,timeoutMs:180000},
                    admission=>cloud?invokeOllama(candidate,c,admission.signal):withStandardModelResources(s=>invokeOllama(candidate,c,s),{signal:admission.signal,timeoutMs:180000})));
            }
            continue;
        }
        const show=await post('http://127.0.0.1:11434/api/show',{model:candidate.model},AbortSignal.timeout(5000));
        const weight=show.modelfile?.match(/^FROM\s+(.+)$/m)?.[1]?.replace(/^"|"$/g,'');
        if(!weight||!fs.existsSync(weight)){errors.push({candidate:candidate.id,error:'Registered weight artifact unavailable'});continue;}
        const header=inspectGgufHeader(weight),required=header.sizeBytes+2.5*1073741824;
        if(os.freemem()<required){errors.push({candidate:candidate.id,error:'Insufficient free RAM for CPU weights plus 2.5 GiB reserve',freeRam:os.freemem(),required});continue;}
        candidate.weightPath=weight;candidate.weightIdentity=path.basename(weight);candidate.header=header;candidate.registeredSystemHash=sha256(show.system||'');save('model-key.json',candidates);
        try{
            await withStandardModelResources(async signal=>{
                const port=await unusedPort(),endpoint=`http://127.0.0.1:${port}`;
                const args=['-m',weight,'--host','127.0.0.1','--port',String(port),'--device','none','-ngl','0','--no-op-offload','--fit','off','-c','4096','--threads','4','--threads-batch','4','--parallel','1','--batch-size','256','--ubatch-size','128','--no-webui'];
                const child=spawn(binary,args,{cwd:path.dirname(binary),windowsHide:true,stdio:['ignore','pipe','pipe']});ownedRunner=child;
                registerModelResourceChild(child.pid);
                const append=(name,chunk)=>fs.appendFileSync(path.join(directory,name),chunk);
                child.stdout.on('data',chunk=>append(candidate.id+'-server.stdout.log',chunk));child.stderr.on('data',chunk=>append(candidate.id+'-server.stderr.log',chunk));
                child.once('error',error=>errors.push({candidate:candidate.id,error:error.message}));
                lifecycle.push({event:'started_isolated_cpu_runner',candidate:candidate.id,pid:child.pid,executable:binary,args,at:new Date().toISOString()});save('runner-lifecycle.json',lifecycle);
                progress({phase:'loading_cpu',candidate:candidate.id,pid:child.pid,freeRamMiB:Math.round(os.freemem()/1048576)});
                try{
                    let ready=false;
                    for(let count=0;count<90;count++){
                        if(signal.aborted)throw signal.reason;if(child.exitCode!==null)throw new Error('Owned CPU runner exited during loading');
                        try{const j=await get(endpoint+'/health');if(j.status==='ok'){ready=true;break;}}catch{}await sleep(500);
                    }
                    if(!ready)throw new Error('Owned CPU runner did not become ready');
                    candidate.actualServingMetadata=await get(endpoint+'/v1/models');save('model-key.json',candidates);
                    for(const c of protocol.cases){
                        if(os.freemem()<1.5*1073741824)throw new Error('RAM reserve reached; stopping only the owned CPU runner');
                        await recordOutput(candidate,c,()=>scheduler.schedule({resource:'cpu:aurora-comparison',priority:'human',source:'aurora_writing_comparison',model:candidate.model,timeoutMs:180000,signal},
                            admission=>invokeCpu(candidate,c,endpoint,admission.signal)));
                    }
                }finally{await stopOwnedRunner();}
            },{timeoutMs:18*60_000});
        }catch(error){errors.push({candidate:candidate.id,error:error.message});await stopOwnedRunner();}
    }
}finally{await stopOwnedRunner();save('generation-errors.json',errors);if(!resumeDirectory)save('services-after-generation.json',await services());}

const grades=resumeDirectory?JSON.parse(fs.readFileSync(path.join(directory,'grades.json'))):[];
const rubricVersion=2;
const terminalJudgeFailures=new Map();
if(grades.some(g=>g.judge==='independent_hosted'&&/HTTP 410/.test(g.error||'')))terminalJudgeFailures.set('independent_hosted','Registered remote GLM returned HTTP 410 retired; no repeated calls authorized.');
const independentHostedModel='glm-5.1:cloud';
const independentTag=(await get('http://127.0.0.1:11434/api/tags')).models.find(m=>m.name===independentHostedModel&&m.remote_host);
if(!independentTag)terminalJudgeFailures.set('independent_hosted','No registered remote independent grader; local loading is not authorized.');
save('grading-amendment.json',{at:new Date().toISOString(),reason:'Local 27B grading stopped after RAM pressure. Use an existing registered remote grader for all completed outputs; preserve failed attempts and the original task protocol.',
    independentModel:independentHostedModel,remoteHost:independentTag?.remote_host||null,providerUnavailable:terminalJudgeFailures.get('independent_hosted')||null,allCompletedOutputs:true,initialLocalCriticNotCountedAsSuccessful:true});
async function grade(row,judge){
    if(!['hosted','independent_hosted'].includes(judge))throw new Error('Only explicitly configured hosted graders are authorized');
    if(terminalJudgeFailures.has(judge))return;
    if(grades.some(g=>g.blindId===row.blindId&&g.caseId===row.caseId&&g.judge===judge&&g.valid&&g.rubricVersion===rubricVersion))return;
    const c=protocol.cases.find(c=>c.id===row.caseId),payload={candidateContract:protocol.systemPrompt,case:c,candidateOutput:row.raw};
    const attemptOffset=fs.readdirSync(directory).filter(file=>file.startsWith(`grade-${row.blindId}-${row.caseId}-${judge}-`)).length;
    let result;
    for(let attempt=0;attempt<2;attempt++){
        const start=performance.now();
        try{
            const body=JSON.stringify({...payload,...(attempt?{correction:'Your previous grade had invalid JSON, scores or quotations. Use exact literal substrings and all required fields. Keep the report concise.'}:{})});
            let j,raw;
            if(judge==='hosted'||judge==='independent_hosted'){
                const graderModel=judge==='hosted'?'gemma4:31b-cloud':independentHostedModel;
                j=await scheduler.schedule({resource:'cloud:aurora-comparison-judge',priority:'human',source:'aurora_blind_grader',model:'gemma4:31b-cloud',timeoutMs:90000},
                    admission=>post('http://127.0.0.1:11434/api/chat',{model:graderModel,stream:false,format:'json',think:false,messages:[{role:'system',content:GRADER_SYSTEM},{role:'user',content:body}],options:{temperature:.1,num_predict:900,seed:protocol.seed}},admission.signal));
                raw=j.message?.content;
            }else{
                j=await scheduler.schedule({resource:'gpu:local-models',priority:'human',source:'aurora_independent_blind_grader',model:'existing-qwen-27b',timeoutMs:150000},
                    admission=>withStandardModelResources(s=>post('http://127.0.0.1:8084/v1/chat/completions',{stream:false,messages:[{role:'system',content:GRADER_SYSTEM},{role:'user',content:body}],temperature:.1,max_tokens:700,seed:protocol.seed,response_format:{type:'json_object'},chat_template_kwargs:{enable_thinking:false}},s),{signal:admission.signal,timeoutMs:150000}));
                raw=j.choices?.[0]?.message?.content;
            }
            const validated=validateWritingGrade(c,raw,row.raw);
            result={blindId:row.blindId,caseId:row.caseId,judge,attempt,raw,...validated,rubricVersion,servedModel:j.model,latencyMs:performance.now()-start};
            save(`grade-${row.blindId}-${row.caseId}-${judge}-${attemptOffset+attempt}.json`,result);
            if(validated.valid)break;
        }catch(error){result={blindId:row.blindId,caseId:row.caseId,judge,attempt,valid:false,rubricVersion,error:error.message,latencyMs:performance.now()-start};save(`grade-${row.blindId}-${row.caseId}-${judge}-${attemptOffset+attempt}.json`,result);if(/HTTP (?:401|402|403|404|410)|DEEPSEEK_ACCOUNT_UNAVAILABLE/.test(error.message)){terminalJudgeFailures.set(judge,error.message);break;}}
    }
    const old=grades.findIndex(g=>g.blindId===row.blindId&&g.caseId===row.caseId&&g.judge===judge);if(old>=0)grades[old]=result;else grades.push(result);save('grades.json',grades);
    progress({phase:'graded',blindId:row.blindId,caseId:row.caseId,judge,valid:result.valid,score:result.normalizedScore,error:result.error});
}
// Randomize grading order. Candidate identity and inference transport never enter grader prompts.
const shuffled=results.filter(r=>r.success).map(row=>({row,key:randomUUID()})).sort((a,b)=>a.key.localeCompare(b.key)).map(x=>x.row);
for(const row of shuffled)await grade(row,'hosted');
for(const row of shuffled)await grade(row,'independent_hosted');

const mean=values=>values.length?values.reduce((a,b)=>a+b,0)/values.length:null;
const summary=candidates.map(candidate=>{
    const output=results.filter(r=>r.candidateId===candidate.id),g=grades.filter(g=>g.blindId===candidate.blindId&&g.valid&&g.rubricVersion===rubricVersion);
    return {id:candidate.id,model:candidate.model,transport:candidate.transport,completed:output.filter(r=>r.success).length,totalCases:protocol.cases.length,
        jsonValid:output.filter(r=>r.objective?.jsonValid).length,lengthValid:output.filter(r=>r.objective?.lengthValid).length,
        truncated:output.filter(r=>r.objective?.truncated).length,unsupportedCompletions:output.filter(r=>r.objective?.unsupportedCompletion).length,
        hostedScore:mean(g.filter(g=>g.judge==='hosted').map(g=>g.normalizedScore)),hostedGrades:g.filter(g=>g.judge==='hosted').length,
        independentScore:mean(g.filter(g=>g.judge==='independent_hosted').map(g=>g.normalizedScore)),independentGrades:g.filter(g=>g.judge==='independent_hosted').length,
        goldRecall:mean(g.filter(g=>g.goldRecall!==null).map(g=>g.goldRecall)),
        latencyMsMean:mean(output.filter(r=>r.success).map(r=>r.latencyMs)),
        caseResults:output.map(o=>({caseId:o.caseId,success:o.success,objective:o.objective,grades:g.filter(g=>g.caseId===o.caseId).map(g=>({judge:g.judge,score:g.normalizedScore,goldRecall:g.goldRecall,summary:g.grade.summary,violations:g.grade.violations}))}))};
});
const after=await services();save('services-after.json',after);
const report={createdAt:new Date().toISOString(),runId,directory,protocolSha256:sha256(fs.readFileSync(protocolFile)),candidates:summary,generationErrors:errors,
    gradesValid:grades.filter(g=>g.valid).length,gradesAttempted:grades.length,servicesBefore:before,servicesAfter:after,
    noModelEvictionRequested:true,watchdogUnloadedAuxiliaryModelDuringLocalGrading:fs.existsSync(path.join(directory,'resource-interruption.json')),productionRegistryModified:false,adaptersTrained:0,newSagaChapters:0,publicPosts:0,
    status:'comparison_complete_with_recorded_limits',limitations:JSON.parse(fs.readFileSync(path.join(directory,'protocol.json'))).limitations};
save('report.json',report);
const table=['# Aurora controlled writing comparison','',`Run ${runId}. Seven synthetic tasks; one seed. No training, saga generation, publication or production routing changes.`,'',
    '| Model | Completed | Valid JSON | Within length | Hosted grade /100 | Independent subset /100 | Mean request seconds |',
    '|---|---:|---:|---:|---:|---:|---:|',...summary.map(c=>`| ${c.model} | ${c.completed}/${c.totalCases} | ${c.jsonValid} | ${c.lengthValid} | ${c.hostedScore===null?'unavailable':(c.hostedScore*100).toFixed(1)} (${c.hostedGrades} grades) | ${c.independentScore===null?'unavailable':(c.independentScore*100).toFixed(1)} (${c.independentGrades} grades) | ${c.latencyMsMean===null?'unavailable':(c.latencyMsMean/1000).toFixed(1)} (${c.transport}) |`),'',
    'Scores are model judgments with literal evidence validation, not human ratings or calibrated probabilities. The Gemma grader shares a base with the hosted candidate; independent grading is unavailable in this run. The registered remote GLM endpoint returned HTTP 410 retired. The initial local Qwen grading attempt was stopped after RAM pressure; the watchdog unloaded an auxiliary llama3.2:1b model. First-pass grader reports that confused the writer and grader schemas were superseded under rubric v2; their raw files remain. CPU timing cannot be compared directly with GPU/hosted timing. Registered aliases were deduplicated by their actual FROM weight blob; no raw adapter-serving capability is claimed.','',
    'Full outputs, objective checks, failed attempts, blinded grades, server logs, model identity key and resource/service snapshots are retained beside this file. A separate editorial assessment should inspect actual examples before choosing model roles or recommending training.','',
    ...summary.flatMap(c=>[`## ${c.model}`,'',...c.caseResults.map(r=>`- ${r.caseId}: ${r.success?'completed':'failed'}; ${r.grades.map(g=>`${g.judge}: ${(g.score*100).toFixed(1)}/100 — ${g.summary}`).join(' | ')}`),'']),
    '## Limits','',...report.limitations.map(x=>'- '+x),'',...errors.map(e=>'- Recorded execution issue: '+JSON.stringify(e)),''];
fs.writeFileSync(path.join(directory,'REPORT.md'),table.join('\n'));
save('file-manifest.json',fs.readdirSync(directory).filter(f=>f!=='file-manifest.json').sort().map(file=>({file,sha256:sha256(fs.readFileSync(path.join(directory,file)))})));
fs.writeFileSync('data/aurora-routing/evaluations/latest-comparison.json',JSON.stringify({runId,directory,report:path.join(directory,'report.json'),createdAt:report.createdAt},null,2));
progress({phase:'complete',runId,directory,candidates:summary.map(({caseResults,...c})=>c),generationErrors:errors.length});
