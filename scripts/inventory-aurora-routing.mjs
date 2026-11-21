import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import 'dotenv/config';
import { ensureOperatorCredential } from '../server/loaders/operatorCredential.js';
import { inspectGgufHeader } from '../core/aurora/GgufMetadata.js';
import {isTrainingCheckpoint,duplicateWeightGroups}from'../core/aurora/InventoryEvidence.js';

const root = process.cwd(), out = path.join(root, 'data/aurora-routing/inventory');
fs.mkdirSync(out, { recursive: true });
const hash = value => createHash('sha256').update(value).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const rel = file => path.relative(root, file).replaceAll('\\', '/');
const inspected = new Map();
function inspect(file) {
    const absolute = path.resolve(root, file);
    if (!fs.existsSync(absolute)) return null;
    const bytes = fs.readFileSync(absolute); inspected.set(rel(absolute), { file: rel(absolute), sha256: hash(bytes), bytes: bytes.length });
    return bytes.toString('utf8');
}
const sources = [
    'core/executive/NeocortexSystem1Bridge.js','server/executive/NeocortexSystem1Bridge.js',
    'daemons/system1_substrate_daemon.py','tests/neocortex-system1-substrate.test.mjs',
    'server/social/StoryEditorialPolicy.js','server/social/SocialPostQualityGate.js','core/ConversationEvidence.js',
    'core/ChatRuntimeAdapter.js','core/CognitiveRuntime.js','core/SpecialistRegistry.js',
    'core/ConversationTaskExecution.js','core/memory/ContinuityIdentity.js','config/personal-continuity.json',
    'server/loaders/tools.js','server/loaders/operatorCredential.js','server/core/InferenceScheduler.js',
    'core/LargeModelResourceGate.js',
    'start-soma-core.bat','core/SomaBootstrapV2.js','server/loaders/cognitive.js',
    'server/BrainBridge.js','server/workers/BrainWorker.cjs','arbiters/SOMArbiterV3.js','arbiters/SOMArbiterV2_QuadBrain.js',
    'arbiters/AdaptiveLearningRouter.js','core/CognitiveMoERouter.js','core/KevinIntentRouter.js',
    'core/InferenceRoutingPolicy.js','core/ToolRegistry.js','arbiters/ToolRegistry.cjs','core/SomaAgenticExecutor.js',
    'core/ExecutionEventLedger.js','core/BrainAuthorityPolicy.js','core/QwenAuditGate.js','core/ModelResultGuard.cjs',
    'core/memory/PersonalContinuityEngine.js','core/memory/MemorySubstrateV2.js','core/ConversationContinuity.js',
    'server/security/RequestBoundary.js','server/loaders/localOnlyGuard.js','server/social/StoryEditorialInference.js',
    'server/social/StoryEditorialRestoration.js','server/social/StoryWritingWorkshop.js','server/social/SocialContentSafety.js',
    'server/social/SocialPersonaEngine.js','server/routes/socialRoutes.js','scripts/build_aurora_master_dataset.py',
    'scripts/export_lobe_gguf.py','scripts/post-aurora-chain.sh','scripts/test_aurora_keeper.py','scripts/lobe-benchmark.mjs',
    'run-training-aurora.bat','scripts/train_style_lora.py','tests/cognitive-moe-router.test.mjs',
    'tests/cognitive-moe-hardcore-stress.test.mjs','tests/inference-routing-policy.test.mjs','tests/execution-ground-truth.test.mjs',
    'tests/personal-continuity.test.mjs','tests/security-boundary.test.mjs','tests/agentic-execution-hardening.test.mjs',
];
for (const file of sources) inspect(file);
const walk = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const file = path.join(dir, e.name); return e.isDirectory() ? walk(file) : [file];
}) : [];
const adapters = [], definitions = [], incomplete = [], exportsFound=[];
for (const folder of ['lora-adapters','SOMA/models']) for (const file of walk(path.join(root, folder))) {
    if (path.basename(file) === 'adapter_config.json') {
        const config = JSON.parse(inspect(file));
        const weight = path.join(path.dirname(file), 'adapter_model.safetensors');
        const metricsFile = path.join(path.dirname(file), 'training_metrics.json');
        const metrics = fs.existsSync(metricsFile) ? JSON.parse(inspect(metricsFile)) : null;
        if(fs.existsSync(weight))inspected.set(rel(weight),{file:rel(weight),inspection:'adapter bytes hashed, not loaded for inference',sha256:hash(fs.readFileSync(weight)),bytes:fs.statSync(weight).size});
        adapters.push({ path: rel(file), baseModel: config.base_model_name_or_path, adapterType: config.peft_type,
            rank: config.r, targetModules: config.target_modules, checkpoint: isTrainingCheckpoint(file),
            weightsPresent: fs.existsSync(weight), weightHash: fs.existsSync(weight) ? hash(fs.readFileSync(weight)) : null,
            metrics, roleVerification: metrics ? 'training run exists; task role requires dataset/prompt evidence, not loss' : 'adapter configuration only; task quality unverified' });
    } else if(/\.gguf$/i.test(file)&&/aurora|keeper/i.test(file)) {
        try{exportsFound.push({path:rel(file),...inspectGgufHeader(file)});inspected.set(rel(file),{file:rel(file),inspection:'bounded scalar GGUF header only; tensors not read'});}catch(e){exportsFound.push({path:rel(file),error:e.message});}
    } else if(/aurora|keeper/i.test(file)&&path.basename(file)==='chat_template.jinja'){
        const template=inspect(file);definitions.push({path:rel(file),kind:'chat_template',template});
    } else if (/Modelfile/i.test(path.basename(file)) || (/aurora|keeper/i.test(file) && path.basename(file) === 'config.json')) {
        const text = inspect(file);
        definitions.push({ path: rel(file), ...(file.endsWith('.json') ? { config: JSON.parse(text) } : { definition: text }) });
    }
}
for (const name of fs.readdirSync(path.join(root, 'lora-adapters'))) {
    const dir = path.join(root, 'lora-adapters', name);
    if (fs.statSync(dir).isDirectory() && /aurora|keeper/.test(name) && !adapters.some(a => a.path.startsWith(`lora-adapters/${name}/`)))
        incomplete.push({ path: rel(dir), files: fs.readdirSync(dir), status: 'unverified_or_export_only', reason: 'No adapter configuration found; directory name is not proof of training.' });
}
const live = { models: [], errors: [] };
try {
    const tags = await (await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(5000) })).json();
    for (const tag of tags.models.filter(m => /aurora|max-coder/.test(m.name))) {
        const response = await fetch('http://127.0.0.1:11434/api/show', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: tag.name }), signal: AbortSignal.timeout(5000) });
        const model = await response.json();
        const from = model.modelfile?.match(/^FROM\s+(.+)$/m)?.[1] || null;
        const same = live.models.find(m => m.weightBlob === from && from);
        live.models.push({ id: tag.name, digest: tag.digest, modifiedAt: tag.modified_at, details: model.details,
            weightBlob: from, duplicateOf: same?.id || null, parameters: model.parameters,systemPromptHash:hash(model.system||''),
            contextWindows: Object.fromEntries(Object.entries(model.model_info || {}).filter(([k]) => /context_length$/.test(k))),
            roleEvidence: /Keeper|Storycraft/i.test(model.system || '') ? 'registered system prompt declares Keeper and atmospheric storycraft'
                : /creative|storytelling/i.test(model.system || '') ? 'registered system prompt declares creative synthesis/storytelling' : 'generic model; no creative role verified',
            qualityVerified: false });
    }
    const response = await fetch('http://127.0.0.1:3001/api/quadbrain/status', {
        headers: { 'X-Operator-Token': ensureOperatorCredential() }, signal: AbortSignal.timeout(5000) });
    const data = await response.json();
    live.brain = { http: response.status, online: data.online, localModel: data.status?.localModel,
        lobeModels: data.status?.lobeModels, worker: data.status?.bridge?.useWorker };
} catch (e) { live.errors.push(e.message); }
const editorial = JSON.parse(inspect('SOMA/stories/editorial/control.json'));
const artifactSpecialists=adapters.filter(a=>/aurora|keeper/i.test(a.path)).map(a=>({
    id:'adapter-'+hash(a.path).slice(0,16),displayName:a.path,baseModel:a.baseModel,adapter:a.path,
    currentRole:a.metrics?'Training run recorded; no live route or task competence established':'Checkpoint/configuration only; no task competence established',
    supportedIntents:[],requiredTools:[],contextRequirements:['matching base checkpoint','adapter-aware server','task evaluation'],latencyClass:'deep',
    fallback:'max-coder-general',status:a.checkpoint&&adapters.some(other=>!other.checkpoint&&other.weightHash===a.weightHash)?'duplicate':'experimental',
    evaluationStatus:'not_verified',weightHash:a.weightHash,
}));
const evidence = { createdAt: new Date().toISOString(), trainingStarted: false, sourcesInspected: [...inspected.values()],
    duplicateAdapterGroups:duplicateWeightGroups(adapters).map(group=>group.map(a=>a.path)),
    adapters, definitions, incomplete, exportsFound,artifactSpecialists, live, editorialRoute: editorial.editorialInference,
    classificationPolicy: 'Prompt and training records establish intended roles, not demonstrated competence. Duplicate weights require matching hashes or registered FROM blobs. Missing runtime support is experimental, not proof of obsolescence.' };
fs.writeFileSync(path.join(out, 'inventory.json'), JSON.stringify(evidence, null, 2));
const report = [
    '# Aurora inventory and proposed architecture — first deliverable', '', `Inspected ${evidence.createdAt}. No training or inference generation performed.`, '',
    '## Verified loading and response paths', '',
    'core/SomaBootstrapV2.js → server/loaders/cognitive.js constructs AdaptiveLearningRouter + SOMArbiterV3; BrainBridge wraps it and optionally dispatches BrainWorker.cjs. V3 extends the active QuadBrain implementation. BrainBridge resolves explicit lobe or AdaptiveLearningRouter output. The provider cascade may choose DeepSeek for eligible intensive interactive work; otherwise the registered per-lobe Ollama model is used, subject to trust checks, then the base model. Degraded failures remain possible in the legacy cascade.', '',
    `Live local model: ${live.brain?.localModel || 'unverified'}; AURORA: ${live.brain?.lobeModels?.AURORA || 'unverified'}. start-soma-core.bat explicitly overrides AURORA to max-coder:v3. This is an operational choice, not proof of creative specialization.`, '',
    `The independent story workshop selects ${editorial.editorialInference.model} through configuredEditorialBrain and optional per-role model names. It uses strict structured reports, evidence, repetition/length checks and canonical publication gates. It currently does not select Keeper weights automatically.`, '',
    'CognitiveMoERouter has a ModernBERT/System1 bridge and heuristic lane dispatch. It is not a trained sparse language-model expert gate. Production bootstrap supplies AdaptiveLearningRouter; do not assume CognitiveMoERouter is the active broad router merely because it exists.', '',
    'System 1 trace: core/executive/NeocortexSystem1Bridge.js calls the existing Laya/ModernBERT daemon on port 5055. server/executive/NeocortexSystem1Bridge.js re-exports it. The daemon requests five broad lane labels, a safety decision and urgency. act-versus-escalate is derived from the social lane; entities, Aurora sub-operations, tool names and identity permissions are not predicted by this endpoint. No new Python service or classifier training was added.', '',
    '## Registered models', '',
    ...live.models.map(m => `- ${m.id}: ${m.details?.family}, ${m.details?.parameter_size}, ${m.details?.quantization_level}; ${m.duplicateOf ? `same weight blob as ${m.duplicateOf}` : 'distinct registered weight blob'}; ${m.roleEvidence}. Prose competence not established.`), '',
    'The q4 Aurora alias must not be described as quantized merely from its name: live metadata reports F16 for the Keeper aliases. Model-name aliases are not separate creative experts.', '',
    '## Adapter and export evidence', '',
    ...adapters.map(a => `- ${a.path}: ${a.baseModel}, ${a.adapterType}, rank ${a.rank}; weights ${a.weightsPresent ? 'present' : 'missing'}${a.checkpoint ? '; training checkpoint, not another deployed expert' : ''}${a.metrics ? `; recorded ${a.metrics.total_examples ?? 'unknown'} examples` : ''}.`), '',
    ...incomplete.map(d => `- ${d.path}: ${d.status}; ${d.reason}`), '',
    ...exportsFound.map(e=>`- Export ${e.path}: ${e.metadata?.['general.architecture']||'architecture unverified'}; ${e.metadata?.['general.name']||'base identity unverified'}; ${e.error||e.scope}.`), '',
    'SOMA/models/lobe-aurora uses a TinyLlama adapter while lobe-aurora-merged declares Nemotron architecture. Their matching lineage is unverified. Neither should be silently attached to the registered Qwen export. Qwen v1/v2 adapter configurations share a base, but their weight hashes and evaluation histories must remain distinct. Backups explicitly marked expired/unused are historical implementations; the active V2-named superclass is not obsolete.', '',
    '## Tools, memory and validation', '',
    'core/ToolRegistry.js supplies registered execution, profile checks, local/frontier authority policy, Qwen audit gates, middleware and ExecutionEventLedger receipts. BrainBridge handles worker proposals on the main thread. The new specialist layer must narrow these capabilities, never call raw tool definitions or elevate a local model to frontier authority.', '',
    'The worker intentionally omits main-thread memory/personality wiring. QuadBrain _retrieveLobeContext currently retrieves repository/mnemonic context for LOGOS only. PersonalContinuityEngine supplies approved identity-scoped SQLite records and scope-token authorization. The new router must use these services with trusted request identity; model-selected user/tenant IDs cannot grant access.', '',
    'Current validators include ModelResultGuard, ExecutionGroundTruth, story editorial audits and SocialContentSafety. None alone is a generic proof that every generated completion claim is true. Legacy tool handling has permissive contexts and ad hoc followups; the new route must bind tools/results to request and principal and withhold invalid success claims.', '',
    '## Proposed implementation', '',
    'Existing broad intent route → structured domain/operation/object/constraints → explicit Aurora specialist registry → confidence decision or focused clarification → selected model/compatible adapter → existing authorized tools and scoped retrieval → receipt-bound response validation → response or transparent failure. No neural MoE claim.', '',
    'The registry will distinguish registered models, prompt-specialized configurations, aliases, adapters and historical checkpoints. Active means configured and callable under a declared capability contract; experimental means not eligible for default automatic selection. Unsupported adapter serving must fail or take an explicitly logged fallback, not pretend to load an adapter.', '',
    'Routing scores are application confidence in task fit, not model self-confidence. At least 0.85 routes automatically; 0.60–0.84 requires a clear lead; below 0.60 clarifies or uses a restricted general model. Tool/memory permission is independent of confidence. Logs contain IDs, normalized intent, selected specialist, sources, timings and fallback reason; no raw private prompts or secrets.', '',
    'The first benchmark will separate deterministic route/security/receipt tests from actual model-quality evaluations. Stubbed provider passes cannot establish writing competence. No new adapter training is justified before that evidence exists.', '',
    '## Exact inspected files', '', ...[...inspected.keys()].sort().map(f => `- ${f}`), '',
    'Full configurations, hashes, adapter/checkpoint records and live registration evidence: inventory.json. Uncertainties include old export lineage, actual quality across creative tasks, current model availability under GPU contention, and complete coverage of legacy non-router inference callers.', '',
].join('\n');
fs.writeFileSync(path.join(out, 'INVENTORY_AND_ARCHITECTURE.md'), report);
console.log(JSON.stringify({ report: rel(path.join(out, 'INVENTORY_AND_ARCHITECTURE.md')), inspected: inspected.size,
    adapters: adapters.length, registeredModels: live.models.length, incompleteDirectories: incomplete.length }));
