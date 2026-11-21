import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { InteractiveAgenticBridge } from '../core/InteractiveAgenticBridge.js';
import { SomaAgenticExecutor, selectDistinctInspectionRecovery } from '../core/SomaAgenticExecutor.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { inspectionSignature } from '../core/AgenticExecutionPolicy.js';
import { parseTestExecutionRequest } from '../core/TestExecutionRequest.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';

const root = process.cwd();

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(root, 'data', 'verification-followthrough-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const store = new ExecutionJobStore({ root: directory, logger: { log() {}, warn() {} } });
    const executor = new SomaAgenticExecutor();
    executor.initialize({ jobStore: store, system: {}, brain: { name: 'controlled-test-model' } });
    executor._callDirectAPI = () => assert.fail('A bound test request must not ask a model what to do');
    const bridge = new InteractiveAgenticBridge({ system: { agenticExecutor: executor, executionJobStore: store } });
    const replies = [];
    const msg = { id: randomUUID(), channelId: 'test-channel', author: { id: 'owner', username: 'Owner' },
        reply: async text => { replies.push(text.content ?? text); return { id: String(replies.length) }; } };
    return { directory, store, executor, bridge, msg, replies };
}

function scopedHistory(content) {
    return { userId: 'owner', selfUserId: 'self', runningHistory: [
        { authorId: 'owner', content: 'Please check the bridge', bot: false, createdAt: Date.now() - 2000 },
        { authorId: 'self', content, bot: true, isSelf: true, createdAt: Date.now() - 1000 },
    ] };
}

test('the exact vague request asks for its target before creating any job', async t => {
    const { bridge, msg, store, replies } = await fixture(t);
    assert.equal(bridge.isDirective('Ok run the test'), true);
    const result = await bridge.handleDiscordDirective(msg, 'Ok run the test', { isAdmin: true });
    assert.equal(result.error, 'test_target_required');
    assert.equal(store.listJobs().length, 0);
    assert.match(replies[0], /Which test should I run/);
    assert.doesNotMatch(replies.join(' '), /Initiated|Completed/);
});

test('test follow-ups bind only a fresh same-user proposal from SOMA, never an unrelated source file', () => {
    const bridge = new InteractiveAgenticBridge();
    const context = scopedHistory('I can inspect core/SomaAgenticExecutor.js and run `tests/max-cluster-bridge.test.mjs`.');
    assert.deepEqual(bridge.resolveTask('Ok run the test', context).testFiles, ['tests/max-cluster-bridge.test.mjs']);
    const cases = [
        { ...context, userId: 'stranger' },
        { ...context, runningHistory: [context.runningHistory[0], { ...context.runningHistory[1], authorId: 'other-bot' }] },
        { ...context, runningHistory: [context.runningHistory[0], { ...context.runningHistory[1], createdAt: Date.now() - 11 * 60000 }] },
        scopedHistory('I can check the bridge later.'),
    ];
    for (const candidate of cases) assert.equal(bridge.resolveTask('Ok run the test', candidate).needsClarification, true);
});

test('an explicit target runs once through the real test tool and persists actual passing output', async t => {
    const { directory, bridge, executor, msg, store, replies } = await fixture(t);
    executor.brain = null;
    const target = path.join(directory, 'passing.test.mjs');
    await fs.writeFile(target, "import test from 'node:test';\ntest('real passing sentinel', () => {});\n");
    const request = `Run the test "${target}"`;
    const result = await bridge.handleDiscordDirective(msg, request, { isAdmin: true });
    assert.equal(result.result.state, 'completed');
    assert.equal(result.result.iterations, 1);
    assert.deepEqual(result.result.toolsUsed, ['run_tests']);
    assert.match(result.result.result, /real passing sentinel/);
    assert.match(result.result.result, /No code was changed/);
    const job = store.listJobs()[0];
    assert.equal(job.verification.passed, true);
    assert.equal(job.metadata.verificationRequest.testFiles[0], target.replace(/\\/g, '/'));
    assert.equal(job.metadata.goalContract.strict, true);
    assert.deepEqual(job.metadata.goalContract.allowedTools, ['run_tests']);
    assert.equal(result.goal.metadata.expectedArtifact, undefined);
    assert.match(replies.at(-1), /Task Completed/);
    assert.equal((await bridge.handleDiscordDirective(msg, request, { isAdmin: true })).deduplicated, true);
});

test('a fresh contextual approval runs its real test instead of listing any files', async t => {
    const { directory, bridge, msg } = await fixture(t);
    const target = path.join(directory, 'bridge.test.mjs');
    await fs.writeFile(target, "import test from 'node:test';\ntest('context binding sentinel', () => {});\n");
    const result = await bridge.handleDiscordDirective(msg, 'Ok run the test', {
        ...scopedHistory(`I can run the bridge test "${target}".`), isAdmin: true,
    });
    assert.equal(result.result.state, 'completed');
    assert.deepEqual(result.result.toolsUsed, ['run_tests']);
});

test('a real failed test is reported as failed, never repaired or retried automatically', async t => {
    const { directory, bridge, msg, store, replies } = await fixture(t);
    const target = path.join(directory, 'failing.test.mjs');
    const source = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('real failing sentinel', () => assert.equal(1, 2));\n";
    await fs.writeFile(target, source);
    const result = await bridge.handleDiscordDirective(msg, `Run "${target}"`, { isAdmin: true });
    assert.equal(result.result.state, 'failed');
    assert.equal(result.result.stopReason, 'tests_failed');
    assert.equal(result.result.iterations, 1);
    assert.equal(store.listJobs()[0].verification.passed, false);
    assert.match(result.result.result, /real failing sentinel/);
    assert.doesNotMatch(replies.at(-1), /Task Completed/);
    assert.equal(await fs.readFile(target, 'utf8'), source);
});

test('out-of-workspace targets fail closed without starting a process', async t => {
    const { bridge, msg } = await fixture(t);
    const outside = path.join(os.tmpdir(), `outside-${randomUUID()}.test.mjs`);
    await fs.writeFile(outside, "throw new Error('outside test must not execute');\n");
    t.after(() => fs.rm(outside, { force: true }));
    const result = await bridge.handleDiscordDirective(msg, `Run "${outside}"`, { isAdmin: true });
    assert.equal(result.error, 'target_preflight_failed');
});

test('missing, fake and late results cannot complete a test job', async t => {
    const { directory, bridge, executor, msg } = await fixture(t);
    const target = path.join(directory, 'mocked.test.mjs');
    await fs.writeFile(target, 'export {};\n');
    executor._dispatchTool = async () => ({ passed: true, exitCode: 0 });
    let result = await bridge.handleDiscordDirective(msg, `Run "${target}"`, { isAdmin: true });
    assert.equal(result.result.state, 'failed');
    const controller = new AbortController();
    executor._dispatchTool = async call => {
        controller.abort();
        return { testFile: call.args.testFile, passed: true, exitCode: 0, output: 'late passing output' };
    };
    result = await bridge.handleDiscordDirective({ ...msg, id: randomUUID() }, `Run "${target}"`, { isAdmin: true, signal: controller.signal });
    assert.equal(result.result.state, 'cancelled');
    assert.equal(result.result.verification.passed, false);
});

test('unprivileged users cannot turn a test request into code execution', async t => {
    const { bridge, msg, store } = await fixture(t);
    const result = await bridge.handleDiscordDirective(msg, 'Run tests/example.test.mjs', { isAdmin: false });
    assert.equal(result.error, 'admin_required');
    assert.equal(store.listJobs().length, 0);
});

test('recovery ignores hidden and generated directories even when they fill the old root listing', () => {
    const names = ['-', '.agents', '.arbiter-state', '.claude', '.dream-state', '.gemini', '.git', '.max', 'node_modules'];
    const result = selectDistinctInspectionRecovery({}, [{ tool: 'list_files', args: { directory: '.' },
        result: { path: '.', files: [...names.map(name => ({ name, type: 'dir' })), { name: 'tests', type: 'dir' }] } }]);
    assert.equal(result.args.directory, './tests');
    assert.equal(inspectionSignature('list_files', {}), inspectionSignature('list_files', { directory: './' }));
    assert.equal(inspectionSignature('list_files', {}), inspectionSignature('list_files', { directory: root }));
});

test('generic engineering stops a successful nonempty listing loop after two calls and preserves observations', async t => {
    const { executor } = await fixture(t);
    const id = `loop-regression-${randomUUID()}`;
    const ledger = path.join(root, 'data', 'goal-progress', `${id}.observations.jsonl`);
    t.after(() => fs.rm(ledger, { force: true }));
    executor._deliberateSelection = async () => ({ approved: true });
    executor._recallMemories = async () => [];
    executor._loadGoalAutopsy = async () => null;
    executor._callDirectAPI = async () => ({ text: 'TOOL: list_files\nARGS: {"directory":"."}' });
    let lists = 0;
    executor._tools.list_files.execute = async () => { lists++; return { path: '.', files: [{ name: 'tests', type: 'dir' }] }; };
    const result = await executor.execute({ id, title: `Listing regression ${id}`, description: 'Run a test',
        source: 'user', category: 'engineering', metadata: { goalContract: { allowedTools: ['list_files'] } } });
    assert.equal(result.state, 'blocked', JSON.stringify(result));
    assert.equal(result.stopReason, 'inspection_no_progress');
    assert.equal(lists, 2);
    assert.equal(result.needsContinuation, false);
    assert.equal(result.continuationFile, null);
    assert.equal((await fs.readFile(ledger, 'utf8')).trim().split('\n').length, 2);
});

test('read-only inspection also stops nonempty repetition instead of consuming fifteen steps', async t => {
    const { executor, directory } = await fixture(t);
    executor.inspectionRoot = path.join(directory, 'inspection');
    await fs.mkdir(executor.inspectionRoot);
    await fs.writeFile(path.join(executor.inspectionRoot, 'fixture.bin'), 'not a source file');
    executor._callDirectAPI = async () => ({ text: 'TOOL: list_files\nARGS: {"directory":"."}' });
    const result = await executor.execute({ id: randomUUID(), title: 'Inspect the codebase architecture',
        description: 'Inspect the codebase architecture', metadata: { executionMode: 'inspect' } });
    assert.equal(result.state, 'blocked');
    assert.equal(result.stopReason, 'inspection_no_progress');
    assert.equal(result.observations.length, 1);
    assert.equal(result.observations[0].tool, 'list_files');
    assert.equal(result.observations[0].result.files[0].name, 'fixture.bin');
});

test('a resumed inspection cannot reset its exhausted action budget by changing directories', async t => {
    const { executor } = await fixture(t);
    const id = `resume-loop-${randomUUID()}`;
    const progress = path.join(root, 'data', 'goal-progress', `${id}.json`);
    t.after(() => fs.rm(progress, { force: true }));
    await fs.writeFile(progress, JSON.stringify({ totalIterations: 30,
        recentObservations: Array.from({ length: 6 }, (_, index) => ({ step: index + 1,
            tool: 'list_files', args: { directory: `earlier-${index}` }, result: { files: [] } })) }));
    executor._deliberateSelection = async () => ({ approved: true });
    executor._recallMemories = async () => [];
    executor._loadGoalAutopsy = async () => null;
    executor._callDirectAPI = async () => ({ text: 'TOOL: list_files\nARGS: {"directory":"different-again"}' });
    executor._tools.list_files.execute = () => assert.fail('Exhausted inspection must not execute more listings');
    const result = await executor.execute({ id, title: `Resume ${id}`, description: 'Inspect requested target',
        source: 'user', metadata: { goalContract: { allowedTools: ['list_files'] } } });
    assert.equal(result.state, 'blocked');
    assert.equal(result.stopReason, 'inspection_no_progress');
    assert.equal(result.iterations, 0);
    assert.equal(result.totalIterations, 30);
    assert.equal(result.needsContinuation, false);
});

test('test parsing does not silently discard a compound repair or shell command', () => {
    assert.equal(parseTestExecutionRequest('Run tests/example.test.mjs then edit core/Foo.js'), null);
    assert.equal(parseTestExecutionRequest('Run tests/example.test.mjs && deploy'), null);
    assert.equal(parseTestExecutionRequest('Run server/main.js'), null);
    assert.equal(parseTestExecutionRequest('Run tests/example.test.mjs and core/Server.js'), null);
    assert.deepEqual(parseTestExecutionRequest('Ok lets run the test'), { testFiles: [] });
});

test('real inbound Discord dispatch runs a bound test without chat, bridge-status substitution, or persistent task intake', async t => {
    const { directory, executor, store, msg, replies } = await fixture(t);
    const target = path.join(directory, 'inbound-bridge.test.mjs');
    await fs.writeFile(target, "import test from 'node:test';\ntest('inbound execution sentinel', () => {});\n");
    const system = { agenticExecutor: executor, executionJobStore: store,
        goalPlanner: { createGoal: () => assert.fail('Verification must not become an open-ended background goal') } };
    const arbiter = new DiscordArbiter({ masterId: 'owner', system,
        brain: { processQuery: () => assert.fail('A bound test must not become conversational promises') } });
    arbiter.client = { user: { id: 'self' } };
    arbiter._recordDiscordInteraction = async () => {};
    const history = new Map([
        ['previous-human', { author: { id: 'owner', bot: false }, content: 'Please check the MAX bridge', createdTimestamp: Date.now() - 2000 }],
        ['proposal', { author: { id: 'self', bot: true }, content: `I can run the bridge test "${target}".`, createdTimestamp: Date.now() - 1000 }],
    ]);
    await arbiter._handleIncomingMessage({ ...msg, content: 'Run the test',
        channel: { messages: { fetch: async () => history }, sendTyping: () => assert.fail('No conversation should start') } });
    const job = store.listJobs()[0];
    assert.equal(job.status, 'completed');
    assert.deepEqual(job.toolsUsed, ['run_tests']);
    assert.match(replies.at(-1), /inbound execution sentinel/);
    assert.equal(job.metadata.verificationRequest.testFiles[0], target.replace(/\\/g, '/'));
});
