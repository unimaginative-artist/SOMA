import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { isInvestigationRequest } from '../core/ExecutionProtocol.js';
import { inspectionTools, inspectionFailure } from '../core/InspectionExecution.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import LatencySpine from '../core/LatencySpine.js';

const owner = { id: 'owner', owner: true, private: true };
const tool = (name, args) => `TOOL: ${name}\nARGS: ${JSON.stringify(args)}`;
const receipts = prompt => [...prompt.matchAll(/"receiptId": "([^"]+)"/g)].map(m => m[1]);
const toolResults = prompt => prompt.split('TOOL_RESULT:\n').slice(1).map(block => JSON.parse(block.trim()));

async function harness(t) {
    const stack = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-chat-investigation-'));
    const root = path.join(stack, 'SOMA');
    await fs.mkdir(path.join(root, 'core'), { recursive: true });
    await fs.mkdir(path.join(stack, 'MAX'));
    await fs.writeFile(path.join(root, 'core', 'worker.js'), 'export const worker = "delegates to bridge";\n');
    await fs.writeFile(path.join(root, 'core', 'bridge.js'), 'export const bridge = "returns tool results";\n');
    await fs.writeFile(path.join(stack, 'MAX', 'peer.js'), 'export const peer = "The Stack peer";\n');
    t.after(() => fs.rm(stack, { recursive: true, force: true }));
    const executor = new SomaAgenticExecutor({ maxIterations: 16, sessionTimeout: 5000 });
    executor.inspectionRoot = root;
    executor.jobStore = new ExecutionJobStore({ root: stack });
    executor._tools = {};
    const system = { ready: true, agenticExecutor: executor,
        quadBrain: { reason: async () => { throw new Error('Investigation must use tools, not conversational inference'); } } };
    system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
    system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(stack, 'transactions.jsonl') }).initialize(system);
    system.chatRuntime = new ChatRuntimeAdapter({ system });
    let model = () => 'BLOCKED: No model script configured';
    executor.forkReadOnlyInspection = () => {
        const fork = SomaAgenticExecutor.prototype.forkReadOnlyInspection.call(executor);
        fork._callDirectAPI = (...args) => model(...args);
        return fork;
    };
    const chat = (message, overrides = {}) => system.chatRuntime.handle({ channel: 'web_chat', message, sessionId: 'chat-1', trustedActionAuthority: true,
        options: { conversationActor: owner }, ...overrides });
    return { root, stack, executor, system, chat, model: fn => { model = fn; } };
}

test('ordinary requests and source questions select investigation without special commands', () => {
    for (const request of ['Can you check this?', 'Could you look into the failing worker?', 'Find the module that handles tool results',
        'Why does core/worker.js stop?', 'Explain how the repository passes tool results', 'Trace the request across the source']) {
        assert.equal(isInvestigationRequest(request), true, request);
    }
    for (const discussion of ['I already checked the repository', 'Can you use tools?', 'Explain this argument', 'write a poem about memory',
        'Read core/worker.js then fix the bug']) assert.equal(isInvestigationRequest(discussion), false, discussion);
});

test('one conversational investigation recovers from an empty search and reads several actual sources', async t => {
    const h = await harness(t);
    let step = 0;
    h.model((_system, prompt) => {
        step++;
        if (step === 1) return tool('search_code', { pattern: 'approximate worker handler' });
        if (step === 2) { assert.match(prompt, /"status": "empty"/); return tool('list_files', { directory: 'core' }); }
        if (step === 3) return tool('read_file', { path: 'core/worker.js' });
        if (step === 4) { assert.match(prompt, /delegates to bridge/); return tool('read_file', { path: 'core/bridge.js' }); }
        if (step === 5) { assert.match(prompt, /returns tool results/); return tool('record_observation', {
            summary: 'core/worker.js:1 delegates to the bridge; core/bridge.js:1 returns tool results.', evidence: receipts(prompt).slice(-2) }); }
        return 'DONE: yes\nRESULT: Completed investigation';
    });
    const result = await h.chat('Can you check how the worker hands off tool results?');
    assert.equal(result.done, true);
    assert.equal(result.cognitiveTransaction.verified, true);
    assert.equal(result.evidence.length, 2);
    assert.match(result.text, /core\/bridge.js:1/);
    assert.equal(result.observations[0].result.status, 'empty');
});

test('investigation can read more than six distinct sources without requiring a mutation', async t => {
    const h = await harness(t);
    for (let i = 0; i < 7; i++) await fs.writeFile(path.join(h.root, 'core', `part${i}.js`), `export const part${i} = ${i};`);
    let step = 0;
    h.model((_system, prompt) => {
        if (step < 7) return tool('read_file', { path: `core/part${step++}.js` });
        if (step++ === 7) return tool('record_observation', { summary: 'Inspected seven source files core/part0.js through core/part6.js.', evidence: receipts(prompt) });
        return 'DONE: yes\nRESULT: Inspected seven files';
    });
    const result = await h.chat('Investigate the modules across the source');
    assert.equal(result.done, true);
    assert.equal(result.evidence.length, 7);
    assert.equal(result.toolsUsed.includes('write_file'), false);
});

test('a correction retains the task and changes the next workspace, scoped to this actor and chat', async t => {
    const h = await harness(t);
    h.model(() => 'BLOCKED: Need the workspace containing the peer');
    const first = await h.chat('Find the module responsible for peer tool results');
    assert.equal(first.state, 'blocked');
    let step = 0;
    h.model((_system, prompt) => {
        assert.match(prompt, /Find the module responsible for peer tool results/);
        assert.match(prompt, /I use The Stack/);
        assert.ok(prompt.includes(`WORKSPACE ROOT: ${h.stack}`));
        if (++step === 1) return tool('read_file', { path: 'MAX/peer.js' });
        if (step === 2) return tool('record_observation', { summary: 'MAX/peer.js:1 defines the Stack peer.', evidence: receipts(prompt) });
        return 'DONE: yes\nRESULT: Found peer';
    });
    const corrected = await h.chat('I use The Stack');
    assert.equal(corrected.done, true);
    assert.match(corrected.evidence[0].result.content, /The Stack peer/);
    assert.equal(h.executor.inspectionRoot, h.root, 'main executor root must remain unchanged');
    assert.equal(h.system.cognitiveRuntime.conversationTasks.resolve({ message: 'I use The Stack', sessionId: 'other-chat', options: { conversationActor: owner } }), null);
    assert.equal(h.system.cognitiveRuntime.conversationTasks.resolve({ message: 'I use The Stack', sessionId: 'chat-1', options: { conversationActor: { id: 'other', private: true } } }), null);
});

test('denied authority, missing files, and cancellation report actual blockers without completion', async t => {
    const h = await harness(t);
    let result = await h.chat('Can you inspect the repository?', { trustedActionAuthority: false });
    assert.equal(result.state, 'blocked');
    assert.equal(result.stopReason, 'operator_required');
    result = await h.chat('read missing.js');
    assert.equal(result.done, false);
    assert.equal(result.state, 'failed');
    const denied = inspectionFailure(new Error('Inspection path outside allowed root'));
    assert.equal(denied.status, 'access_denied');
    const cancelled = new AbortController(); cancelled.abort();
    result = await h.chat('read core/worker.js', { options: { conversationActor: owner, signal: cancelled.signal } });
    assert.equal(result.state, 'cancelled');
    assert.deepEqual(result.toolsUsed, []);
});

test('partial search coverage differs from an empty, complete search', async t => {
    const h = await harness(t);
    await fs.writeFile(path.join(h.root, 'core', 'large.txt'), 'x'.repeat(1024 * 1024 + 1));
    const result = await inspectionTools(h.root, []).tools.search_code.execute({ pattern: 'absent' });
    assert.equal(result.success, true);
    assert.equal(result.status, 'partial');
    assert.equal(result.truncated, true);
    assert.ok(result.warnings.length);
});

test('structured tool calls must read and cite all sources explicitly requested before completion', async t => {
    const h = await harness(t);
    let step = 0;
    h.model((_system, prompt, _local, usage) => {
        assert.equal(usage.origin, 'interactive');
        assert.ok(usage.responseSchema.oneOf.length >= 5);
        step++;
        if (step === 1) return JSON.stringify({ tool: 'read_file', args: { path: 'core/worker.js' } });
        if (step === 2) return JSON.stringify({ tool: 'record_observation', args: { summary: 'Both files explain the handoff.', evidence: receipts(prompt) } });
        if (step === 3) { assert.match(prompt, /Source evidence is incomplete/); return JSON.stringify({ tool: 'read_file', args: { path: 'core/bridge.js' } }); }
        return JSON.stringify({ tool: 'record_observation', args: { summary: 'core/worker.js:1 delegates to bridge; core/bridge.js:1 returns tool results.',
            evidence: toolResults(prompt).filter(o => o.tool === 'read_file' && o.success).map(o => o.receiptId) } });
    });
    const result = await h.chat('Can you explain core/worker.js and core/bridge.js using the actual source?');
    assert.equal(result.done, true);
    assert.ok(result.errors.some(error => error.includes('Source evidence is incomplete')));
    assert.equal(result.evidence.length, 2);
    assert.equal(step, 4, 'a verified record_observation is terminal without another model call');
});

test('investigation requests keep specialist and screen handling intact', () => {
    const runtime = new CognitiveRuntime();
    assert.equal(runtime.classify({ message: 'Can you check my trading portfolio?' }).domain, 'trading');
    assert.equal(runtime.classify({ message: 'Look at my camera' }).domain, 'embodiment');
    assert.equal(isInvestigationRequest('Look at my screen'), false);
});

test('a repeated empty query recovers through observed directories and source files', async t => {
    const h = await harness(t);
    h.model((_system, prompt) => {
        const reads = toolResults(prompt).filter(o => o.tool === 'read_file' && o.success);
        return reads.length ? JSON.stringify({ tool: 'record_observation', args: {
            summary: `${reads[0].result.path}:1 contains the inspected source.`, evidence: reads.map(o => o.receiptId) } })
            : JSON.stringify({ tool: 'search_code', args: { pattern: 'nonexistent phrase' } });
    });
    const result = await h.chat('Find the module that handles tool observations');
    assert.equal(result.done, true);
    assert.ok(result.observations.some(o => o.recoveryReason && o.tool === 'list_files'));
    assert.ok(result.observations.some(o => o.recoveryReason && o.tool === 'read_file'));
    assert.ok(result.evidence[0].result.content.length);
});

test('the local provider receives a structured schema and propagates cancellation', async () => {
    const executor = new SomaAgenticExecutor();
    const originalFetch = globalThis.fetch;
    let body;
    const responseSchema = { type: 'object', properties: { tool: { const: 'read_file' } } };
    try {
        globalThis.fetch = async (_url, options) => {
            body = JSON.parse(options.body);
            return { ok: true, json: async () => ({ response: '{"tool":"read_file","args":{"path":"core/worker.js"}}' }) };
        };
        const result = await executor._callDirectAPI('Return JSON', 'Inspect the source', true, { responseSchema });
        assert.deepEqual(body.format, responseSchema);
        assert.equal(JSON.parse(result.text).tool, 'read_file');
        const controller = new AbortController();
        globalThis.fetch = async (_url, options) => new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            controller.abort(new Error('operator stopped inspection'));
        });
        await assert.rejects(executor._callDirectAPI('Return JSON', 'Inspect', true, { responseSchema, signal: controller.signal }), /operator stopped inspection/);
    } finally { globalThis.fetch = originalFetch; }
});

test('normal web chat HTTP route executes tools, returns receipts, and rejects body-supplied authority', async t => {
    const h = await harness(t);
    const priorTrust = process.env.STUDIO_TRUST_LOCAL_DEV;
    process.env.STUDIO_TRUST_LOCAL_DEV = '1';
    t.after(() => { if (priorTrust === undefined) delete process.env.STUDIO_TRUST_LOCAL_DEV; else process.env.STUDIO_TRUST_LOCAL_DEV = priorTrust; });
    const somaRoutes = (await import('../server/routes/somaRoutes.js')).default;
    h.system.communicationHub = {};
    h.system.latencySpine = new LatencySpine();
    h.system.latencySpine._sloCallbackWired = true;
    const app = express(); app.use(express.json()); app.use('/api/soma', somaRoutes(h.system));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const post = (message, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ message, sessionId: 'http-investigation', trustedActionAuthority: true, owner: true })
    }).then(r => r.json());
    const response = await post('read core/worker.js');
    assert.equal(response.success, true);
    assert.equal(response.metadata.brain, 'AGENTIC_EXECUTOR');
    assert.equal(response.metadata.execution.done, true);
    assert.equal(response.metadata.execution.verification.passed, true);
    assert.match(response.metadata.execution.evidence[0].result.content, /delegates to bridge/);
    const denied = await post('read core/worker.js', { 'x-axis-user-id': 'other-local-user' });
    assert.equal(denied.success, false);
    assert.equal(denied.metadata.execution.state, 'blocked');
    assert.equal(denied.metadata.execution.stopReason, 'operator_required');
});
