import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { isReaChatRequest, extractReaTarget, startReaChatJob, runReaChatJob } from '../core/ReaChatWorkflow.js';
import { runReaProject, reaProjectDigest } from '../core/ReaProjectRunner.js';
import { attemptReaPatch, defaultPropose } from '../core/ReaPatchLane.js';
import { createHash } from 'node:crypto';
import LatencySpine from '../core/LatencySpine.js';

test('Command Bridge chat route dispatches REA intent before conversational reasoning', async t => {
    const express = (await import('express')).default;
    const somaRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express();
    app.use(express.json());
    const latencySpine = new LatencySpine();
    latencySpine._sloCallbackWired = true;
    const system = { communicationHub: {}, latencySpine,
        quadBrain: { reason: () => { throw new Error('chat model must not answer an ungrounded REA request'); } } };
    app.use('/api/soma', somaRoutes(system));
    const server = await new Promise(resolve => {
        const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Hey, can you reverse engineer an unknown app?' })
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.metadata.brain, 'REA_WORKFLOW');
    assert.equal(payload.metadata.needsTarget, true);
    assert.equal(payload.metadata.jobId, null);
});

test('natural-language REA request is recognized without a slash and missing target does not create a job', async () => {
    assert.equal(isReaChatRequest('Hey, can you reverse engineer xyz?'), true);
    assert.equal(extractReaTarget('Reverse engineer "C:\\Apps\\My App" please'), 'C:\\Apps\\My App');
    let created = false;
    const result = await startReaChatJob({ message: 'Hey, can you reverse engineer an unknown app?',
        system: {}, store: { createJob: () => { created = true; } } });
    assert.equal(result.needsTarget, true);
    assert.equal(created, false);
});

test('REA chat request initializes a late-loading arbiter before reporting unavailable', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-late-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, 'app');
    await fs.mkdir(target);
    let initialized = false;
    const system = { reverseEngineeringArbiter: { ready: false,
        initialize: async function () { initialized = true; this.ready = true; },
        analyzeApplication: async () => ({}) }, agenticExecutor: { execute: async () => ({}) } };
    const started = await startReaChatJob({ system, message: 'Reverse engineer this app', targetPath: target,
        store: new ExecutionJobStore({ root }), projectsRoot: path.join(root, 'projects'), defer: () => {} });
    assert.equal(initialized, true);
    assert.equal(started.status, 'queued');
});

test('REA chat job persists evidence, stages source, and requires Docker receipt after an edit', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-chat-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, 'sample app');
    const projectsRoot = path.join(root, 'projects');
    const evidenceDir = path.join(root, 'evidence');
    await fs.mkdir(target, { recursive: true });
    await fs.mkdir(evidenceDir);
    await fs.writeFile(path.join(target, 'index.js'), 'export const value = 1;\n');
    const evidencePath = path.join(evidenceDir, 'rea-ev_abc123.json');
    await fs.writeFile(evidencePath, JSON.stringify({ evidence_id: 'ev_abc123', normalized_result: { files: 1 } }));
    const store = new ExecutionJobStore({ root });
    let queued;
    const system = {
        reverseEngineeringArbiter: { ready: true, analyzeApplication: async ({ targetPath }) => {
            assert.equal(targetPath, target);
            return { success: true, evidenceId: 'ev_abc123', evidencePath };
        } },
        agenticExecutor: { execute: async goal => {
            assert.equal(goal.metadata.goalContract.strict, true);
            assert.equal(goal.metadata.goalContract.allowedTools.includes('shell_exec'), false);
            assert.equal(goal.metadata.goalContract.allowedTools.includes('run_isolated_project'), true);
            assert.equal(await fs.readFile(path.join(goal.metadata.targetDir, 'index.js'), 'utf8'), 'export const value = 1;\n');
            await fs.writeFile(path.join(goal.metadata.targetDir, 'index.js'), 'export const value = 2;\n');
            await fs.writeFile(path.join(goal.metadata.targetDir, 'analysis.md'), 'REA found a simple exported value and the staged fix changes it to two.');
            const runPath = path.join(evidenceDir, 'rea-run-test.json');
            await fs.writeFile(runPath, JSON.stringify({ receiptId: 'rea-run-test', projectDir: path.normalize(goal.metadata.targetDir),
                sourceDigest: await reaProjectDigest(goal.metadata.targetDir), passed: true, isolation: 'docker', network: 'none' }));
            return { success: true, state: 'completed', toolsUsed: ['write_file', 'run_isolated_project'],
                observations: [{ tool: 'run_isolated_project', result: { passed: true, evidencePath: runPath } }] };
        } }
    };
    const started = await startReaChatJob({ system, message: 'Reverse engineer and fix this app', targetPath: target,
        store, projectsRoot, defer: fn => { queued = fn; } });
    assert.equal(store.getJob(started.jobId).status, 'queued');
    await queued();
    const final = store.getJob(started.jobId);
    assert.equal(final.status, 'completed');
    assert.equal(final.verification.changedFiles.includes('index.js'), true);
    assert.equal(final.verification.isolatedRuns.length, 1);
    assert.equal(final.evidence[0].evidenceId, 'ev_abc123');
    assert.equal(await fs.readFile(path.join(target, 'index.js'), 'utf8'), 'export const value = 1;\n');
});

test('REA chat job fails closed when edited source has no Docker execution receipt', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-no-run-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, 'app');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'index.js'), 'export default 1;');
    const evidencePath = path.join(root, 'rea.json');
    await fs.writeFile(evidencePath, JSON.stringify({ evidence_id: 'ev_123abc', normalized_result: {} }));
    const store = new ExecutionJobStore({ root });
    let queued;
    const system = { reverseEngineeringArbiter: { ready: true, analyzeApplication: async () => ({ success: true, evidenceId: 'ev_123abc', evidencePath }) },
        agenticExecutor: { execute: async goal => {
            await fs.writeFile(path.join(goal.metadata.targetDir, 'index.js'), 'export default 2;');
            await fs.writeFile(path.join(goal.metadata.targetDir, 'analysis.md'), 'This is an evidence-backed analysis of the source and the intended change.');
            return { success: true, state: 'completed', observations: [] };
        } } };
    const started = await startReaChatJob({ system, message: 'Reverse engineer and fix it', targetPath: target,
        store, projectsRoot: path.join(root, 'projects'), defer: fn => { queued = fn; } });
    await queued();
    const final = store.getJob(started.jobId);
    assert.equal(final.status, 'failed');
    assert.equal(final.stopReason, 'isolated_execution_missing_or_failed');
});

test('isolated project runner uses no network or host shell and saves a terminal receipt', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-docker-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const project = path.join(root, 'rea-chat-test');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'app.test.mjs'), 'import test from "node:test"; test("ok", () => {});');
    let args, options;
    const spawnImpl = (_docker, suppliedArgs, suppliedOptions) => {
        args = suppliedArgs;
        options = suppliedOptions;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        queueMicrotask(() => { child.stdout.write('1 test passed'); child.emit('close', 0); });
        return child;
    };
    const result = await runReaProject({ projectDir: project, projectsRoot: root, testFile: 'app.test.mjs',
        evidenceDir: path.join(root, 'evidence'), dockerExecutable: 'docker', spawnImpl });
    assert.equal(result.passed, true);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2), ['--network', 'none']);
    assert.equal(args.includes('--read-only'), true);
    assert.equal(args.includes('app.test.mjs'), true);
    assert.equal(JSON.parse(await fs.readFile(result.evidencePath, 'utf8')).isolation, 'docker');
});

test('bounded REA patch requires a failing baseline, hash-matched source edit, and passing candidate', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-patch-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const projectDir = path.join(root, 'project');
    await fs.mkdir(projectDir);
    const before = 'export function add(a,b){return a-b;}';
    const after = 'export function add(a,b){return a+b;}';
    await fs.writeFile(path.join(projectDir, 'index.mjs'), before);
    await fs.writeFile(path.join(projectDir, 'index.test.mjs'), 'test add');
    let runs = 0;
    const runProject = async ({ projectDir: dir }) => {
        runs++;
        const passed = (await fs.readFile(path.join(dir, 'index.mjs'), 'utf8')) === after;
        const receiptId = `run-${runs}`;
        const evidencePath = path.join(root, `${receiptId}.json`);
        await fs.writeFile(evidencePath, JSON.stringify({ receiptId, projectDir: dir, sourceDigest: await reaProjectDigest(dir),
            isolation: 'docker', network: 'none', passed }));
        return { receiptId, evidencePath, passed, output: passed ? '# pass 1' : 'not ok 1\n# fail 1' };
    };
    const result = await attemptReaPatch({ projectDir, message: 'fix add', evidence: { evidence_id: 'ev_123', normalized_result: {} },
        sourceFiles: new Map([['index.mjs', createHash('sha256').update(before).digest('hex')], ['index.test.mjs', 'test-hash']]),
        propose: async () => JSON.stringify({ analysis: 'The implementation subtracts instead of adding, contradicting the existing test.',
            patches: [{ path: 'index.mjs', oldSha256: createHash('sha256').update(before).digest('hex'), content: after }],
            testFile: 'index.test.mjs' }), runProject });
    assert.equal(result.completed, true);
    assert.equal(runs, 2);
    assert.equal(await fs.readFile(path.join(projectDir, 'index.mjs'), 'utf8'), after);
    assert.match(await fs.readFile(result.analysisPath, 'utf8'), /REA evidence: ev_123/);
});

test('bounded REA patch rejects off-scope or stale-hash proposals without editing', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-scope-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'index.mjs');
    await fs.writeFile(file, 'export default 1;');
    await fs.writeFile(path.join(root, 'index.test.mjs'), 'test');
    const result = await attemptReaPatch({ projectDir: root, message: 'fix code',
        evidence: { evidence_id: 'ev_123', normalized_result: {} },
        sourceFiles: new Map([['index.mjs', 'hash'], ['index.test.mjs', 'hash']]),
        propose: async () => JSON.stringify({ analysis: 'A change is needed and should remain within the staged project.',
            patches: [{ path: '../core/SomaAgenticExecutor.js', oldSha256: 'bad', content: 'bad' }], testFile: 'index.test.mjs' }),
        runProject: async () => ({ passed: false, output: 'not ok 1\n# fail 1', receiptId: 'baseline' }) });
    assert.equal(result.completed, false);
    assert.equal(result.reason, 'patch_scope_or_hash_failed');
    assert.equal(await fs.readFile(file, 'utf8'), 'export default 1;');
});

test('bounded REA proposal uses local coder and sends hashes and source without invoking cloud', async () => {
    const calls = [];
    const proposal = { analysis: 'The function subtracts instead of adding; the existing test expects a sum.',
        patches: [{ path: 'index.mjs', oldSha256: 'abc', content: 'export const add = (a,b) => a+b;' }], testFile: 'index.test.mjs' };
    const response = await defaultPropose({ system: {}, message: 'Fix the add function',
        evidence: { evidence_id: 'ev_local', normalized_result: { language: 'JavaScript' } },
        files: { 'index.mjs': { content: 'export const add = (a,b) => a-b;', sha256: 'abc' } },
        fetchImpl: async (url, options) => {
            calls.push({ url, options });
            return { ok: true, json: async () => ({ response: JSON.stringify(proposal) }) };
        } });
    assert.equal(JSON.parse(response).patches[0].oldSha256, 'abc');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/generate');
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.format, 'json');
    assert.equal(body.stream, false);
    assert.match(body.prompt, /ev_local/);
    assert.match(body.prompt, /a-b/);
});

test('rejected bounded repair ends the job without spending executor steps or changing the source', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-rejected-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, 'target');
    const projectDir = path.join(root, 'projects', 'job');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'index.mjs'), 'export const value = 1;');
    await fs.writeFile(path.join(target, 'index.test.mjs'), 'test("value", () => {});');
    const evidencePath = path.join(root, 'rea.json');
    await fs.writeFile(evidencePath, JSON.stringify({ evidence_id: 'ev_rejected', normalized_result: {} }));
    const store = new ExecutionJobStore({ root });
    store.createJob({ jobId: 'job', task: 'Reverse engineer and fix the app', mode: 'modify', source: 'command_bridge_rea' });
    let executorCalled = false;
    const system = { reverseEngineeringArbiter: { analyzeApplication: async () => ({ success: true,
        evidenceId: 'ev_rejected', evidencePath }) }, agenticExecutor: { execute: async () => { executorCalled = true; } } };
    const result = await runReaChatJob({ system, jobStore: store, jobId: 'job',
        message: 'Reverse engineer and fix the app', target, projectDir,
        method: ['analyzeApplication', { targetPath: target }],
        patchLane: async () => ({ completed: false, reason: 'patch_scope_or_hash_failed',
            baseline: { passed: false, receiptId: 'baseline-rejected', evidencePath: path.join(root, 'baseline.json') } }) });
    assert.equal(result.status, 'blocked');
    assert.equal(result.stopReason, 'bounded_patch_rejected');
    assert.equal(result.evidence[1].receiptId, 'baseline-rejected');
    assert.equal(executorCalled, false);
    assert.equal(await fs.readFile(path.join(projectDir, 'index.mjs'), 'utf8'), 'export const value = 1;');
});

test('local binary inspection uses native fallback and completes from persisted REA evidence', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rea-binary-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, 'sample.exe');
    await fs.writeFile(target, 'test binary placeholder');
    const evidencePath = path.join(root, 'rea.json');
    await fs.writeFile(evidencePath, JSON.stringify({ evidence_id: 'ev_binary123',
        normalized_result: { summary: { format: 'PE' }, limitations: ['test fixture'] } }));
    const store = new ExecutionJobStore({ root });
    let queued, calls = [];
    const system = { reverseEngineeringArbiter: { ready: true,
        inspectManagedArtifact: async () => { calls.push('managed'); return { success: false, error: 'not managed' }; },
        inspectBinary: async () => { calls.push('native'); return { success: true, evidenceId: 'ev_binary123', evidencePath }; } },
        agenticExecutor: { execute: () => { throw new Error('inspection must not use free-form executor'); } } };
    const started = await startReaChatJob({ system, message: 'Reverse engineer this binary', targetPath: target,
        store, projectsRoot: path.join(root, 'projects'), defer: fn => { queued = fn; } });
    await queued();
    const final = store.getJob(started.jobId);
    assert.equal(final.status, 'completed');
    assert.equal(final.stopReason, 'rea_inspection_verified');
    assert.deepEqual(calls, ['managed', 'native']);
    assert.equal(final.evidence[0].evidenceId, 'ev_binary123');
    assert.match(await fs.readFile(path.join(root, 'projects', started.jobId, 'analysis.md'), 'utf8'), /"format":"PE"/);
});
