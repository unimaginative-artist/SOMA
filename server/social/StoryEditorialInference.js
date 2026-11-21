import inferenceScheduler from '../core/InferenceScheduler.js';
import { withStandardModelResources } from '../../core/LargeModelResourceGate.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { editorialDir, readEditorialJson, writeEditorialJson } from './StoryEditorialPolicy.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { loadAuroraRegistry, selectAuroraSpecialist, specialistSupports } from '../../core/aurora/SpecialistRegistry.js';
import { normalizeIntent } from '../../core/aurora/IntentSchema.js';
import { auroraRoutingEnabled } from '../../core/aurora/PolicyPreRouter.js';

// A bounded long-form job, using the configured base local model with separate editorial role prompts.
// Never substitutes a degraded response or silently drops the beginning of the manuscript.
export function createEditorialBrain({ model = 'qwen2.5:7b', endpoint = 'http://127.0.0.1:11434', onResult = () => {}, onProgress = () => {} } = {}) {
    const cloud = /:cloud$|-cloud$/.test(model);
    // The selected gemma4 cloud model reports a 262,144-token context via /api/show.
    // Keep an internal ceiling below that; local qwen2.5 remains bounded to its verified 32k window.
    const contextWindow = cloud && model.startsWith('gemma4:') ? 131072 : 32768;
    return { callBrain: async (lane, prompt, options = {}) => {
        const source = String(options.source || '');
        const author = source === 'story_editorial_aurora' && (/complete revised chapter/.test(prompt)
            || ['write-scene', 'revise-scene', 'baseline-writing'].includes(options.editorialTask));
        const planner = options.editorialTask === 'scene-plan';
        const maxTokens = author || planner ? Math.min(options.maxTokens || 7000, 20000) : Math.min(options.maxTokens || 2800, 2800);
        const estimatedInputTokens = Math.ceil(prompt.length / 3.5) + 180;
        if (estimatedInputTokens + maxTokens > contextWindow) throw new Error(`Editorial context cannot fit intact: ${estimatedInputTokens} estimated input + ${maxTokens} output tokens. Reconcile redundant evidence before inference; do not truncate chapters.`);
        const started = Date.now();
        return inferenceScheduler.schedule({ resource: cloud ? 'cloud:ollama-editorial' : 'gpu:local-models', priority: 'human', source, model, endpoint,
            timeoutMs: 480000 }, admission => {
            const run = async signal => {
            const response = await fetch(`${endpoint}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, stream: true, format: 'json', think: false, keep_alive: '5m',
                    messages: [{ role: 'system', content: `You perform a bounded ${lane} editorial role for fictional prose. Follow the JSON contract exactly. The supplied story bible and scene are the sole continuity context. Fictional characters are not claims about real AI. Do not add chat, internal runtime narratives, safety boilerplate or unrelated stories. Never claim a check passed unless the supplied text supports it.` },
                        { role: 'user', content: prompt }],
                    options: { ...(cloud ? {} : { num_ctx: 32768 }), num_predict: maxTokens, temperature: options.temperature ?? 0.2 } }), signal });
            if (!response.ok) throw new Error(`Local editorial inference HTTP ${response.status}`);
            const decoder = new TextDecoder();
            let buffer = '', content = '', result = null, lastProgress = Date.now();
            const packet = line => {
                if (!line.trim()) return;
                const data = JSON.parse(line);
                if (data.error) throw new Error(data.error);
                content += data.message?.content || '';
                if (data.done) result = data;
                if (Date.now() - lastProgress > 15000) { onProgress({ source, characters: content.length, text: content }); lastProgress = Date.now(); }
            };
            for await (const chunk of response.body) {
                buffer += decoder.decode(chunk, { stream: true });
                let newline;
                while ((newline = buffer.indexOf('\n')) >= 0) { packet(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1); }
            }
            buffer += decoder.decode(); if (buffer.trim()) packet(buffer);
            if (!result) throw new Error(`${lane} editorial stream ended without a completion receipt`);
            const record = { lane, source, editorialRole: options.editorialRole, editorialTask: options.editorialTask,
                model: result.model || model, requestedModel: model, provider: cloud ? 'ollama-cloud-editorial' : 'local-editorial',
                contextCharacters: prompt.length, estimatedInputTokens, promptTokens: result.prompt_eval_count,
                outputTokens: result.eval_count, doneReason: result.done_reason, durationMs: Date.now() - started,
                response: content };
            await onResult(record);
            if (!result.done || result.done_reason === 'length') throw new Error(`${lane} editorial output ended at its token limit`);
            if (!record.response.trim()) throw new Error(`${lane} editorial output is empty`);
            return { text: record.response, model: record.model, provider: record.provider };
            };
            return cloud ? run(admission.signal) : withStandardModelResources(run, { signal: admission.signal, timeoutMs: 480000 });
        });
    } };
}
export const createLocalEditorialBrain = createEditorialBrain;

// A per-book selection, rather than silently substituting a short chat response.
// Receipts record the actual provider/model for each independent editorial role.
export function configuredEditorialBrain(root, bookId, fallback) {
    const dir = editorialDir(root, bookId);
    const control = readEditorialJson(path.join(dir, 'control.json'));
    if (control?.editorialWorkPaused) throw new Error('Editorial model work is paused by the operator for training');
    const profile = control?.editorialInference;
    if (!profile) return fallback;
    if (profile.transport !== 'ollama-editorial' || typeof profile.model !== 'string' || !profile.model.trim()) {
        throw new Error('Invalid editorial inference profile');
    }
    const models = new Map();
    const registryFile=path.join(root,'config/aurora-specialists.json');
    const registry=auroraRoutingEnabled()&&fs.existsSync(registryFile)?loadAuroraRegistry(registryFile):null;
    const getBrain = model => {
        if (models.has(model)) return models.get(model);
        const brain = createEditorialBrain({ model, endpoint: profile.endpoint || 'http://127.0.0.1:11434',
        onResult: record => writeEditorialJson(path.join(dir, 'inference-receipts', `${randomUUID()}.json`),
            { ...record, recordedAt: new Date().toISOString() }, true) });
        models.set(model, brain); return brain;
    };
    return { callBrain: (lane, prompt, options = {}) => {
        const role = options.editorialRole;
        let selected = profile.roleModels?.[role] || profile.model;
        if (typeof selected !== 'string' || !selected.trim()) throw new Error('Invalid editorial role model');
        if(auroraRoutingEnabled()&&registry&&['Aurora','Muse'].includes(role)) {
            const writing=role==='Aurora'&&(['write-scene','revise-scene','baseline-writing'].includes(options.editorialTask)||/complete revised chapter/.test(prompt));
            const intent=normalizeIntent({domain:writing?'creative_writing':'story_editing',operation:writing?'draft':'inspect',object:'chapter',
                constraints:{},requiresTools:false,requiresMemory:false,confidence:1});
            const decision=selectAuroraSpecialist(registry,intent);
            const chosen=decision.selected?.model===selected?decision.selected:[...registry.values()].find(s=>s.model===selected&&s.status==='active'&&specialistSupports(s,intent));
            if(!chosen)throw new Error('Book profile selects an unverified or inappropriate Aurora model; evaluate and register it before use');
            if(Math.ceil(prompt.length/3.5)+(options.maxTokens||2800)>chosen.maxContextTokens)throw new Error('Selected Aurora specialist cannot fit complete editorial context');
            const logDir=path.join(root,'data/aurora-routing');fs.mkdirSync(logDir,{recursive:true});
            fs.appendFileSync(path.join(logDir,'editorial-routes.jsonl'),JSON.stringify({requestId:randomUUID(),intent,selectedSpecialist:chosen.id,
                confidence:1,fallbackUsed:false,toolsAllowed:[],contextSources:[createHash('sha256').update(prompt).digest('hex')],
                createdAt:new Date().toISOString(),status:'editorial_selected',validation:'existing_full_manuscript_editorial_audits'})+'\n');
            selected=chosen.model;
        }
        return getBrain(selected).callBrain(lane, prompt, options);
    } };
}
