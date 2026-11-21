import test from 'node:test';
import assert from 'node:assert/strict';
import { InteractiveAgenticBridge } from '../core/InteractiveAgenticBridge.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { isExplicitGoalAuthorization } from '../server/discord/DiscordTaskRouter.js';
import { isContextualFollowup } from '../server/discord/TypedGoalWorkflow.js';
import { DiscordConversationJobStore } from '../server/discord/DiscordConversationJobStore.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const proposal = (createdAt = Date.now()) => ({
    bot: true,
    content: "Let's increase the cache size. Shall we proceed with this now?",
    createdAt,
});

test('a bare test probe never inherits a cache task or enters the executor', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'discord-bare-probe-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const history = [proposal()];
    const bridge = new InteractiveAgenticBridge();
    assert.equal(isExplicitGoalAuthorization('test'), false);
    assert.equal(isContextualFollowup('test'), false);
    assert.equal(bridge.isDirective('test', { runningHistory: history }), false);
    assert.equal(bridge.resolveTask('test', { runningHistory: history }), null);

    let executions = 0;
    bridge.initialize({ agenticExecutor: { execute: async () => { executions++; return { state: 'blocked' }; } } });
    const replies = [];
    const msg = { id: 'probe', channelId: 'channel', author: { username: 'Owner' }, reply: async text => replies.push(text) };
    assert.deepEqual(await bridge.handleDiscordDirective(msg, 'test', { isAdmin: true, runningHistory: history }), { handled: false });
    assert.equal(executions, 0);
    assert.deepEqual(replies, []);

    const arbiter = new DiscordArbiter({ system: { agenticExecutor: bridge.system.agenticExecutor },
        conversationJobs: new DiscordConversationJobStore({ statePath: path.join(root, 'jobs.json') }) });
    assert.deepEqual(await arbiter._handleDiscordCommand(msg, 'test', { isAdmin: true, runningHistory: history }), { handled: false });
    assert.equal(executions, 0);

    arbiter.brain = { processQuery: async () => ({ response: 'I’m here. Your test message came through.' }) };
    arbiter.masterId = 'owner';
    arbiter.client = { user: { id: 'soma' } };
    const conversationReplies = [];
    const incoming = {
        id: 'probe', content: 'test', channelId: 'channel', guildId: 'guild',
        author: { id: 'owner', username: 'Owner', bot: false },
        channel: { sendTyping: async () => {}, messages: { fetch: async () => new Map([
            ['prior', { author: { id: 'soma', username: 'Soma', bot: true }, content: history[0].content, createdTimestamp: history[0].createdAt }],
            ['probe', { author: { id: 'owner', username: 'Owner', bot: false }, content: 'test', createdTimestamp: Date.now() }],
        ]) } },
        reply: async text => { conversationReplies.push(text); return { id: 'probe-reply-receipt' }; },
    };
    await arbiter._handleIncomingMessage(incoming);
    assert.equal(executions, 0);
    assert.match(conversationReplies[0].content, /test message came through/i);
    assert.doesNotMatch(conversationReplies[0].content, /Task blocked|Optimize and Increase Cache Size/i);
});

test('only the latest, recent bot proposal can authorize an explicit continuation', () => {
    const bridge = new InteractiveAgenticBridge();
    assert.equal(bridge.isDirective('yes', { runningHistory: [proposal()] }), true);
    assert.equal(bridge.resolveTask('test it', { runningHistory: [proposal()] })?.title, 'Optimize and Increase Cache Size');
    assert.equal(bridge.isDirective('yes', { runningHistory: [proposal(Date.now() - 11 * 60_000)] }), false);
    assert.equal(bridge.isDirective('yes', { runningHistory: [proposal(), { bot: false, content: 'Different topic.' }] }), false);
    assert.equal(bridge.isDirective('yes', { runningHistory: [{ bot: true, content: 'Task blocked: Optimize and Increase Cache Size', createdAt: Date.now() }] }), false);
    assert.equal(bridge.resolveTask('yes', { runningHistory: [proposal(Date.now() - 11 * 60_000)] }), null);
    assert.equal(bridge.isDirective('fix the cache size in server'), true);
    assert.equal(bridge.isDirective('test the Discord reply parser'), true);
});
