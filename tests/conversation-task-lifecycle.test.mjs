import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { ConversationTaskState, contextualEditRequest } from '../core/ConversationTaskState.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import express from 'express';
import LatencySpine from '../core/LatencySpine.js';

const require = createRequire(import.meta.url);
const GoalPlanner = require('../arbiters/GoalPlannerArbiter.cjs');
const AutonomousHeartbeat = require('../server/services/AutonomousHeartbeat.cjs');
const exec = promisify(execFile);
const owner = { id: 'owner', owner: true, private: true };
const action = (tool, args) => `TOOL: ${tool}\nARGS: ${JSON.stringify(args)}`;

async function harness(t) {
    const fixturePrefix = path.join(process.cwd(), 'core', 'task-lifecycle-fixture-');
    const root = await fs.mkdtemp(fixturePrefix);
    const source = path.join(root, 'worker.mjs'), testFile = path.join(root, 'worker.test.mjs');
    await fs.writeFile(source, 'export const route = type => "guild";\n');
    await fs.writeFile(testFile, 'import assert from "node:assert/strict";\nimport { route } from "./worker.mjs";\nassert.equal(route("dm"), "dm");\nassert.equal(route("guild"), "guild");\n');
    const planner = new GoalPlanner({ dataDir: path.join(root, 'goals') });
    planner.learningSpine = { recordGoalOutcome() { return null; } };
    const executor = new SomaAgenticExecutor({ maxIterations: 10, sessionTimeout: 5000 });
    executor.inspectionRoot = root;
    executor.brain = {}; executor.goalPlanner = planner;
    const store = new ExecutionJobStore({ root }); executor.jobStore = store;
    const safe = candidate => {
        const resolved = path.resolve(root, candidate);
        assert.ok(resolved.startsWith(root + path.sep), 'fixture tools cannot leave their workspace');
        return resolved;
    };
    let inspected = false;
    const tool = (description, parameters, execute) => ({ description, parameters: { type: 'object', properties: parameters }, execute });
    executor._tools = {
        read_file: tool('Read actual fixture source', { path: { type: 'string' } }, async ({ path: p }) => {
            inspected = true; return { success: true, path: safe(p), content: await fs.readFile(safe(p), 'utf8') };
        }),
        modify_code: tool('Apply an exact fixture edit', { filepath: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } }, async ({ filepath, from, to }) => {
            assert.equal(inspected, true, 'must read the current source before editing');
            const current = await fs.readFile(safe(filepath), 'utf8'); assert.ok(current.includes(from));
            await fs.writeFile(safe(filepath), current.replace(from, to)); return { success: true, filepath: safe(filepath) };
        }),
        verify_syntax: tool('Run an actual syntax check', { filePath: { type: 'string' } }, async ({ filePath }) => {
            try { await exec(process.execPath, ['--check', safe(filePath)]); return { valid: true, filePath: safe(filePath) }; }
            catch (e) { return { valid: false, output: e.stderr }; }
        }),
        run_tests: tool('Run the actual regression test', { testFile: { type: 'string' } }, async ({ testFile: p }) => {
            try { const result = await exec(process.execPath, [safe(p)]); return { passed: true, output: result.stdout || 'Regression assertions passed' }; }
            catch (e) { return { passed: false, output: e.stderr }; }
        }),
    };
    const system = { ready: true, agenticExecutor: executor, goalPlanner: planner, executionJobStore: store,
        quadBrain: { reason() { throw new Error('No language-only fallback allowed'); } } };
    executor.system = system;
    system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
    const restart = () => {
        system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(root, 'transactions.jsonl') }).initialize(system);
        system.chatRuntime = new ChatRuntimeAdapter({ system });
    };
    restart();
    const arbiter = new DiscordArbiter({ masterId: 'owner' }); arbiter.system = system;
    arbiter._recordDiscordInteraction = async () => {};
    let messageId = 0;
    const discord = async (content, overrides = {}) => {
        const replies = [];
        const msg = { id: `m${++messageId}`, channelId: 'channel', guildId: 'guild', author: { id: 'owner' },
            reply: async payload => { replies.push(typeof payload === 'string' ? payload : payload.content); return { edit: async payload => replies.push(payload.content) }; }, ...overrides };
        const result = await arbiter._handleDiscordCommand(msg, content);
        return { ...result, replies, msg };
    };
    const chat = (message, options = {}) => system.chatRuntime.handle({ channel: 'web_chat', message, sessionId: 'web-task',
        trustedActionAuthority: true, options: { conversationActor: owner }, ...options });
    t.after(async () => {
        for (const timer of [planner.planningInterval, planner.monitoringInterval, planner.autoSaveInterval]) clearInterval(timer);
        // The production executor persists progress in its canonical workspace.
        // Remove only exact fixture goal IDs, never a shared directory.
        for (const goal of planner.goals.values()) for (const suffix of ['.json', '.observations.jsonl']) {
            await fs.rm(path.join(process.cwd(), 'data', 'goal-progress', goal.id + suffix), { force: true });
        }
        assert.ok(path.resolve(root).startsWith(fixturePrefix));
        await fs.rm(root, { recursive: true, force: true });
    });
    return { root, source, testFile, planner, executor, system, store, arbiter, discord, chat, restart };
}

test('contextual edit wording distinguishes authorization from discussion', () => {
    for (const text of ['now fix it', 'Can you make those changes?', 'Actually, focus on DMs. Then fix it.', 'run the tests']) assert.equal(contextualEditRequest(text), true, text);
    for (const text of ['I already tried to fix it', 'I love that idea', 'make this poem funnier', 'what would fixing it involve?', "actually, do not fix it", 'new task: fix a different worker']) assert.equal(contextualEditRequest(text), false, text);
});

test('one Discord task survives a restart, accepts a correction, edits real source and verifies it', async t => {
    const h = await harness(t);
    const first = await h.discord('Read worker.mjs');
    assert.equal(first.success, true);
    const before = [...h.system.conversationTasks.tasks.values()][0];
    assert.equal(before.phase, 'inspection'); assert.ok(before.evidence.some(e => /worker\.mjs/.test(e.path)));
    h.restart();
    const queued = await h.discord('Actually, focus on DMs. Then fix it.');
    assert.equal(queued.result.queued, true);
    const task = queued.result.conversationTask;
    assert.equal(task.id, before.id);
    const goal = h.planner.goals.get(task.goalId);
    assert.match(goal.description, /Read worker.mjs/); assert.match(goal.description, /focus on DMs/);
    assert.match(goal.description, /Historical source references/);
    const corrected = await h.discord('actually, preserve the guild behavior too');
    assert.equal(corrected.result.goalId, goal.id); assert.equal(h.planner.goals.size, 1);
    assert.match(goal.description, /preserve the guild behavior/);
    assert.equal(goal.metadata.conversationTask.revision, 3);
    await h.discord('Read worker.mjs');
    const supported = [...h.system.conversationTasks.tasks.values()][0];
    assert.equal(supported.id, before.id); assert.equal(supported.phase, 'engineering');
    assert.equal(supported.revision, 3, 'a supporting source read must not replace an active edit task');
    assert.equal((await h.discord('is it done?')).result.done, false, 'queued is not completed');
    const steps = [action('read_file', { path: h.source }),
        action('modify_code', { filepath: h.source, from: 'type => "guild"', to: 'type => type === "dm" ? "dm" : "guild"' }),
        action('verify_syntax', { filePath: h.source }), action('run_tests', { testFile: h.testFile }),
        'DONE: yes\nRESULT: Fixed DM routing and preserved guild routing; regression assertions pass.\nFALSIFICATION_TEST: worker.test.mjs passes after the code change and syntax check.\nTEST_RESULT: true'];
    h.executor._callDirectAPI = async () => ({ text: steps.shift() || 'BLOCKED: unexpected extra step', provider: 'deepseek' });
    if (goal.status === 'pending') await h.planner.startGoal(goal.id);
    assert.equal(goal.status, 'active');
    const heartbeat = Object.create(AutonomousHeartbeat.prototype);
    heartbeat.system = h.system; heartbeat.logger = console;
    heartbeat._writeExecutionReceipt = async (_goal, result, details) => {
            const receiptPath = path.join(h.root, 'settlement.json');
            await fs.writeFile(receiptPath, JSON.stringify({ result, details })); return { path: receiptPath, receipt: { result, details } };
    };
    const settled = await heartbeat._settleConversationTask(goal, await h.executor.execute(goal));
    assert.equal(settled.execResult.done, true, JSON.stringify(settled.execResult));
    assert.equal(settled.complete, true, JSON.stringify(settled.completion));
    await exec(process.execPath, [h.testFile]);
    h.planner.goals.clear(); h.planner.completedGoals = [];
    h.planner._loadFromDisk();
    assert.equal(h.planner.goals.get(goal.id)?.metadata.conversationTask.id, before.id);
    h.restart();
    const status = await h.discord('did it pass?');
    assert.equal(status.result.done, true); assert.equal(status.result.conversationTask.id, before.id);
    assert.match(status.replies.join('\n'), /recorded verification passed/);
    assert.match(status.replies.join('\n'), /settlement\.json/);
});

test('an in-flight correction discards the old model action without executing or self-healing it', async t => {
    const h = await harness(t);
    await h.chat('read worker.mjs');
    const queued = await h.chat('now fix it');
    const goal = h.planner.goals.get(queued.goalId);
    await h.planner.startGoal(goal.id);
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    h.executor._callDirectAPI = async () => {
        entered(); await new Promise(resolve => { release = resolve; });
        return { text: action('modify_code', { filepath: h.source, from: '"guild"', to: '"wrong"' }), provider: 'deepseek' };
    };
    const pending = h.executor.execute(goal);
    await started;
    const revised = await h.chat('actually, preserve guild behavior too');
    assert.equal(revised.goalId, goal.id); release();
    const result = await pending;
    assert.equal(result.done, false); assert.equal(result.needsContinuation, true);
    assert.equal(result.stopReason, 'conversation_task_revised');
    assert.equal(await fs.readFile(h.source, 'utf8'), 'export const route = type => "guild";\n');
});

test('old revision proofs and model DONE cannot verify an amended task', async t => {
    const h = await harness(t);
    await h.chat('read worker.mjs');
    const queued = await h.chat('fix it');
    const goal = h.planner.goals.get(queued.goalId), old = goal.metadata.conversationTask.revision;
    await h.chat('actually, include the guild branch');
    const proof = await h.executor._verifyCompletionEvidence(goal, 'Fixed', 'tests pass', [
        { tool: 'modify_code', args: { filepath: h.source }, result: { success: true, filepath: h.source }, conversationRevision: old },
        { tool: 'verify_syntax', result: { valid: true }, conversationRevision: old },
        { tool: 'run_tests', result: { passed: true }, conversationRevision: old },
    ]);
    assert.equal(proof.passed, false);
    const completion = await h.planner.completeGoal(goal.id, { result: 'DONE', expectedConversationRevision: old, force: true });
    assert.equal(completion.success, false); assert.notEqual(goal.status, 'completed');
});

test('another actor or chat cannot resume, mutate or inspect a private task', async t => {
    const h = await harness(t);
    await h.chat('read worker.mjs');
    const prior = [...h.system.conversationTasks.tasks.values()][0];
    const untrusted = await h.chat('now fix it', { trustedActionAuthority: false });
    assert.equal(untrusted.stopReason, 'operator_required'); assert.equal(h.planner.goals.size, 0);
    assert.equal([...h.system.conversationTasks.tasks.values()][0].revision, prior.revision);
    assert.equal(h.system.conversationTasks.continuation({ message: 'now fix it', sessionId: 'different', options: { conversationActor: owner } }), null);
    assert.equal(h.system.conversationTasks.continuation({ message: 'now fix it', sessionId: 'web-task', options: { conversationActor: { id: 'other', private: true } } }), null);
});

test('a corrupted task store fails visibly rather than silently replacing the task', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-task-store-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const filePath = path.join(root, 'tasks.json'); await fs.writeFile(filePath, '{broken');
    assert.throws(() => new ConversationTaskState({ filePath }), /could not be read safely/);
});

test('concurrent follow-ups admit one goal and retain the latest correction', async t => {
    const h = await harness(t);
    await h.chat('read worker.mjs');
    const create = h.planner.createGoal.bind(h.planner);
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    h.planner.createGoal = async (...args) => {
        entered(); await new Promise(resolve => { release = resolve; });
        return create(...args);
    };
    const first = h.chat('fix it');
    await started;
    const correction = h.chat('actually, preserve the guild branch too');
    await new Promise(resolve => setImmediate(resolve));
    release();
    const [initial, revised] = await Promise.all([first, correction]);
    assert.equal(h.planner.goals.size, 1);
    assert.equal(initial.goalId, revised.goalId);
    const goal = h.planner.goals.get(revised.goalId);
    assert.equal(goal.metadata.conversationTask.revision, 3);
    assert.match(goal.description, /preserve the guild branch/);
    const stored = h.system.conversationTasks.prior({ sessionId: 'web-task', options: { conversationActor: owner } });
    assert.equal(stored.revision, 3); assert.equal(stored.goalId, goal.id);
});

test('a correction during completion verification prevents the old attempt from committing', async t => {
    const h = await harness(t);
    await h.chat('read worker.mjs');
    const queued = await h.chat('fix it'), goal = h.planner.goals.get(queued.goalId);
    const heartbeat = Object.create(AutonomousHeartbeat.prototype);
    heartbeat.system = h.system; heartbeat.logger = console;
    heartbeat._writeExecutionReceipt = async () => ({ path: 'fixture-receipt.json', receipt: {} });
    heartbeat._writeGoalAutopsy = async () => null;
    let release, entered;
    const checking = new Promise(resolve => { entered = resolve; });
    heartbeat._verifyGoalCompletion = async () => {
        entered(); await new Promise(resolve => { release = resolve; });
        return { verified: true, checks: [] };
    };
    let commits = 0;
    h.planner.completeGoal = async () => { commits++; return { success: true }; };
    const pending = heartbeat._settleConversationTask(goal, { done: true, toolsUsed: ['run_tests'], conversationRevision: goal.metadata.conversationTask.revision });
    await checking;
    await h.chat('actually, verify both DM and guild behavior');
    release();
    const settled = await pending;
    assert.equal(settled.complete, false); assert.equal(commits, 0);
    assert.equal((await h.chat('did it pass?')).done, false);
});

test('normal web HTTP chat preserves the task from read through edit admission and rejects body authority', async t => {
    const h = await harness(t);
    h.system.communicationHub = {};
    h.system.latencySpine = new LatencySpine(); h.system.latencySpine._sloCallbackWired = true;
    const priorTrust = process.env.STUDIO_TRUST_LOCAL_DEV; process.env.STUDIO_TRUST_LOCAL_DEV = '1';
    t.after(() => { if (priorTrust === undefined) delete process.env.STUDIO_TRUST_LOCAL_DEV; else process.env.STUDIO_TRUST_LOCAL_DEV = priorTrust; });
    const routes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express(); app.use(express.json()); app.use('/api/soma', routes(h.system));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const post = (message, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ message, sessionId: 'web-http-task', owner: true, trustedActionAuthority: true }),
    }).then(r => r.json());
    const first = await post('read worker.mjs');
    const queued = await post('Actually, focus on DMs. Then fix it.');
    assert.equal(queued.metadata.conversationTask.id, first.metadata.conversationTask.id);
    assert.equal(queued.metadata.execution.done, false); assert.equal(queued.metadata.conversationTask.phase, 'engineering');
    const corrected = await post('actually, preserve guild routing too');
    assert.equal(corrected.metadata.conversationTask.goalId, queued.metadata.conversationTask.goalId);
    assert.equal(h.planner.goals.size, 1);
    const denied = await post('fix the worker.mjs code', { 'x-axis-user-id': 'untrusted' });
    assert.equal(denied.success, false); assert.equal(denied.metadata.execution.stopReason, 'operator_required');
    assert.equal(h.planner.goals.size, 1);
});
