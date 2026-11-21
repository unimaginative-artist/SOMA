import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { isDiscordBridgeDiagnostic, runDiscordBridgeDiagnostic } from '../server/discord/DiscordBridgeDiagnostics.js';
import { captureDiscordTurnHistory } from '../server/discord/DiscordTurnHistory.js';
import { assessDiscordReply, buildDiscordHistory, createDiscordConversationAdapter } from '../server/discord/DiscordConversationAdapter.js';

const now = Date.now();
const context = { userId: 'owner', selfUserId: 'soma', now, runningHistory: [
    { authorId: 'owner', bot: false, createdAt: now - 10000, content: 'Can you look at the system and see the bridge?' },
    { authorId: 'soma', bot: true, createdAt: now - 5000, content: "I'll check the bridge and run the tests." }
] };

for (const text of ['Can you look at the system and see the bridge?', 'Check the MAX bridge now',
    'Can you tun the test now!?', 'Can you run the test now?', 'You do and you should', 'Its tomorrow you should recheck']) {
    test(`transcript bridge check is actionable: ${text}`, () => assert.equal(isDiscordBridgeDiagnostic(text, context), true));
}

test('bridge diagnostics do not commandeer conversation, stale context, unrelated tests or mutations', () => {
    for (const text of ['test', 'Hows it going', 'I see the MAX bridge is interesting', 'How does the bridge work?',
        'Do not check the bridge', 'Restart the MAX bridge', 'Fix the bridge', 'Run the trading test now']) {
        assert.equal(isDiscordBridgeDiagnostic(text, context), false, text);
    }
    assert.equal(isDiscordBridgeDiagnostic('Can you tun the test now!?'), false);
    assert.equal(isDiscordBridgeDiagnostic('Can you tun the test now!?', { ...context, now: now + 16 * 60_000 }), false);
    assert.equal(isDiscordBridgeDiagnostic('You do and you should', { ...context,
        runningHistory: context.runningHistory.map(row => ({ ...row, authorId: 'someone-else' })) }), false);
    assert.equal(isDiscordBridgeDiagnostic('Can you run the test now?', { ...context, runningHistory: [...context.runningHistory,
        { authorId: 'owner', bot: false, createdAt: now - 1000, content: 'Different topic: the trading backtest.' }] }), false);
});

async function fixture(t, failRemote = false) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-bridge-diagnostic-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const store = new ExecutionJobStore({ root });
    const calls = [];
    const bridge = { maxUrl: 'http://worker:3100', fallbackUrl: 'http://coordinator:3100',
        async _fetchDirect(url, method, endpoint, body, timeoutMs) {
            calls.push({ url, method, endpoint, body, timeoutMs });
            if (failRemote && url.includes('worker')) throw new Error('connection refused');
            const worker = url.includes('worker');
            return { response: { ok: true, status: 200 }, payload: endpoint === '/health'
                ? { status: 'healthy', ready: true }
                : { nodeId: worker ? 'machine_b' : 'max-prime', role: worker ? 'worker' : 'coordinator', ready: true, running: 0,
                    coordinator: { workers: worker ? [] : [{ id: 'machine_b', status: 'online' }] } } };
        } };
    return { system: { executionJobStore: store, maxBridge: bridge }, calls, store };
}

test('configured endpoints are probed directly, receipts are durable, and retries do not silently substitute local MAX', async t => {
    const h = await fixture(t);
    const input = { system: h.system, request: 'check bridge', channelId: 'dm', userId: 'owner', messageId: 'original', now };
    const result = await runDiscordBridgeDiagnostic(input);
    assert.equal(result.success, true);
    assert.equal(h.calls.length, 4);
    assert.ok(h.calls.every(call => call.method === 'GET' && call.body === null && call.timeoutMs === 5000));
    assert.equal(h.store.getJob(result.jobId).verification.passed, true);
    assert.match(result.summary, /machine_b/);
    assert.match(result.summary, /not a model-task test/);
    assert.equal((await runDiscordBridgeDiagnostic(input)).jobId, result.jobId);
    assert.equal(h.calls.length, 4);
});

test('a failed Machine B probe stays failed even when the coordinator is healthy', async t => {
    const h = await fixture(t, true);
    const result = await runDiscordBridgeDiagnostic({ system: h.system, request: 'check bridge', channelId: 'dm', userId: 'owner', messageId: 'failed', now });
    assert.equal(result.success, false);
    assert.equal(h.store.getJob(result.jobId).status, 'incomplete');
    assert.match(result.summary, /connection refused/);
    assert.match(result.summary, /incomplete or failed/);
});

test('the real Discord handler executes the transcript check before calling the conversation model', async t => {
    const h = await fixture(t);
    const arbiter = new DiscordArbiter({ masterId: 'owner', system: h.system,
        brain: { processQuery: () => assert.fail('diagnostic fell through to social chat') } });
    arbiter.client = { user: { id: 'soma' } };
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    const msg = { id: 'live-replay', content: 'Can you tun the test now!?', channelId: 'dm',
        author: { id: 'owner', username: 'Owner' },
        channel: { messages: { fetch: async options => {
            assert.equal(options.before, 'live-replay');
            return new Map(context.runningHistory.map((row, index) => [String(index), {
                id: String(index), author: { id: row.authorId, bot: row.bot, username: row.bot ? 'Soma' : 'Owner' },
                content: row.content, createdTimestamp: row.createdAt
            }]));
        } } }, reply: async content => replies.push(content) };
    await arbiter._handleIncomingMessage(msg);
    assert.equal(h.calls.length, 4);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /I checked/);
    assert.equal(arbiter.lastHistoryCapture.ownReplies, 1);
    assert.equal(arbiter.lastHistoryCapture.status, 'captured');
    assert.equal((await arbiter._handleDiscordCommand({ ...msg, id: 'intruder', author: { id: 'other' } },
        'Check the MAX bridge', { isAdmin: true })).blocked, true);
    assert.equal(h.calls.length, 4, 'body-supplied admin authority must not authorize diagnostics');
});

test('history excludes the exact current ID, keeps the last assistant turn, and reports fetch failures', async () => {
    const base = { author: { id: 'owner' }, createdTimestamp: now - 1000, content: 'recheck' };
    const client = { user: { id: 'soma' } };
    const result = await captureDiscordTurnHistory({ id: 'current', channel: { messages: { fetch: async () => new Map([
        ['current', { ...base, id: 'current' }],
        ['assistant', { ...base, id: 'assistant', author: { id: 'soma', bot: true }, content: 'previous response' }],
        ['human', { ...base, id: 'human', createdTimestamp: now - 2000 }]
    ]) } } }, { client });
    assert.deepEqual(result.messages.map(row => row.content), ['recheck', 'previous response']);
    assert.equal(result.messages.at(-1).isSelf, true);
    const failed = await captureDiscordTurnHistory({ channel: { messages: { fetch: async () => { throw new Error('permission denied'); } } } });
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.messages, []);
});

test('transcript promises and stale tomorrow replies cannot receive quality success', async () => {
    assert.ok(assessDiscordReply('The beebots are your trading system',
        'Could you specify what you need to know or check? Please provide more details so I can assist you better.').issues.includes('canned_assistant'));
    const inventedActivity = "The beebots are part of our trading system. They've been pretty active lately, with adjustments in our trading algorithms.";
    assert.ok(assessDiscordReply('The beebots are your trading system', inventedActivity).issues.includes('unsupported_operational_narration'));
    assert.deepEqual(buildDiscordHistory([{ bot: true, content: inventedActivity }]), []);
    for (const reply of [
        "I'll check the bridge connection and ensure it's set up correctly for our session tomorrow.",
        "I'll recheck the fixes you issued. Let's make sure everything is aligned.",
        "I'll check the bridge connection now and run the necessary tests. Let me verify the tool registry and permissions."
    ]) assert.ok(assessDiscordReply('Can you tun the test now!?', reply).issues.includes('unreceipted_action_claim'));
    assert.deepEqual(buildDiscordHistory([{ bot: true, content: "I'll check the bridge connection now and run the necessary tests." }]), []);
    const stale = "I'll ensure everything is ready for our session tomorrow. Any specific areas you want to focus on?";
    assert.ok(assessDiscordReply('Its tomorrow you should recheck', stale).issues.includes('ignored_date_correction'));
    const adapter = createDiscordConversationAdapter({ system: {}, brain: { reason: async () => ({ text: stale }) } });
    const result = await adapter.processQuery('Its tomorrow you should recheck', { isAdmin: true });
    assert.equal(result.metadata.discordConversationDeterministicRecovery, true);
    assert.doesNotMatch(result.response, /our session tomorrow/i);
});
