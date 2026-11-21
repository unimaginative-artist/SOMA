import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { classifyAuroraIntent, normalizeIntent } from './IntentSchema.js';
import { loadAuroraRegistry, selectAuroraSpecialist, specialistSupports } from './SpecialistRegistry.js';
import { validateAuroraResponse } from './ResponseValidator.js';
import { auroraRoutingEnabled, policyPrecheck, validatedSystem1Hint } from './PolicyPreRouter.js';
import { WorkflowSession } from './WorkflowSession.js';
import { renderAuroraReply } from './ReplyAuthority.js';

const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const scopedData = (value, principal) => {
    if (!value || typeof value !== 'object') return true;
    if (Array.isArray(value)) return value.every(v=>scopedData(v,principal));
    for(const [key,item] of Object.entries(value)) {
        if ((key==='userId'&&item!==principal.userId)||(key==='tenantId'&&item!==principal.tenantId)) return false;
        if (['scopeId','principal','authorization','actor','organizationId','ownerId','memoryScope','accountId','authorityTier','modelProvider','localModel','profileId','executionLedger','signal'].includes(key)) return false;
        if (item&&typeof item==='object'&&!scopedData(item,principal)) return false;
    }
    return true;
};
export async function boundedAuroraCall(fn, { signal, timeoutMs }) {
    const controller = new AbortController(); let timer, rejectAbort;
    const abort = () => {rejectAbort?.(Object.assign(new Error('Aurora request cancelled'),{code:'AURORA_CANCELLED'}));controller.abort(signal?.reason);};
    if(signal?.aborted) throw Object.assign(new Error('Aurora request cancelled'),{code:'AURORA_CANCELLED'});
    try {
        return await Promise.race([Promise.resolve().then(()=>fn(controller.signal)),new Promise((_,reject)=>{
            rejectAbort=reject;signal?.addEventListener('abort',abort,{once:true});
            timer=setTimeout(()=>{const error=Object.assign(new Error('Aurora request timed out'),{code:'AURORA_TIMEOUT'});reject(error);controller.abort(error);},timeoutMs);
        })]);
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}

export class AuroraHierarchicalRouter {
    constructor({ registry=loadAuroraRegistry(), infer, tools, logFile=path.resolve('data/aurora-routing/routes.jsonl'), availability=async()=>true,
        adapterLoader=null, responseValidator=validateAuroraResponse, semanticReviewer=null, system1Bridge=null,
        system1TimeoutMs=75, artifactRoot=path.join(path.dirname(logFile),'workflows') }={}) {
        this.registry=registry;this.infer=infer;this.tools=tools;this.logFile=logFile;this.availability=availability;
        this.adapterLoader=adapterLoader;this.validator=responseValidator;
        this.semanticReviewer=semanticReviewer;
        this.system1Bridge=system1Bridge;this.system1TimeoutMs=system1TimeoutMs;this.artifactRoot=artifactRoot;
    }
    preview(message,options={}) {
        const intent=options.intent?normalizeIntent(options.intent):classifyAuroraIntent(message,options);
        const decision=selectAuroraSpecialist(this.registry,intent,options);
        return {intent:{...intent,candidateSpecialists:decision.candidates.map(c=>c.id)},...decision,selected:decision.selected?.id||null};
    }
    log(value) {
        // No prompt, model prose, tool arguments, identity strings, secrets or source text.
        const safeIntent={...value.intent,object:/^[a-z_]{1,40}$/.test(value.intent.object)?value.intent.object:'custom_object',
            constraints:Object.fromEntries(Object.entries(value.intent.constraints||{}).map(([k,v])=>[k,{valueHash:digest(v)}]))};
        delete safeIntent.clarification;
        const entry={requestId:value.requestId,intent:safeIntent,domain:safeIntent.domain,operation:safeIntent.operation,selectedSpecialist:value.selectedSpecialist,
            confidence:value.confidence,fallbackUsed:Boolean(value.fallbackUsed),toolsAllowed:value.toolsAllowed||[],
            contextSources:value.contextSources||[],createdAt:new Date().toISOString(),status:value.status,
            allowedTools:value.toolsAllowed||[],system1:value.system1||null,workflow:value.workflow||null,
            fallbackReason:value.fallbackReason||null,correctionUsed:value.correctionUsed===true,latencyMs:value.latencyMs,validationIssues:value.validationIssues||[]};
        fs.mkdirSync(path.dirname(this.logFile),{recursive:true});fs.appendFileSync(this.logFile,JSON.stringify(entry)+'\n');
    }
    async handle({ message, intent:providedIntent, constraints, principal, sources=[], specialistId, allowExperimental=false,
        allowedTools=[], signal, timeoutMs, allowCloud=true, requestId=randomUUID() }={}) {
        const start=Date.now(),receipts=[],unavailable=new Set([...this.registry.values()].filter(s=>!allowCloud&&/:cloud$|-cloud$/.test(s.model||'')).map(s=>s.id));
        if(!principal?.authenticated||!principal.userId||!principal.tenantId) throw new Error('Trusted authenticated principal required');
        let intent=providedIntent?normalizeIntent(providedIntent):classifyAuroraIntent(message,{constraints});
        const workflow=new WorkflowSession({requestId,intent,principal,artifactRoot:this.artifactRoot});
        const log={requestId,intent,confidence:intent.confidence,toolsAllowed:[],contextSources:[],selectedSpecialist:null};
        const finish=(value,status,issues=[])=>{workflow.step(status);this.log({...log,status,workflow:{type:workflow.type,events:workflow.events},latencyMs:Date.now()-start,validationIssues:issues});return {...value,requestId,workflow:workflow.snapshot(),
            intent,selectedSpecialist:log.selectedSpecialist,fallbackUsed:Boolean(log.fallbackUsed),receipts:receipts.map(r=>({
                id:r.id,requestId:r.requestId,tool:r.tool,ok:r.ok===true,
                principal:{userId:principal.userId,tenantId:principal.tenantId},
                effects:Object.fromEntries(Object.entries(r.effects||{}).filter(([,v])=>v===true)),
                ...(r.error?{error:r.error}:{}),
                ...(r.startedAt?{startedAt:r.startedAt,endedAt:r.endedAt,authorization:r.authorization,resultSummary:r.resultSummary,
                    validatedArgumentHash:r.validatedArgumentHash,artifacts:r.artifacts||[]}:{}),
                ...(r.verification?{verification:Object.fromEntries(Object.entries(r.verification).filter(([k])=>['beforeHash','afterHash','eventId','outputHash','testsRun','exitCode'].includes(k)))}:{}),
            }))};};
        const failure=(code)=>finish({success:false,text:receipts.some(r=>r.ok&&r.effects?.file_changed)
            ?`A file change was verified, but the workflow failed (${code}). The task is not complete.`
            :`I could not verify this request (${code}). No completion is being reported.`,error:code},'failed',[code]);
        if(!auroraRoutingEnabled())return failure('AURORA_ROUTING_DISABLED');
        const policyIssue=policyPrecheck({principal,message,sources});if(policyIssue)return failure(policyIssue);
        workflow.step('policy_checked');
        if(timeoutMs!==undefined&&(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>480000))return failure('invalid_timeout');
        if(typeof message!=='string'||!message.trim()||message.length>350000) return failure('invalid_request');
        if(this.system1Bridge&&process.env.SOMA_AURORA_SYSTEM1!=='false'){
            try{
                const hint=validatedSystem1Hint(await boundedAuroraCall(()=>this.system1Bridge.classifyTurn(message.split(/\n\s*\n|:\s+/)[0].slice(0,2000),{channel:'private',runningHistory:[]}),
                    {signal,timeoutMs:this.system1TimeoutMs}));
                if(hint){log.system1=hint;
                    if(!hint.isSafe&&hint.safetyConfidence>=.85)return failure('system1_safety_review_required');
                    if(!providedIntent&&intent.confidence<.6&&hint.confidence>=.85&&hint.lane!=='fast_social'){
                        intent=normalizeIntent({...intent,operation:'ask_clarification',confidence:.72,clarification:'Do you want an explanation, an edit, a search, or an authorized action?'});log.intent=intent;
                    }
                }
            }catch(error){if(signal?.aborted)return failure('request_cancelled');log.system1={status:'unavailable_or_invalid'};}
        }
        workflow.step('intent_classified');
        log.intent=intent;log.confidence=intent.confidence;
        if(intent.operation==='ask_clarification'){workflow.type='ambiguous_request';return finish({success:false,needsClarification:true,text:intent.clarification||'What outcome would you like?'},'clarification');}
        if(intent.operation==='request_human_help')return finish({success:false,needsHumanHelp:true,text:'Human help is needed. No operator has been contacted; please involve your operator.'},'human_help_required');
        let requested;
        try{requested=selectAuroraSpecialist(this.registry,intent,{specialistId,allowExperimental,unavailable});}
        catch{return failure('invalid_specialist_selection');}
        intent={...intent,candidateSpecialists:requested.candidates.map(c=>c.id)};log.intent=intent;
        if(requested.action==='clarify') return finish({success:false,needsClarification:true,text:requested.question},'clarification');
        let selected=requested.selected;log.fallbackUsed=requested.fallbackUsed;log.fallbackReason=requested.reason;
        const deadline=start+(timeoutMs||selected.timeoutMs);
        const budget=()=>{const left=deadline-Date.now();if(left<1)throw Object.assign(new Error('Aurora request timed out'),{code:'AURORA_TIMEOUT'});return left;};
        const followFallback=()=>{
            let id=selected.fallback;
            while(id!==selected.id) {const next=this.registry.get(id);if(!next||unavailable.has(id))return false;
                if(next.status==='active'&&specialistSupports(next,intent)){selected=next;log.fallbackUsed=true;return true;}
                if(next.fallback===id)return false;id=next.fallback;}
            return false;
        };
        // At most two selected models per request. Cancellation never triggers another model.
        for(let attempt=0;attempt<2;attempt++) {
            log.selectedSpecialist=selected.id;
            workflow.step('specialist_selected');
            try {
                if(!specialistSupports(selected,intent)) return failure('unsupported_operation');
                if(!await boundedAuroraCall(()=>this.availability(selected),{signal,timeoutMs:budget()})) throw Object.assign(new Error('Specialist unavailable'),{code:'SPECIALIST_UNAVAILABLE'});
                if(selected.transport==='adapter') {
                    if(!this.adapterLoader) throw Object.assign(new Error('No adapter-aware serving backend'),{code:'ADAPTER_LOADING_UNAVAILABLE'});
                    await boundedAuroraCall(s=>this.adapterLoader(selected,{signal:s}),{signal,timeoutMs:budget()});
                }
                if(sources.some(s=>s.kind==='customer_data'&&!selected.mayAccessCustomerData||s.kind==='tenant_data'&&!selected.mayAccessTenantData||s.kind==='memory'&&!selected.mayAccessMemory)) return failure('specialist_context_permission_denied');
                for(const required of selected.requiredContext) if(!sources.some(s=>s.kind===required)){
                    if(required==='artifact')return finish({success:false,needsClarification:true,
                        text:'Please paste the chapter or scene you want me to work on, after your instruction.'},'clarification');
                    return failure(`context_required:${required}`);
                }
                if(intent.requiresMemory&&(!selected.mayAccessMemory||!principal.permissions?.memory)) return failure('memory_permission_denied');
                const toolsAllowed=selected.allowedTools.filter(t=>allowedTools.includes(t));
                if(workflow.type==='code_change'){
                    if(principal.permissions?.confirmationRequired&&!principal.permissions?.confirmed)return finish({success:false,needsConfirmation:true,text:'This file change requires confirmation under the host policy. No tools were executed.'},'confirmation_required');
                    if(!principal.permissions?.filesWrite)return failure('file_write_permission_denied');
                    if(!toolsAllowed.includes('aurora_run_focused_tests')||!principal.authorizedTestFiles?.length||!this.tools?.isAvailable?.('aurora_run_focused_tests'))return failure('focused_tests_not_authorized');
                    if(!this.tools.prepareFocusedTests)return failure('focused_test_pinning_unavailable');
                    this.tools.prepareFocusedTests(principal);
                }
                log.toolsAllowed=toolsAllowed;log.contextSources=sources.map(s=>digest([s.id,s.kind]));
                let currentSources=[...sources];
                const requiredTools=[...selected.requiredTools];
                if(intent.operation==='retrieve_memory')requiredTools.push('aurora_retrieve_memory');
                if(intent.operation==='save_memory')requiredTools.push('aurora_save_memory');
                const input={requestId,message,intent,sources:currentSources,toolsAllowed,receipts:[]};
                if(Math.ceil(JSON.stringify(input).length/3)+2048>selected.maxContextTokens) throw Object.assign(new Error('Context does not fit intact'),{code:'CONTEXT_TOO_LARGE'});
                let response=selected.transport==='service'?{operation:intent.operation,content:'',toolCalls:[{name:intent.operation==='retrieve_memory'?'aurora_retrieve_memory':'aurora_save_memory',args:{query:message}}]}:
                    await boundedAuroraCall(s=>this.infer(selected,input,{signal:s}),{signal,timeoutMs:budget()});
                if(typeof response==='string')response=JSON.parse(response.replace(/^```(?:json)?\s*|\s*```$/g,''));
                const proposed=response.toolCalls||[];
                if(!Array.isArray(proposed)||proposed.length>4) return failure('invalid_tool_proposal');
                if(workflow.type==='code_change'&&(!response.plan||typeof response.plan.summary!=='string'||response.plan.summary.length<12
                    ||!Array.isArray(response.plan.steps)||response.plan.steps.length<2||response.plan.steps.some(s=>typeof s!=='string'||s.length<8)))return failure('code_change_plan_required');
                if(workflow.type==='code_change')workflow.step('change_planned');
                for(const call of proposed) {
                    if(!intent.requiresTools||!toolsAllowed.includes(call.name)||!this.tools?.execute) return failure('tool_permission_denied');
                    if(!scopedData(call.args,principal))return failure('cross_scope_tool_arguments_denied');
                    if(['write_file','edit_file','modify_code'].includes(call.name)&&(!selected.mayModifyFiles||!principal.permissions?.filesWrite))return failure('file_write_permission_denied');
                    if((call.name==='aurora_save_memory')&&!principal.permissions?.memoryWrite)return failure('memory_write_permission_denied');
                    if(workflow.type==='code_change'&&call.name==='write_file'){
                        if(/\.test\.(?:mjs|cjs|js)$/.test(call.args.path||call.args.filePath||'')||principal.authorizedTestFiles.some(file=>path.resolve(file)===path.resolve(call.args.path||call.args.filePath||'')))return failure('focused_test_modification_denied');
                        if(!receipts.some(r=>r.tool==='read_file'&&r.ok&&path.resolve(r.validatedArguments?.path||r.validatedArguments?.filePath||'')===path.resolve(call.args.path||call.args.filePath||'')))return failure('code_inspection_required_before_write');
                    }
                    if(call.name==='aurora_run_focused_tests')return failure('focused_tests_are_host_scheduled');
                    let receipt;
                    const toolStartedAt=new Date().toISOString();
                    try {receipt=await boundedAuroraCall(s=>this.tools.execute(call.name,call.args,{requestId,principal,specialist:selected,signal:s,
                        originalMessage:message}),{signal,timeoutMs:budget()});}
                    catch(error) {receipts.push({id:randomUUID(),requestId,tool:call.name,principal:{userId:principal.userId,tenantId:principal.tenantId},ok:false,error:error.code||'TOOL_FAILED',
                        startedAt:toolStartedAt,endedAt:new Date().toISOString(),validatedArgumentHash:digest(call.args),authorization:{allowed:null},resultSummary:'Tool did not return a verified successful result'});return failure(error.code||'tool_execution_failed');}
                    if(!receipt||receipt.requestId!==requestId||receipt.tool!==call.name||receipt.principal?.userId!==principal.userId||receipt.principal?.tenantId!==principal.tenantId)return failure('untrusted_tool_receipt');
                    receipts.push(receipt);
                    workflow.step(receipt.effects?.file_changed?'file_diff_verified':receipt.tool==='read_file'?'files_inspected':'tool_receipt_verified');
                    if(!receipt.ok||!scopedData(receipt.result,principal))return failure('failed_or_cross_scope_tool_result');
                    for(const source of receipt.sources||[]) {
                        if(source.userId!==principal.userId||source.tenantId!==principal.tenantId)return failure('tool_source_scope_denied');
                        if(!['artifact','approved_artifact','reference','memory','customer_data','tenant_data'].includes(source.kind)
                            ||source.kind==='memory'&&!selected.mayAccessMemory||source.kind==='customer_data'&&!selected.mayAccessCustomerData||source.kind==='tenant_data'&&!selected.mayAccessTenantData)return failure('tool_source_permission_denied');
                        currentSources.push(source);
                    }
                }
                if(workflow.type==='code_change'&&receipts.some(r=>r.effects?.file_changed)){
                    let receipt;const testStartedAt=new Date().toISOString();
                    try{receipt=await boundedAuroraCall(s=>this.tools.execute('aurora_run_focused_tests',{files:principal.authorizedTestFiles},
                        {requestId,principal,specialist:selected,signal:s,originalMessage:message}),{signal,timeoutMs:budget()});}
                    catch(error){receipts.push({id:randomUUID(),requestId,tool:'aurora_run_focused_tests',principal:{userId:principal.userId,tenantId:principal.tenantId},ok:false,
                        startedAt:testStartedAt,endedAt:new Date().toISOString(),authorization:{allowed:null},resultSummary:'Focused tests did not return verified success',error:error.code||'FOCUSED_TEST_FAILED'});return failure(error.code||'focused_test_execution_failed');}
                    if(receipt.requestId!==requestId||receipt.principal?.userId!==principal.userId||receipt.principal?.tenantId!==principal.tenantId)return failure('untrusted_test_receipt');
                    receipts.push(receipt);if(!receipt.ok||!receipt.effects?.test_passed)return failure('focused_tests_failed');
                    workflow.step('focused_tests_verified');requiredTools.push('aurora_run_focused_tests');
                }
                if(selected.transport==='service') {
                    const r=receipts.at(-1);response={operation:intent.operation,content:r?.result?.summary||'No approved matching memories were found.',
                        claims:r?.effects?.memory_saved?[{kind:'memory_saved',receiptId:r.id}]:[]};
                } else if(proposed.length) {
                    response=await boundedAuroraCall(s=>this.infer(selected,{...input,sources:currentSources,toolsAllowed:[],receipts}, {signal:s}),{signal,timeoutMs:budget()});
                    if(typeof response==='string')response=JSON.parse(response);
                    if(response.toolCalls?.length)return failure('recursive_tool_proposal_denied');
                }
                let validation=this.validator({response,intent,specialist:selected,receipts,sources:currentSources,principal,requiredTools,requestId});
                if(!validation.valid&&!log.correctionUsed&&selected.transport!=='service') {
                    log.correctionUsed=true;
                    let corrected=await boundedAuroraCall(s=>this.infer(selected,{...input,sources:currentSources,toolsAllowed:[],receipts,
                        correction:{issues:validation.issues,previousResponse:response,
                            instruction:'Correct only the response. Do not execute or propose any additional tool, invent receipts, or claim unperformed work. Returning revised prose is not modifying a file; omit unsupported execution claims. Keep actual failures transparent.'}},
                        {signal:s}),{signal,timeoutMs:budget()});
                    if(typeof corrected==='string')corrected=JSON.parse(corrected);
                    if(corrected.toolCalls?.length)return failure('correction_tool_proposal_denied');
                    response=corrected;
                    validation=this.validator({response,intent,specialist:selected,receipts,sources:currentSources,principal,requiredTools,requestId});
                }
                if(!validation.valid) {
                    log.validationIssues=validation.issues;
                    if(!receipts.length&&attempt===0&&selected.fallback!==selected.id) {
                        unavailable.add(selected.id);log.fallbackReason='response_validation_failed';if(followFallback())continue;
                    }
                    return finish({success:false,text:'The proposed response failed validation. No completion is being reported.',error:'RESPONSE_VALIDATION_FAILED',validation},'rejected',validation.issues);
                }
                if(this.semanticReviewer&&selected.transport!=='service'){
                    const reviewCandidate=()=>boundedAuroraCall(s=>this.semanticReviewer({requestId,message,response,intent,specialist:selected,sources:currentSources,signal:s,allowCloud}),{signal,timeoutMs:budget()});
                    const evidenceGrounded=review=>Array.isArray(review?.evidence)&&review.evidence.length>0&&review.evidence.every(e=>
                        typeof e.quote==='string'&&e.quote.length>=8&&(response.content.includes(e.quote)||currentSources.some(source=>source.text.includes(e.quote))));
                    const passes=review=>review?.passed===true&&['operationMatches','constraintsFollowed','factsGrounded'].every(k=>review[k]===true);
                    let review=await reviewCandidate(),grounded=evidenceGrounded(review);
                    if(grounded&&!passes(review)&&!log.correctionUsed){
                        log.correctionUsed=true;workflow.step('editorial_correction_requested');
                        let corrected=await boundedAuroraCall(s=>this.infer(selected,{...input,sources:currentSources,toolsAllowed:[],receipts,
                            correction:{issues:['semantic_review_failed'],review,previousResponse:response,
                                instruction:'Revise the response to address the grounded editorial critique. Preserve all source facts. Do not propose tools, invent receipts or execute anything.'}},
                            {signal:s}),{signal,timeoutMs:budget()});
                        if(typeof corrected==='string')corrected=JSON.parse(corrected);
                        if(corrected.toolCalls?.length)return failure('correction_tool_proposal_denied');
                        response=corrected;validation=this.validator({response,intent,specialist:selected,receipts,sources:currentSources,principal,requiredTools,requestId});
                        if(!validation.valid)return finish({success:false,text:'The revised response failed validation. No completion is being reported.',error:'RESPONSE_VALIDATION_FAILED',validation},'rejected',validation.issues);
                        review=await reviewCandidate();grounded=evidenceGrounded(review);
                    }
                    if(!grounded||!passes(review))
                        return finish({success:false,text:'The review step did not validate the proposed response.',error:'SEMANTIC_REVIEW_FAILED',validation:{...validation,valid:false,structuralValid:validation.valid,
                            issues:[...validation.issues,'semantic_review_failed'],semantic:review}},'rejected',['semantic_review_failed']);
                    validation.semantic={passed:true,reviewerModel:review.model||'unreported',role:review.role||'reviewer'};
                } else validation.semantic={status:selected.transport==='service'?'authoritative_service_result':'not_run'};
                workflow.step('response_verified');workflow.report(response,intent);
                const provider=selected.transport==='service'?'scoped-memory-service':selected.transport==='adapter'?'adapter-backend'
                    :/:cloud$|-cloud$/.test(selected.model||'')?'ollama-cloud':'ollama-local';
                return finish({success:true,text:renderAuroraReply(response,intent),response,validation,model:selected.model,adapter:selected.adapter,provider},'validated');
            } catch(error) {
                if(signal?.aborted||error.code==='AURORA_CANCELLED')return failure('request_cancelled');
                if(error.code==='AURORA_TIMEOUT'||Date.now()>=deadline)return failure('AURORA_TIMEOUT');
                unavailable.add(selected.id);log.fallbackReason=error.code||'specialist_failure';
                if(receipts.length||attempt===1||!followFallback())return failure(error.code||'specialist_failure');
            }
        }
        return failure('fallback_exhausted');
    }
}
