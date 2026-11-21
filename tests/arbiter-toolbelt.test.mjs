import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { ArbiterLoader } from '../core/ArbiterLoader.js';
import { inspectArbiterCard, scanArbiterCards } from '../core/ArbiterToolbelt.js';
import messageBroker from '../core/MessageBroker.cjs';
import { CuriosityEngine } from '../arbiters/CuriosityEngine.js';
import { CuriosityMind } from '../core/CuriosityMind.js';
import { reviewArbiterSource } from '../core/ArbiterSourceReview.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { BrainBridge } from '../server/BrainBridge.js';
import { ToolRegistry } from '../core/ToolRegistry.js';
import { runInspection } from '../core/InspectionExecution.js';
import { createInspectionGoal } from '../core/ExecutionProtocol.js';
import { loadTools } from '../server/loaders/tools.js';
import { SOMArbiterV2_QuadBrain } from '../arbiters/SOMArbiterV2_QuadBrain.js';
import { SOMArbiterV3 } from '../arbiters/SOMArbiterV3.js';
import deepSeekGateway from '../server/core/DeepSeekGateway.js';
import { CausalityArbiter } from '../arbiters/CausalityArbiter.js';

function fixture(t) {
    const original = globalThis.__SOMA_CNS__;
    delete globalThis.__SOMA_CNS__;
    const broker = new messageBroker.constructor();
    globalThis.__SOMA_CNS__ = original;
    const system = { messageBroker: broker };
    const loader = new ArbiterLoader({ system, messageBroker: broker });
    loader._saveManifest = async () => {};
    system.arbiterLoader = loader;
    broker.setArbiterLoader(loader);
    t.after(async () => {
        for (const name of ['AnalystArbiter', 'EvidenceOverlapArbiter']) {
            if (broker.getArbiter(name)?.loadedBy === 'ArbiterLoader') await loader.unload(name).catch(() => {});
        }
    });
    return { loader, system, broker };
}

test('catalog reads reject traversal and a junction escaping the workspace', async t => {
    const base = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(base, 'soma-toolbelt-cards-'));
    t.after(async () => {
        const resolved = await fs.realpath(root);
        assert.equal(path.dirname(resolved), base);
        assert.match(path.basename(resolved), /^soma-toolbelt-cards-/);
        await fs.rm(resolved, { recursive: true, force: true });
    });
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    await fs.mkdir(path.join(workspace, 'docs'), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'Marker.md'), 'harmless fixture');
    await fs.symlink(outside, path.join(workspace, 'docs', 'arbiters'), 'junction');
    await assert.rejects(inspectArbiterCard(workspace, '../../outside/Marker'), /plain arbiter name/);
    await assert.rejects(inspectArbiterCard(workspace, 'Marker'), /outside allowed root/);
    await assert.rejects(scanArbiterCards(workspace), /outside allowed root/);
});

test('the real registry runs reviewed lifecycle calls with the large reviewer offline', async t => {
    const { system, broker, loader } = fixture(t);
    const registry = await loadTools(system);
    let audits = 0;
    const context = { record: false, authorityTier: 'local', qwenAuditGate: {
        auditProposedChange: async () => { audits++; return { approved: false, reason: 'reviewer offline' }; }
    } };
    const call = (name, args) => registry.execute(name, args, context);
    const discovery = await call('list_arbiters', {});
    assert.deepEqual(discovery.arbiters.filter(item => item.approvedOnDemand).map(item => item.file),
        ['AnalystArbiter.js', 'EvidenceOverlapArbiter.js']);
    const card = await call('inspect_arbiter', { name: 'numeric-analysis' });
    assert.equal(card.documentationOnly, true);
    assert.equal(card.approvedCapability, 'numeric-analysis');
    assert.equal(card.verified, false);
    assert.equal((await call('arbiter_loader_health', { probeFile: 'AnalystArbiter.js' })).success, false);
    assert.equal(broker.getArbiter('AnalystArbiter'), undefined);
    assert.equal((await call('invoke_arbiter', { capability: 'numeric-analysis', values: [2] })).success, false);

    for (const args of [{ name: 'CausalityArbiter' }, { name: 'AnalystArbiter', force: true }, { name: 'numeric-analysis' }]) {
        await assert.rejects(call('load_arbiter', args), { code: 'TOOL_ARBITER_SELECTOR_DENIED' });
    }
    assert.equal(broker.getArbiter('AnalystArbiter'), undefined);
    const activation = await call('load_arbiter', { name: 'AnalystArbiter' });
    assert.deepEqual(activation, { success: true, arbiter: 'AnalystArbiter', capability: 'numeric-analysis', status: 'initialized', verified: false });
    const instance = broker.getArbiter('AnalystArbiter').instance;
    assert.equal(await loader.loadForCapability('numeric-analysis'), instance);
    const receipt = await call('invoke_arbiter', { capability: 'numeric-analysis', values: [2, 4, 6] });
    assert.deepEqual(receipt.data, { count: 3, minimum: 2, maximum: 6, mean: 4 });
    assert.equal(receipt.evidence, 'computed_from_supplied_values');
    assert.equal(receipt.externallyVerified, false);
    assert.equal((await call('invoke_arbiter', { capability: 'numeric-analysis', values: [2], method: 'shutdown' })).success, false);
    assert.equal((await call('invoke_arbiter', { capability: 'numeric-analysis', values: ['2'] })).success, false);
    assert.equal((await call('invoke_arbiter', { capability: 'numeric-analysis', values: Array(1001).fill(0) })).success, false);
    assert.equal((await instance.execute({ query: 'invent file findings' })).success, false);
    const stopped = await call('unload_arbiter', { name: 'AnalystArbiter' });
    assert.deepEqual(stopped, { success: true, arbiter: 'AnalystArbiter', status: 'unregistered', teardownCompleted: true });
    assert.equal(instance.ready, false);
    assert.equal(broker.getArbiter('AnalystArbiter'), undefined);
    assert.equal(loader.getInventory()['numeric-analysis'][0].status, 'available');
    assert.equal(loader.getInventory()['numeric-analysis'][0].canLoad, true);
    assert.equal(loader.getInventory()['numeric-analysis'][0].runnable, false);
    assert.equal((await call('load_arbiter', { capability: 'evidence-id-overlap' })).status, 'initialized');
    assert.equal(loader.getInventory()['evidence-id-overlap'][0].runnable, true);
    const comparison = await call('invoke_arbiter', { capability: 'evidence-id-overlap',
        left: ['paper:1', 'paper:2', 'paper:2'], right: ['paper:2', 'paper:3'] });
    assert.deepEqual(comparison.data, { shared: ['paper:2'], leftOnly: ['paper:1'], rightOnly: ['paper:3'] });
    assert.equal(comparison.externallyVerified, false);
    assert.equal((await call('invoke_arbiter', { capability: 'evidence-id-overlap', values: [2] })).success, false);
    assert.equal((await call('unload_arbiter', { name: 'EvidenceOverlapArbiter' })).teardownCompleted, true);
    assert.equal(broker.getArbiter('EvidenceOverlapArbiter'), undefined);
    assert.equal(audits, 0);
    await assert.rejects(call('edit_file', { path: 'core/ArbiterLoader.js' }), { code: 'TOOL_QWEN_AUDIT_REJECTED' });
    assert.equal(audits, 1);
    const protectedEdit = await registry.execute('edit_file', { path: 'core/ArbiterLoader.js' },
        { record: false, modelProvider: 'deepseek' });
    assert.equal(protectedEdit.success, false);
    assert.match(protectedEdit.error, /authorized engineering goal/);
    const protectedWrite = await registry.execute('write_file', { path: 'core/ArbiterLoader.js', content: 'fixture' },
        { record: false, modelProvider: 'deepseek' });
    assert.equal(protectedWrite.success, false);
    assert.match(protectedWrite.error, /authorized engineering goal/);
    assert.doesNotMatch(protectedWrite.error, /modify_code/);
});

test('an unrelated definition using a lifecycle name still requires Qwen approval', async () => {
    const registry = new ToolRegistry({ logger: {}, qwenAuditGate: {
        auditProposedChange: async () => ({ approved: false, reason: 'reviewer offline' })
    } });
    registry.registerTool({ name: 'load_arbiter', execute: () => assert.fail('Unreviewed definition executed') });
    await assert.rejects(registry.execute('load_arbiter', { name: 'AnalystArbiter' }), { code: 'TOOL_QWEN_AUDIT_REJECTED' });
});

test('only reviewed modules can activate; messages and manifest labels cannot authorize imports', async t => {
    const { loader, broker } = fixture(t);
    loader._manifest.reasoning = [{ file: 'CausalityArbiter.js', cls: 'CausalityArbiter', status: 'verified' }];
    assert.equal(loader.getInventory().reasoning[0].status, 'available');
    assert.equal(await loader.loadForCapability('reasoning'), null);
    assert.equal(await loader.loadByFile('CausalityArbiter.js'), null);
    assert.equal(await loader.loadByFile('../core/ArbiterLoader.js'), null);
    assert.equal(await loader.loadTrustedFile('../core/ArbiterLoader.js'), null);
    assert.equal(await broker.request('AnalystArbiter', 'reason', { query: 'fixture' }), false);
    assert.equal(broker.getArbiter('AnalystArbiter'), undefined);

    let shutdown = 0;
    const boot = { shutdown: async () => shutdown++ };
    broker.registerArbiter('AnalystArbiter', { instance: boot, lobe: 'LOGOS' });
    assert.equal(await loader.loadByFile('AnalystArbiter.js'), null);
    await assert.rejects(loader.unload('AnalystArbiter'), /loader-owned/);
    assert.equal(shutdown, 0);
    assert.equal(broker.getArbiter('AnalystArbiter').instance, boot);
});

test('source changes invalidate the on-demand review before import', async t => {
    const { loader, broker } = fixture(t);
    const actual = loader._resolveSource.bind(loader);
    loader._resolveSource = async () => path.resolve('core/ArbiterLoader.js');
    assert.equal(await loader.loadByFile('AnalystArbiter.js'), null);
    assert.equal(broker.getArbiter('AnalystArbiter'), undefined);
    loader._resolveSource = actual;
    assert.ok(await loader.loadByFile('AnalystArbiter.js'));
});

test('boot list still loads a real instance but does not grant on-demand teardown', async t => {
    const { loader, broker } = fixture(t);
    const [instance] = await loader.batchLoad(['AnalystArbiter.js']);
    assert.equal(instance.ready, true);
    assert.equal(broker.getArbiter('AnalystArbiter').instance, instance);
    assert.equal(loader.getInventory()['numeric-analysis'][0].status, 'registered');
    assert.equal(loader.getInventory()['numeric-analysis'][0].availability, 'registered_outside_loader');
    assert.equal(loader.getInventory()['numeric-analysis'][0].runnable, false);
    await assert.rejects(loader.unload('AnalystArbiter'), /loader-owned/);
    assert.equal(instance.ready, true);
    await instance.shutdown();
    broker.unregisterArbiter(instance.name);
});

test('a boot scan racing with a model load cannot borrow its disposable instance', async t => {
    const { loader } = fixture(t);
    const scan = loader._scanFile.bind(loader);
    let release;
    loader._scanFile = async name => {
        await new Promise(resolve => { release = resolve; });
        return scan(name);
    };
    const boot = loader.loadTrustedFile('AnalystArbiter.js');
    assert.ok(await loader.loadByFile('AnalystArbiter.js'));
    release();
    assert.equal(await boot, null);
    assert.equal((await loader.unload('AnalystArbiter')).success, true);
});

test('Causality shutdown clears the timer that survived the old unload path', async t => {
    const instance = Object.create(CausalityArbiter.prototype);
    const timer = setInterval(() => assert.fail('Timer must be cleared'), 60_000);
    t.after(() => clearInterval(timer));
    instance._saveTimer = timer;
    assert.equal((await instance.shutdown()).success, true);
    assert.equal(instance._saveTimer, null);
    assert.equal(timer._destroyed, true);
});

test('the HTTP lifecycle route and generic tool alias require operator authorization', async t => {
    const { system, broker } = fixture(t);
    const token = 'arbiter-toolbelt-test-only-token';
    const previous = process.env.SOMA_OPERATOR_TOKEN;
    process.env.SOMA_OPERATOR_TOKEN = token;
    t.after(() => {
        if (previous === undefined) delete process.env.SOMA_OPERATOR_TOKEN;
        else process.env.SOMA_OPERATOR_TOKEN = previous;
    });
    const createRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/soma', createRoutes(system));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/soma`;
    const post = (route, args, operator) => fetch(`${base}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(operator ? { 'x-operator-token': operator } : {}) },
        body: JSON.stringify(args), signal: AbortSignal.timeout(3000)
    });
    assert.equal((await post('/arbiters/load', { file: 'AnalystArbiter.js' })).status, 401);
    assert.equal(broker.getArbiter('AnalystArbiter'), undefined);
    assert.equal((await post('/arbiters/load', { file: '../core/ArbiterLoader.js' }, token)).status, 400);
    const unapproved = await post('/arbiters/load', { file: 'CausalityArbiter.js' }, token);
    assert.equal(unapproved.status, 404);
    assert.equal((await unapproved.json()).success, false);
    assert.equal(broker.getArbiter('CausalityArbiter'), undefined);
    const loaded = await post('/arbiters/load', { capability: 'numeric-analysis' }, token);
    assert.equal(loaded.status, 200);
    assert.equal((await loaded.json()).verified, false);
    assert.equal((await post('/execute-tool', { tool: 'unload_arbiter', args: { name: 'AnalystArbiter' } })).status, 401);
    assert.equal(broker.getArbiter('AnalystArbiter').instance.ready, true);
});

test('model provider payloads carry the numeric array schema without legacy coercion', async t => {
    const { system } = fixture(t);
    const registry = await loadTools(system);
    const names = ['list_arbiters', 'inspect_arbiter', 'load_arbiter', 'invoke_arbiter', 'unload_arbiter', 'audit_arbiters', 'arbiter_loader_health'];
    const tools = registry.getToolsManifest().filter(item => names.includes(item.name));
    const brain = Object.create(SOMArbiterV2_QuadBrain.prototype);
    brain.ollamaEndpoint = 'http://127.0.0.1:11434';
    const schemas = [];
    const capture = definitions => {
        assert.equal(definitions.length, names.length);
        assert.ok(definitions.every(tool => tool.function.parameters.type === 'object' && tool.function.parameters.properties));
        schemas.push(definitions.find(tool => tool.function.name === 'invoke_arbiter').function.parameters);
    };
    t.mock.method(deepSeekGateway, 'complete', async options => {
        capture(options.tools);
        return { data: { choices: [{ message: { content: 'fixture reply' } }] } };
    });
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        capture(JSON.parse(options.body).tools);
        return { ok: true, json: async () => ({ message: { content: 'fixture reply' } }) };
    });
    await brain._callDeepSeek('Fixture', 0, 16, null, tools);
    await brain._callOllama('Fixture', 'fixture', 0, 16, null, [], null, [], null, 'human', null, tools);
    assert.equal(schemas.length, 2);
    for (const schema of schemas) {
        assert.deepEqual(schema.required, ['capability']);
        assert.deepEqual(schema.properties.values, { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'number' } });
        assert.equal(schema.properties.left.items.type, 'string');
    }
});

test('structured provider calls carry provenance and cannot execute unoffered tools', async t => {
    const { system } = fixture(t);
    const registry = await loadTools(system);
    const brain = Object.create(SOMArbiterV2_QuadBrain.prototype);
    brain.ollamaEndpoint = 'http://127.0.0.1:11434';
    Object.defineProperty(brain, 'auditLogger', { value: { info() {}, warn() {} } });
    const toolCalls = [];
    brain.toolDispatcher = { execute: async (name, args, context) => {
        toolCalls.push({ name, args, context });
        return registry.execute(name, args, { ...context, record: false });
    } };
    const tools = registry.getToolsManifest().filter(item => item.name === 'load_arbiter');
    const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    const structured = { role: 'assistant', tool_calls: [
        call('unload_arbiter', { name: 'AnalystArbiter' }), call('load_arbiter', { name: 'AnalystArbiter' })
    ] };
    let deepSeekRound = 0;
    t.mock.method(deepSeekGateway, 'complete', async options => {
        if (deepSeekRound++) {
            assert.match(options.messages.at(-2).content, /not offered/);
            assert.equal(JSON.parse(options.messages.at(-1).content).status, 'initialized');
        }
        return { data: { model: 'deepseek-chat', choices: [{ message: deepSeekRound === 1
            ? structured : { content: 'fixture reply' } }] } };
    });
    let localRound = 0;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        if (localRound++) {
            const { messages } = JSON.parse(options.body);
            assert.match(messages.at(-2).content, /not offered/);
            assert.equal(JSON.parse(messages.at(-1).content).status, 'initialized');
        }
        return { ok: true, json: async () => ({ message: localRound === 1 ? structured : { content: 'fixture reply' } }) };
    });
    await brain._callDeepSeek('Fixture', 0, 16, null, tools);
    await brain._callOllama('Fixture', 'fixture', 0, 16, null, [], null, [], null, 'human', null, tools);
    assert.deepEqual(toolCalls.map(row => [row.name, row.context.modelProvider, row.context.model, row.context.localModel]),
        [['load_arbiter', 'deepseek', 'deepseek-chat', undefined], ['load_arbiter', 'ollama', 'fixture', true]]);
});

test('worker relay checks request correlation and offered tools, then forwards provider provenance', async () => {
    const executions = [];
    const replies = [];
    const bridge = new BrainBridge({ toolDispatcher: { execute: async (name, args, context) => {
        executions.push({ name, args, context });
        return { success: true };
    } } });
    const signal = new AbortController().signal;
    bridge._worker = { postMessage: message => replies.push(message) };
    bridge._pending.set(7, { allowTools: true, offeredTools: new Set(['list_arbiters']), signal });
    await bridge._executeWorkerTool({ requestId: 8, callId: 'unknown', tool: 'list_arbiters' });
    await bridge._executeWorkerTool({ requestId: 7, callId: 'unoffered', tool: 'edit_file' });
    await bridge._executeWorkerTool({ requestId: 7, callId: 'offered', tool: 'list_arbiters',
        args: {}, modelProvider: 'deepseek', model: 'deepseek-chat' });
    assert.ok(replies.slice(0, 2).every(reply => /denied/.test(reply.error)));
    assert.equal(replies[2].result.success, true);
    assert.deepEqual(executions, [{ name: 'list_arbiters', args: {}, context: {
        actor: 'BrainBridgeWorker', modelProvider: 'deepseek', model: 'deepseek-chat', signal
    } }]);
});

test('V3 local fallback passes offered arbiter tools to the real local transport', async t => {
    const brain = Object.create(SOMArbiterV3.prototype);
    Object.assign(brain, { deepseekApiKey: '', ollamaEndpoint: 'http://127.0.0.1:11434', ollamaModel: 'fixture',
        triage: { classifyQuery: () => ({ complexity: 'SIMPLE', score: 0.1 }) },
        _resolveRequestedLobe: () => null });
    const offered = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        offered.push(JSON.parse(options.body).tools);
        return { ok: true, json: async () => ({ message: { content: 'fixture reply' } }) };
    });
    const context = { source: 'chat', quickResponse: true, forceLocal: true,
        tools: [{ name: 'list_arbiters', parameters: { type: 'object', properties: {} } }] };
    assert.equal((await brain.reason('Check the arbiters', context)).provider, 'local');
    assert.equal(offered[0][0].function.name, 'list_arbiters');
    await brain.reason('Check the arbiters', { ...context, deliberationOnly: true });
    assert.equal(offered[1], undefined);
});

test('concurrent load is deduplicated, unload waits for teardown and refuses in-flight use', async t => {
    const { loader, broker } = fixture(t);
    const [instance, same] = await Promise.all([loader.loadByFile('AnalystArbiter.js'), loader.loadForCapability('numeric-analysis')]);
    assert.ok(instance);
    assert.equal(same, instance);
    const realSummarize = instance.summarize.bind(instance);
    let finishCall;
    instance.summarize = async values => {
        await new Promise(resolve => { finishCall = resolve; });
        return realSummarize(values);
    };
    const call = loader.invoke('numeric-analysis', { values: [1, 3] });
    await assert.rejects(loader.unload('AnalystArbiter'), /busy/);
    finishCall();
    assert.equal((await call).data.mean, 2);

    const originalShutdown = instance.shutdown.bind(instance);
    let finishShutdown;
    instance.shutdown = async () => {
        await new Promise(resolve => { finishShutdown = resolve; });
        return originalShutdown();
    };
    broker.registerArbiter('AnalystArbiter', { instance, lobe: 'LOGOS', loadedBy: 'ArbiterLoader' });
    const unloading = loader.unload('AnalystArbiter');
    assert.ok(broker.getArbiter('AnalystArbiter'));
    await assert.rejects(loader.invoke('numeric-analysis', { values: [1] }), /before invoking/);
    finishShutdown();
    await unloading;
    assert.equal(broker.lobeIndex.get('LOGOS').has('AnalystArbiter'), false);
});

test('failed teardown cannot report success or allow reuse; retry may finish the same cleanup', async t => {
    const { loader, broker } = fixture(t);
    const instance = await loader.loadByFile('AnalystArbiter.js');
    const original = instance.shutdown;
    instance.shutdown = async () => false;
    await assert.rejects(loader.unload('AnalystArbiter'), /teardown did not complete/);
    assert.equal(loader.getInventory()['numeric-analysis'][0].status, 'cleanup_failed');
    assert.equal(broker.getArbiter('AnalystArbiter').instance, instance);
    assert.equal(await loader.loadByFile('AnalystArbiter.js'), null);
    await assert.rejects(loader.invoke('numeric-analysis', { values: [1] }), /before invoking/);
    instance.shutdown = original;
    assert.equal((await loader.unload('AnalystArbiter')).success, true);
});

test('CuriosityMind consumes a real queued review and journals static evidence, without training or model calls', async t => {
    const base = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(base, 'soma-toolbelt-review-'));
    t.after(async () => {
        const resolved = await fs.realpath(root);
        assert.equal(path.dirname(resolved), base);
        assert.match(path.basename(resolved), /^soma-toolbelt-review-/);
        await fs.rm(resolved, { recursive: true, force: true });
    });
    const forbidden = () => assert.fail('Catalog hints cannot trigger inference, learning or memory writes');
    const curiosity = Object.assign(Object.create(CuriosityEngine.prototype), {
        curiosityQueue: [], explorationHistory: new Map(), stats: { explorationsStarted: 0 },
        brain: { reason: forbidden }, workingMemory: { addDiscovery: forbidden, resolveWonder: forbidden },
        system: { mnemonicArbiter: { remember: forbidden } }, _triggerAutonomousLearning: forbidden,
        messageBroker: { publish: forbidden }
    });
    const [item] = await curiosity._getArbiterCuriosityTargets(1);
    assert.equal(item.type, 'arbiter_democking');
    assert.equal(item.verified, false);
    curiosity.curiosityQueue.push(item);
    assert.notEqual((await curiosity._getArbiterCuriosityTargets(1))[0]?.question, item.question);
    assert.equal(await curiosity.explore(), null);
    const mind = new CuriosityMind({ system: { curiosityEngine: curiosity, quadBrain: { reason: forbidden } },
        autoStart: false, paths: { state: path.join(root, 'state.json'), journal: path.join(root, 'journal.jsonl') } });
    mind._senseSelf = async () => [];
    mind.state.budget.day = new Date(mind.now()).toDateString();
    mind.state.budget.explorations = mind.limits.explorationsPerDay;
    const exhausted = await mind.tick({ force: 'explore' });
    assert.equal(exhausted.result.skipped, 'daily_exploration_budget');
    assert.equal(curiosity.curiosityQueue.length, 1);
    assert.equal(mind.readJournal().length, 0);
    const nextDay = new Date(mind.now());
    nextDay.setDate(nextDay.getDate() + 1);
    mind.now = () => nextDay.getTime();
    const result = await mind.tick({ force: 'explore' });
    assert.equal(result.action, 'explore');
    assert.equal(result.result.status, 'source_inspected');
    assert.equal(result.result.evidence, 'bounded_static_source_read');
    assert.equal(result.result.testsRun, false);
    assert.equal(result.result.runtimeVerified, false);
    assert.equal(result.result.journaled, true);
    assert.match(result.result.sources[0].sourceHash, /^[a-f0-9]{64}$/);
    assert.equal(result.result.sources[0].file, item.targetFile);
    assert.equal(mind.readJournal()[0].type, 'arbiter_source_review');
    const state = JSON.parse(await fs.readFile(mind.paths.state, 'utf8'));
    assert.deepEqual(state.arbiterReviewHistory, [item.question]);
    assert.equal(state.budget.arbiterReviews, 1);
    assert.equal(state.budget.explorations, 1);
    assert.equal(curiosity.stats.explorationsStarted, 0);
    assert.equal(curiosity.curiosityQueue.length, 0);
    assert.notEqual((await curiosity.takeArbiterReview(new Set(state.arbiterReviewHistory)))?.question, item.question);
    const missing = await reviewArbiterSource(process.cwd(), { type: 'arbiter_democking', arbiter: 'MissingFixtureArbiter' });
    assert.equal(missing.status, 'deferred');
    assert.equal(missing.runtimeVerified, false);

    const docs = path.join(root, 'docs', 'arbiters');
    await fs.mkdir(docs, { recursive: true });
    await fs.mkdir(path.join(root, 'arbiters'));
    await fs.writeFile(path.join(docs, 'FixtureArbiter.md'),
        '- **File**: `arbiters/FixtureArbiter.js`\n- **Fakes / Stubs Detected**: \u26a0 fixture');
    const target = { type: 'arbiter_democking', arbiter: 'FixtureArbiter', targetFile: '../outside.js' };
    const absent = await reviewArbiterSource(root, target);
    assert.equal(absent.status, 'deferred');
    assert.equal(absent.errorCode, 'ENOENT');
    await fs.writeFile(path.join(root, 'arbiters', 'FixtureArbiter.js'), 'export class FixtureArbiter { broken( }');
    const invalid = await reviewArbiterSource(root, target);
    assert.equal(invalid.status, 'source_inspected');
    assert.equal(invalid.sources[0].syntax, 'parse_error');
    assert.equal(invalid.sources[0].parseError.line, 1);
    assert.equal(invalid.runtimeVerified, false);
});

test('generic curiosity cannot starve the arbiter review slot', async () => {
    const queued = [];
    const engine = Object.assign(Object.create(CuriosityEngine.prototype), {
        curiosityQueue: [], knowledgeGaps: new Map(), interestingPatterns: new Map([
            ['one', 1], ['two', 1], ['three', 1], ['four', 1], ['five', 1]
        ]), stats: {}, addToCuriosityQueue: item => queued.push(item)
    });
    const questions = await engine.generateCuriousQuestions(5);
    assert.equal(questions.length, 5);
    assert.equal(queued[4].type, 'arbiter_democking');
});

test('inspection and engineering can dispatch discovery without widening a strict contract', async t => {
    const { system } = fixture(t);
    system.toolRegistry = await loadTools(system);
    const executor = Object.assign(Object.create(SomaAgenticExecutor.prototype), { system });
    const inspect = { metadata: { executionMode: 'inspect' } };
    const tools = ['list_arbiters', 'inspect_arbiter', 'audit_arbiters', 'arbiter_loader_health'];
    const offered = executor._getToolCollection(inspect);
    assert.ok(tools.every(name => offered.has(name)));
    assert.equal(offered.has('load_arbiter'), false);
    assert.equal(offered.has('edit_file'), false);
    assert.ok(tools.every(name => executor._getToolCollection({ category: 'engineering' }).has(name)));
    const strict = { metadata: { executionMode: 'inspect', goalContract: { strict: true, allowedTools: ['inspect_arbiter'] } } };
    assert.deepEqual([...executor._getToolCollection(strict).keys()], ['inspect_arbiter']);
    const result = await executor._dispatchTool({ tool: 'inspect_arbiter', args: { name: 'AdversarialSelfCorrectionArbiter' } }, strict);
    assert.equal(result.success, true);
    assert.match(result.content, /not approved/i);
    assert.doesNotMatch(result.content, /loadByFile/);
    assert.match(executor._compactObservation({ tool: 'inspect_arbiter', result }).result.content, /AdversarialSelfCorrectionArbiter/);
    executor.sessionTimeout = 5000;
    executor.maxIterations = 3;
    executor._callDirectAPI = async () => assert.fail('Literal inventory request should not depend on a model');
    const inspection = await runInspection(executor, createInspectionGoal('List your on-demand arbiters'));
    assert.equal(inspection.done, true);
    assert.deepEqual(inspection.toolsUsed, ['list_arbiters', 'record_observation']);
    assert.match(inspection.summary, /evidence-id-overlap.*not a runtime test/);
});
