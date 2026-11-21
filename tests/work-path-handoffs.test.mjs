import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDiscordConversationAdapter } from '../server/discord/DiscordConversationAdapter.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { ConversationTaskState } from '../core/ConversationTaskState.js';
import { conversationTaskStatus } from '../core/ConversationTaskExecution.js';
import { conversationActorFromDiscord } from '../core/ConversationVoice.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { SomaServiceBridge } from '../frontend/apps/command-ct/services/SomaServiceBridge.js';
import AutonomousHeartbeat from '../server/services/AutonomousHeartbeat.cjs';

const exec = promisify(execFile);
const ctx = { isAdmin: true, userId: 'owner', channelId: 'channel', guildId: 'guild', author: 'Owner', runningHistory: [] };
const input = { sessionId: 'discord:channel:owner', options: { conversationActor: conversationActorFromDiscord(ctx) } };
async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-handoff-fix-'));
    t.after(() => { assert.ok(path.resolve(dir).startsWith(path.join(os.tmpdir(), 'soma-handoff-fix-'))); return fs.rm(dir, { recursive: true, force: true }); });
    const system = { ready: true, quadBrain: { reason() { throw new Error('Must not fall back to language generation'); } } };
    system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
    system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(dir, 'transactions.jsonl') }).initialize(system);
    system.chatRuntime = new ChatRuntimeAdapter({ system });
    return { dir, system };
}

test('Discord fallback carries owner authority once and preserves the actual queued result', async t => {
    const h = await fixture(t), admissions = [], calls = [];
    h.system.agenticExecutor = { execute() { throw new Error('Queue work through the planner'); } };
    h.system.goalPlanner = { getActiveGoals: () => [], goals: new Map(), async createGoal(goal, source) {
        admissions.push({ goal, source }); return { success: true, goalId: 'captured-goal' };
    } };
    const actual = h.system.chatRuntime.handle.bind(h.system.chatRuntime);
    h.system.chatRuntime.handle = async request => { calls.push(request); return actual(request); };
    const result = await createDiscordConversationAdapter({ system: h.system, brain: h.system.quadBrain })
        .processQuery('Can you install the project dependencies?', ctx);
    assert.equal(calls.length, 1); assert.equal(calls[0].trustedActionAuthority, true);
    assert.equal(calls[0].sessionId, input.sessionId);
    assert.equal(admissions.length, 1); assert.equal(result.goalId, 'captured-goal');
    assert.equal(result.cognitiveTransaction.lane, 'agentic'); assert.equal(result.done, false);
    assert.match(result.response, /Queued as focused goal/);
    assert.equal(result.queuedGoal, null); assert.equal(result.metadata.discordConversationRepair, false);
});

test('Discord fallback cannot grant execution to another user', async t => {
    const h = await fixture(t);
    let called = false; h.system.agenticExecutor = { execute() { called = true; } };
    const result = await createDiscordConversationAdapter({ system: h.system, brain: h.system.quadBrain })
        .processQuery('Can you install the project dependencies?', { ...ctx, userId: 'other', isAdmin: false });
    assert.equal(called, false); assert.equal(result.stopReason, 'operator_required');
    assert.equal(result.cognitiveTransaction.lane, 'agentic');
});

test('a telemetry failure does not lose an execution receipt or repeat its action', async t => {
    const h = await fixture(t);
    h.system.discordConversationTelemetry = { record() { throw new Error('Fixture telemetry unavailable'); } };
    let calls = 0;
    h.system.chatRuntime.handle = async () => { calls++; return { text: 'Actual tool result', toolsUsed: ['read_file'],
        evidence: [{ receiptId: 'fixture-receipt' }], cognitiveTransaction: { lane: 'agentic', verified: true } }; };
    const result = await createDiscordConversationAdapter({ system: h.system, brain: h.system.quadBrain }).processQuery('inspect it', ctx);
    assert.equal(calls, 1); assert.equal(result.evidence[0].receiptId, 'fixture-receipt'); assert.equal(result.response, 'Actual tool result');
});

async function render(payload, { stream = false, deepThinking = false } = {}) {
    const bridge = Object.create(SomaServiceBridge.prototype);
    bridge.chatTransport = { request: async () => ({ controller: null,
        response: new Response(stream ? `data: ${JSON.stringify({ done: true, ...payload })}\n\n` : JSON.stringify(payload),
            { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }) }), completeRequest() {} };
    const events = []; for await (const event of bridge.handleReasoning('task status', [], deepThinking)) events.push(event);
    return events.flatMap(e => e.historyItems || []);
}

for (const state of ['queued', 'incomplete', 'blocked', 'completed']) {
    test(`JSON and SSE retain the ${state} reply and task metadata`, async () => {
        const payload = { success: state === 'queued' || state === 'completed', response: `Specific ${state} result with the evidence and next step.`,
            metadata: { conversationTask: { id: 'task-id', state }, execution: { state, done: state === 'completed', verification: { passed: state === 'completed' } } } };
        for (const stream of [false, true]) {
            const items = await render(payload, { stream }), final = items.at(-1);
            assert.equal(final.content, payload.response); assert.deepEqual(final.metadata, payload.metadata);
            assert.equal(final.type, state === 'blocked' ? 'error' : 'response');
        }
    });
}
test('deep-thinking replies retain blockers, receipts and actual executed tools', async () => {
    const payload = { success: false, response: 'The regression failed at the DM branch.', metadata: {
        conversationTask: { id: 'task-id' }, execution: { state: 'blocked', toolsUsed: ['run_tests'], verification: { passed: false } } } };
    const final = (await render(payload, { deepThinking: true })).at(-1);
    assert.equal(final.streamedText, payload.response); assert.deepEqual(final.metadata, payload.metadata);
    assert.deepEqual(final.toolsUsed, ['run_tests']); assert.equal(final.error, true);
});
test('model-only working and completion markers cannot create execution status cards', async () => {
    const items = await render({ success: true, response: '[WORKING: running tests] [COMPLETE: fixed everything] A discussion.', metadata: { cognitiveTransaction: { lane: 'inference' } } });
    assert.equal(items.some(i => ['working', 'complete'].includes(i.type)), false);
    const queued = await render({ success: true, response: '[WORKING: running tests]', metadata: {
        conversationTask: { goalId: 'queued-goal' }, execution: { state: 'queued', toolsUsed: [] } } });
    assert.equal(queued.some(i => i.type === 'working'), false, 'queue admission is not evidence of tool activity');
    assert.equal(queued.at(-1).content, 'running tests');
    const verified = await render({ success: true, response: '[COMPLETE: changed and tested] Actual result.',
        metadata: { execution: { done: true, verification: { passed: true } } } });
    assert.equal(verified.some(i => i.type === 'complete'), true);
});

test('explicit Discord checks run real assertions and persist on the parent task without completing it', async t => {
    const h = await fixture(t);
    const testFile = path.join(h.dir, 'routing.test.mjs');
    await fs.writeFile(testFile, 'import assert from "node:assert/strict"; assert.equal(1+1,2); console.log("Fixture regression assertions passed");\n');
    const tasks = h.system.conversationTasks;
    const parent = { ...tasks.create({ ...input, message: 'Fix DM routing' }, 'engineering'), goalId: 'parent-goal', state: 'active' };
    tasks.save(parent);
    const executor = new SomaAgenticExecutor({ sessionTimeout: 5000 });
    h.system.agenticExecutor = executor;
    h.system.executionJobStore = new ExecutionJobStore({ root: h.dir });
    executor.system = h.system; executor.jobStore = h.system.executionJobStore;
    executor._tools = { run_tests: { parameters: { type: 'object', properties: { testFile: { type: 'string' }, timeout: { type: 'number' } } },
        async execute({ testFile: requested }) {
            assert.equal(path.resolve(requested), testFile);
            const { NODE_TEST_CONTEXT: inheritedTestContext, ...testEnv } = process.env;
            try { const r = await exec(process.execPath, ['--test', requested], { env: testEnv, windowsHide: true }); return { testFile: requested, passed: true, exitCode: 0, output: r.stdout }; }
            catch (e) { return { testFile: requested, passed: false, exitCode: e.code, output: e.stdout || e.stderr }; }
        } } };
    const arbiter = new DiscordArbiter({ masterId: 'owner' }); arbiter.system = h.system;
    const msg = { id: 'named-test', channelId: 'channel', guildId: 'guild', author: { id: 'owner' }, reply: async () => ({ edit: async () => {} }) };
    const result = await arbiter._handleDiscordCommand(msg, `Run "${testFile}"`);
    assert.equal(result.result.state, 'completed', JSON.stringify(result.result));
    assert.equal(result.goal.metadata.conversationTask.id, parent.id);
    assert.equal(result.goal.metadata.conversationTask.parentGoalId, parent.goalId);
    const check = tasks.prior(input).checks.at(-1);
    assert.equal(check.passed, true); assert.ok(check.receiptPath.endsWith('.json'));
    assert.equal(tasks.prior(input).state, 'active');
    const status = conversationTaskStatus(tasks.prior(input));
    assert.equal(status.done, false); assert.match(status.text, /Latest check/); assert.match(status.text, /Tests passed/);
    h.system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(h.dir, 'transactions.jsonl') }).initialize(h.system);
    assert.equal(h.system.conversationTasks.prior(input).checks.at(-1).passed, true);
    const duplicate = await arbiter._handleDiscordCommand(msg, `Run "${testFile}"`);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(h.system.conversationTasks.prior(input).checks.length, 1);
});

test('late verification cannot verify a revised task and fresh failed checks prevent a success claim', () => {
    const tasks = new ConversationTaskState();
    const task = { ...tasks.create({ ...input, message: 'Fix the worker' }, 'engineering'), state: 'completed', verification: { passed: true } };
    tasks.save(task);
    const ref = tasks.beginVerification(input, 'old-check', ['old.test.mjs']);
    tasks.save({ ...tasks.prior(input), revision: 2 });
    tasks.finishVerification(ref, 'old-check', { state: 'completed', verification: { passed: true }, evidence: [{}] });
    assert.equal(tasks.prior(input).checks[0].stale, true);
    const current = tasks.beginVerification(input, 'fresh-check', ['fresh.test.mjs']);
    tasks.finishVerification(current, 'fresh-check', { state: 'failed', summary: 'Fresh regression failed', verification: { passed: false }, evidence: [] });
    const status = conversationTaskStatus(tasks.prior(input));
    assert.equal(status.done, false); assert.equal(status.state, 'blocked'); assert.match(status.text, /Fresh regression failed/);
});

test('completion reports include actual findings, test evidence, receipts and deliver once', async () => {
    const sent = [], events = [];
    const heartbeat = Object.create(AutonomousHeartbeat.prototype);
    heartbeat.logger = { warn() {} }; heartbeat.system = { goalPlanner: { _saveToDisk() {} },
        discordArbiter: { async sendMessage(payload) { sent.push(payload); return { success: true, messageId: 'captured' }; } },
        ws: { broadcast: (...args) => events.push(args) } };
    const goal = { id: 'goal', title: 'Fix DM routing', status: 'completed', metadata: { sourceChannelId: 'capture',
        lastTransition: { reason: 'verification_passed' }, authoritativeLoop: { verified: true } } };
    const result = { result: 'Fixed DM routing and preserved guild behavior.', completionEvidence: { passed: true,
        checks: [{ type: 'tests', tool: 'run_tests', passed: true }, { type: 'syntax', tool: 'verify_syntax', passed: true }] } };
    await heartbeat._reportGoalTerminal(goal, { execResult: result, executionReceipt: { path: 'receipt.json' } });
    assert.ok(sent[0].message.includes(result.result)); assert.match(sent[0].message, /run_tests: passed/); assert.match(sent[0].message, /receipt.json/);
    assert.equal(events[0][1].verified, true);
    assert.equal((await heartbeat._reportGoalTerminal(goal, { execResult: result })).reason, 'already_reported'); assert.equal(sent.length, 1);
});
