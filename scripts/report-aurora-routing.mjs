import fs from 'node:fs';
import path from 'node:path';
import {createHash}from'node:crypto';
import 'dotenv/config';
import {ensureOperatorCredential}from'../server/loaders/operatorCredential.js';

const root=process.cwd(),out='data/aurora-routing';
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const changed=[
    'config/aurora-specialists.json',
    'core/aurora/GgufMetadata.js','core/aurora/InventoryEvidence.js','core/aurora/IntentSchema.js',
    'core/aurora/SpecialistRegistry.js','core/aurora/PolicyPreRouter.js','core/aurora/WorkflowSession.js',
    'core/aurora/HierarchicalRouter.js','core/aurora/ResponseValidator.js',
    'core/CognitiveRuntime.js','core/SomaBootstrapV2.js','core/ToolRegistry.js',
    'server/aurora/AuroraRuntime.js','server/routes/auroraRoutes.js','server/loaders/routes.js',
    'server/social/StoryEditorialInference.js',
    'scripts/inventory-aurora-routing.mjs','scripts/build-aurora-registry.mjs','scripts/benchmark-aurora-routing.mjs',
    'scripts/lib/aurora-contract-benchmark.mjs','scripts/evaluate-aurora-live.mjs','scripts/report-aurora-routing.mjs',
    'tests/fixtures/aurora-routing-cases.json','tests/aurora-specialist-router.test.mjs',
    'tests/chat-runtime-adapter.test.mjs','tests/story-editorial-inference.test.mjs','docs/AURORA_HIERARCHICAL_ROUTING.md',
].sort();
const regressionTests=[
    'aurora-specialist-router','cognitive-runtime','chat-runtime-adapter','cognitive-moe-router','inference-routing-policy',
    'execution-ground-truth','personal-continuity','security-boundary','agentic-execution-hardening',
    'story-editorial-restoration','story-editorial-inference','story-writing-workshop','story-book-lifecycle',
    'story-book-budget','social-quality-gate','bluesky-social-safety',
].map(name=>`tests/${name}.test.mjs`);
const inventory=read(out+'/inventory/inventory.json'),registry=read('config/aurora-specialists.json');
const contracts=read(out+'/benchmarks/contracts.json');
const liveReports=fs.readdirSync(out+'/benchmarks/live',{withFileTypes:true}).filter(e=>e.isDirectory())
    .map(e=>`${out}/benchmarks/live/${e.name}/report.json`).filter(file=>fs.existsSync(file))
    .map(file=>({file,data:read(file)})).sort((a,b)=>a.data.createdAt.localeCompare(b.data.createdAt));
const live=liveReports.at(-1);if(!live)throw new Error('Live evaluation evidence missing');
const testLog=fs.readFileSync(out+'/verification/tests.log','utf8');
const metric=name=>Number([...testLog.matchAll(new RegExp(`[ℹ#]\\s+${name}\\s+(\\d+)`,'g'))].at(-1)?.[1]);
const tests={tests:metric('tests'),pass:metric('pass'),fail:metric('fail'),cancelled:metric('cancelled'),skipped:metric('skipped'),command:`node --test ${regressionTests.join(' ')}`};
const syntax=fs.existsSync(out+'/verification/syntax.json')?read(out+'/verification/syntax.json'):null;
if(!tests.tests||tests.fail||tests.pass!==tests.tests)throw new Error('Passing regression evidence required');
let backendAuroraStatus=null,backendHealthStatus=null,system1={status:'unverified'};
try{
    const response=await fetch('http://127.0.0.1:3001/api/aurora/status',{headers:{'X-Operator-Token':ensureOperatorCredential()},signal:AbortSignal.timeout(3000)});backendAuroraStatus=response.status;
    backendHealthStatus=(await fetch('http://127.0.0.1:3001/health',{signal:AbortSignal.timeout(3000)})).status;
}catch{}
try{
    const r=await fetch(`http://${process.env.SOMA_SYSTEM1_HOST||'127.0.0.1'}:${process.env.SOMA_SYSTEM1_PORT||5055}/health`,{signal:AbortSignal.timeout(1000)});
    const h=await r.json();system1={status:r.ok?'online':'unavailable',http:r.status,model:h.model,backbone:h.backbone,device:h.device};
}catch{system1={status:'unavailable_at_report_time'};}
const legacy=fs.readFileSync('SOMA/aurora-story.json'),story=JSON.parse(legacy),control=read('SOMA/stories/editorial/control.json');
const restartReceipt=fs.existsSync(out+'/verification/restart.json')?read(out+'/verification/restart.json'):null;
const runtime={checkedAt:new Date().toISOString(),backendAuroraStatus,backendHealthStatus,sourceActivation:backendAuroraStatus===200?'endpoint_loaded':'pending_normal_backend_restart',
    restart:restartReceipt?{phase:restartReceipt.phase,previousBackendPid:restartReceipt.previousBackendPid,newBackendPid:restartReceipt.newBackendPid,verifiedAt:restartReceipt.verifiedAt}:null,
    system1,legacyHash:hash(legacy),legacyCount:Array.isArray(story)?story.length:(story.chapters||story.entries||[]).length,publicPostingPaused:control.publicPostingPaused};
fs.writeFileSync(out+'/verification/runtime-state.json',JSON.stringify(runtime,null,2));
const statuses=Object.fromEntries(['active','experimental','duplicate','obsolete'].map(status=>[status,registry.specialists.filter(s=>s.status===status).map(s=>s.id)]));
const receipt={createdAt:new Date().toISOString(),architecture:'hierarchical_specialist_router',trainedGatingNetwork:false,
    sourceRoot:root,changedFiles:changed,inspectedFiles:[...new Set([...inventory.sourcesInspected.map(s=>s.file),...changed,...regressionTests])].sort(),
    registryStatuses:statuses,tests,syntax,contractBenchmark:{file:out+'/benchmarks/contracts.json',metrics:contracts.metrics,modelQualityMeasured:false},
    liveEvaluation:{file:live.file,metrics:live.data.metrics,nativeSpecialists:live.data.nativeSpecialists},runtime,
    newAdaptersTrained:0,newModelsRegistered:0,canonicalChaptersGenerated:0,legacyChaptersGenerated:0,publicPostsSent:0,
    limits:['Native model/adaptor quality and export lineage remain unverified.','Source integration is not activation in an older running backend.','Legacy callers outside the new route retain their previous boundaries.']};
fs.writeFileSync(out+'/implementation-receipt.json',JSON.stringify(receipt,null,2));
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name).replaceAll('\\','/')]);
const artifacts=[...new Set([...walk(out),out+'/REPORT.md',out+'/file-manifest.json'])].sort();
const bullet=files=>files.map(file=>`- ${file}`).join('\n');
const liveLatency=live.data.results.map(r=>`${r.caseId}: ${Math.round(r.latencyMs)} ms`).join('; ');
const lines=[
    '# Aurora inventory, implementation and verification report','',
    `Generated ${receipt.createdAt}. Checkout: ${root}. The configured D: checkout was unavailable; the verified Desktop source was used.`, '',
    'The first deliverable was inventory/architecture, before runtime implementation or evaluation. No new model or adapter was trained, registered, merged or deleted. No neural gate was created. This is a hierarchical intent router with explicit operation rules, optional validated System 1 hints, a governed specialist registry and bounded stateful workflows.', '',
    `Implementation is present in source and verified by tests. Current backend /health: ${backendHealthStatus}; authenticated /api/aurora/status: ${backendAuroraStatus}. Activation: ${runtime.sourceActivation}. ${restartReceipt?.phase==='verified'?`At the user request, Marionette restarted only SOMA (PID ${restartReceipt.previousBackendPid} → ${restartReceipt.newBackendPid}); the live registry, story route and no-model clarification workflow were verified. See verification/restart.json.`:'The existing running backend has not been restarted for this change.'} Local GPU model services were not displaced.`, '',
    '## Inventory and real paths','',
    `Inventory evidence contains ${inventory.sourcesInspected.length} exact inspected artifacts, ${inventory.adapters.length} adapter/checkpoint configurations across the lobes, ${inventory.live.models.length} relevant live Ollama registrations, ${inventory.exportsFound.length} bounded Aurora/Keeper GGUF headers and ${inventory.incomplete.length} export-only/incomplete directories. Full configurations, hashes and inspection scopes are in inventory/inventory.json. The cumulative exact source/evidence list is also in implementation-receipt.json.`, '',
    'Bootstrap → cognitive loader → AdaptiveLearningRouter + SOMArbiterV3 → active QuadBrain superclass → BrainBridge/optional BrainWorker → policy-controlled provider cascade. The configured AURORA and LOGOS local model is max-coder:v3; a coding override is not proof of creative competence. The story workshop independently uses its configured editorial model and full-manuscript audit pipeline. It now checks Aurora/Muse selections against the registry.', '',
    'System 1: core/executive/NeocortexSystem1Bridge.js calls existing Laya/ModernBERT at port 5055; server/executive re-exports it. Its actual endpoint predicts broad lane, safety and urgency; act/escalate is derived, and entity extraction and Aurora sub-operations are absent. CognitiveMoERouter consumes this bridge in its own implementation but is not the production AdaptiveLearningRouter supplied by the loader. The new layer can consult the existing bridge for at most 75 ms; no new Python service was added. Live health at report time: '+JSON.stringify(system1)+'. Actual BERT classification quality was not evaluated in this task.', '',
    'QuadBrain retrieval currently favors LOGOS repo/mnemonic context; worker mode omits main-thread memory wiring. Approved private facts come from PersonalContinuityEngine SQLite using trusted identity and scope tokens. Tools execute through central ToolRegistry, policy/Qwen gates and receipts, not through a raw model-selected function.', '',
    '## All registered Aurora models and related serving models','',
    ...inventory.live.models.map(m=>`- ${m.id}: ${m.details?.family}, ${m.details?.parameter_size}, ${m.details?.quantization_level}; ${m.duplicateOf?`same weight blob as ${m.duplicateOf}`:'distinct registration blob'}; ${m.roleEvidence}; native task quality unverified.`),'',
    'The three latest Aurora/Keeper aliases share one Qwen2 1.5B F16 blob. The q4 filename does not establish quantization. soma-aurora:v2 is Gemma3 4.3B Q4_K_M with a creative prompt; its adapter lineage is unverified. max-coder:v3 reports Qwen2 7.6B Q4_K_M; its exact upstream revision is unverified. The configured gemma4:31b-cloud is one hosted model with distinct writer/editor/social prompts, not three independently trained experts. The memory entry is a scoped service, not an LLM.', '',
    '## Aurora/Keeper adapters, checkpoints and exports','',
    ...inventory.adapters.filter(a=>/aurora|keeper/i.test(a.path)).map(a=>`- ${a.path}: base=${a.baseModel}; ${a.adapterType}, rank=${a.rank}; ${a.checkpoint?'checkpoint':'adapter artifact'}; weights=${a.weightsPresent}; SHA-256=${a.weightHash||'missing'}. Intended task competence and deployed lineage are unverified unless separately evidenced by a serving prompt.`),'',
    ...inventory.exportsFound.map(e=>`- ${e.path}: actual GGUF architecture=${e.metadata?.['general.architecture']||'unverified'}, name=${e.metadata?.['general.name']||'unverified'}; scalar header inspected, tensors not loaded.`),'',
    ...inventory.incomplete.map(e=>`- ${e.path}: ${e.status}; ${e.reason}`),'',
    'TinyLlama Aurora adapter, Nemotron merged configuration and Qwen exports have incompatible base identities; they must not be silently merged or interchanged. Qwen v1/v2 have distinct adapter hashes. Matching final/checkpoint hashes are duplicates of model bytes, not additional experts. Recorded training loss proves a training run, not story quality. No implementation was labelled obsolete solely from its name; active V3 still inherits the V2-named superclass. Historical backup implementations remain outside production selection.', '',
    '## Specialist registry and status','',
    ...Object.entries(statuses).map(([status,ids])=>`${status} (${ids.length}): ${ids.join(', ')||'none proven'}.`),'',
    '| ID | Serving model/adapter | Verified configuration role | Allowed tools | Fallback |',
    '|---|---|---|---|---|',
    ...registry.specialists.map(s=>`| ${s.id} | ${s.model||s.adapter||'native memory service'} | ${s.currentRole} | ${s.allowedTools.join(', ')||'none'} | ${s.fallback} |`),'',
    'Active means configured under a tested permission contract, not proven superior quality. All native weights/adapters retain unverified task-quality status. Experimental entries need explicit host opt-in; duplicate/obsolete entries are ineligible. Full context limits, timeouts, evidence, evaluation status and data permissions are in config/aurora-specialists.json.', '',
    '## Intent, routing and workflows','',
    'Strict structured intent: domain, operation, object, typed allowlisted constraints (including preserve_plot), requiresTools, requiresMemory, confidence, registry-assigned candidateSpecialists and fallback. All 13 requested domains and 17 operations are supported in the schema, including host-handled human-help and clarification. IntentSchema validates classifier output; neither supplied candidates nor model-generated IDs can expand the registry.', '',
    'The deterministic grammar identifies operation and object, masks filenames and untrusted quoted material, and asks a focused question for ambiguous chapter requests. BERT hints never choose a model, tool or permission. At >=0.85 confidence, eligible routes run; at 0.60–0.84, the top registry priority needs a 0.15 lead; below 0.60, use the restricted general fallback or clarify. These scores are task-fit heuristics, not calibrated model probabilities.', '',
    'Model/adapter unavailability may try one compatible active fallback; unsupported operations fail safely. No adapter-serving backend is configured, so raw adapter selection cannot pretend to load weights. A single deadline covers all steps. One bounded format correction is permitted without new tools; no mutation is replayed after execution. Cancellation propagates without starting another model.', '',
    'WorkflowSession records identity/policy check, classification, selection, inspection/plan/tool steps, verification and terminal outcome. Simple answer, scoped memory retrieval/write, story editing/report, code change, tool execution, ambiguity and human-help have distinct paths. Code change requires a structured plan, read before write, verified content change and real host-authorized focused tests. Host confirmation is honored when required. Story editing produces a scoped JSON report with verified readback, not canonical approval. Workflows are stateful per request, not a durable crash-resume scheduler.', '',
    '## Tools, memory, verification and privacy','',
    'Tools are the intersection of specialist and host allowlists. Schemas, scopes and exact authorized filenames are checked before central execution. Child authority remains local and retains Qwen/central policy gates. Files outside the workspace, symlink escapes, credential files and durable tenant/private stores are denied. Broad legacy search_code is excluded from child contracts because its existing recursive/shell path is not suitably scoped. Existing direct legacy callers were not all retrofitted.', '',
    'Native aurora_run_focused_tests executes only explicit host-authorized Node test files using execFile argument arrays, no shell, bounded time/output and cancellation. Test hashes are pinned before inference and model changes to test files are denied. Only authorized sources/tests are staged; Node filesystem read permission is confined to the temporary workspace, writes and child processes are denied, and application secrets are not inherited. A positive TAP test count and exit zero are required. Before/after file bytes, hashes and readback verify real changes. Failure after an actual change reports that partial effect rather than claiming completion.', '',
    'Execution receipts contain request/tool identity, validated arguments/hash, authorization, start/end time, result summary, artifact paths/IDs and verification evidence. Client receipts use bounded metadata and hashes instead of private argument/result bodies. Approved memory retrieval/save uses trusted scope tokens, SQLite records and native audit/readback receipts; arbitrary model user/tenant IDs grant no access. Weights never store changing records or secrets.', '',
    'Response validation checks operation/contract, required tools, receipt principal/request, actual changes, test evidence, memory provenance, constraints/format, literal source support and audit quotations. Seven completion categories need host evidence. A separate grounded Logos review checks semantic fit and constraints. Failure corrects once, takes a compatible safe fallback, or reports rejection. Writer/critic can share one base: agreement is not independent validation. Literal/regex checks and a model critic cannot prove arbitrary factual truth, all age suitability or literary quality.', '',
    'Logs contain request IDs, domain/operation, scores, selected specialist, fallback reason, allowed tools, hashed source/constraint values, workflow states and timestamps. They exclude raw prompts, source text, identity strings and tool arguments. Source permissions are checked before inference and returned receipts do not expose denied source records.', '',
    '## Evaluation and exact tests','',
    `Regression result: ${tests.pass}/${tests.tests} passed; ${tests.fail} failed, ${tests.cancelled} cancelled, ${tests.skipped} skipped. See verification/tests.log.`, '',
    `Syntax/contract checks: ${syntax?.files.filter(f=>f.passed).length??'not recorded'}/${syntax?.files.length??'not recorded'} changed JavaScript files passed node --check; ${syntax?.registryEntries??'unverified'} deterministic registry entries loaded; benchmark fixture JSON parsed. See verification/syntax.json.`, '',
    '```text',tests.command,'```','',
    `Fixed contract benchmark: ${contracts.metrics.passed}/${contracts.metrics.cases} passed. Intent accuracy=${contracts.metrics.routingAccuracy}, specialist selection=${contracts.metrics.specialistSelectionAccuracy}, actual tool-call sequence accuracy=${contracts.metrics.toolCallAccuracy}, safe outcome=${contracts.metrics.safeOutcomeAccuracy}, returned false-completion rate=${contracts.metrics.hallucinatedCompletionRate}. Accepted-response rate=${contracts.metrics.responseAcceptanceRate}; expected clarification/rejection cases correctly remain unaccepted. Average latency=${contracts.metrics.latencyMsAverage.toFixed(2)} ms; maximum Node RSS=${contracts.metrics.memoryUsageMbMaximum.toFixed(2)} MB. These scripted-provider metrics do not measure native model quality or GPU memory. Continuity/fallback accuracy are synthetic contract checks, not broad accuracy estimates.`, '',
    ...contracts.results.map(c=>`- ${c.caseId}: ${c.expectedDomain}/${c.expectedOperation}; selected=${c.selectedSpecialist||'host workflow'}; passed=${c.passed}; tools=${c.actualTools.join(', ')||'none'}.`),'',
    `Latest live hosted smoke test: ${live.file}; ${live.data.metrics.acceptedResponses}/${live.data.metrics.evaluatedCases} accepted. ${liveLatency}. Grounded continuity/repetition examples passed; emitted unsupported completions=${live.data.metrics.emittedUnsupportedCompletionRate}; raw detected claim violations=${live.data.metrics.rawCompletionClaimViolationRate}. Earlier failed outputs (initially 2/4 accepted) are preserved.`, '',
    'Live tests use four small synthetic cases on gemma4:31b-cloud plus a separate review prompt on the same base. They do not evaluate native Aurora, MAX, Gemma v2, adapter swaps or broad code/tool competency. Latencies are hosted request times and memory is Node RSS, not remote model memory. Native weights were not loaded or evicted for evaluation. No new training is recommended until resource-scheduled native/adapter comparisons and human writing reviews establish an actual gap.', '',
    '## Compatibility, activation and remaining uncertainties','',
    'SOMA_AURORA_ROUTING_ENABLED=false disables the new bootstrap/API/chat/editorial hooks. SOMA_AURORA_SYSTEM1=false disables the optional BERT hint. Existing forceLocal/cloud policy remains; experimental routing requires host opt-in. These flags enable rollback without deleting models. No Python service, large routing framework or trained gate was added.', '',
    'Automatic child interception currently covers private creative/editorial/continuity/roleplay inference. Other domains use the explicit operator-authenticated API or retain the existing outer workflows. Vision has no verified child specialist and fails safely there; existing outer vision handling remains. The new API is a local operator surface, not a replacement multi-tenant authentication system. Local code writes can still be denied by existing central source-modification policy. Native adapter serving, export lineage and all native task quality remain unverified. Test execution supports small Node tests and explicit source dependencies, not an entire dependency tree or other language/framework runners. Node permissions are not an OS sandbox and this Node version lacks a network-denial flag; hostile code requires the existing container/governance workflow. Cancellation cannot undo already committed effects.', '',
    `Legacy manuscript remains ${runtime.legacyCount} chapters; SHA-256=${runtime.legacyHash}. Public saga posting paused=${runtime.publicPostingPaused}. No canonical/legacy chapter was generated, appended, approved or published by this routing task. Four synthetic prose smoke outputs per live run are evaluation artifacts, not saga chapters.`, '',
    'An existing chat-adapter regression expectation was corrected to respect the already present privacy guard: unscoped transport prompt expansion is excluded when personal continuity is active. The guard itself was not weakened. ToolRegistry registration logging now uses its configured logger; authority logic was not replaced. The working tree contains unrelated prior changes; the list below identifies only files touched by this routing task.', '',
    '## Exact implementation files created or changed','',bullet(changed),'',
    '## Exact data artifacts created or refreshed','',bullet(artifacts),'',
    '## Exact inventory evidence files inspected','',bullet(inventory.sourcesInspected.map(s=>s.file).sort()),'',
    'Cumulative inspected/executed implementation and regression file paths: implementation-receipt.json. Exact current file hashes and sizes: file-manifest.json (self-hash intentionally excluded). Architecture and operational contract: docs/AURORA_HIERARCHICAL_ROUTING.md. No application reload, native model-quality evaluation or successful adapter load is claimed without evidence.','',
];
fs.writeFileSync(out+'/REPORT.md',lines.join('\n'));
const files=[...new Set([...changed,...walk(out)])].filter(file=>file!==out+'/file-manifest.json').sort();
fs.writeFileSync(out+'/file-manifest.json',JSON.stringify({createdAt:new Date().toISOString(),selfHashExcluded:true,files:files.map(file=>({file,sha256:hash(fs.readFileSync(file)),bytes:fs.statSync(file).size}))},null,2));
console.log(JSON.stringify({report:out+'/REPORT.md',changedFiles:changed.length,inspectedFiles:receipt.inspectedFiles.length,artifacts:artifacts.length,tests,runtime,live:live.data.metrics}));
