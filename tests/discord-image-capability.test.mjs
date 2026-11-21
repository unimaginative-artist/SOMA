import test from 'node:test';
import assert from 'node:assert/strict';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { DiscordConversationJobStore } from '../server/discord/DiscordConversationJobStore.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const image = { name: 'drawing.png', contentType: 'image/png',
    url: `data:image/png;base64,${Buffer.from('fixture-image').toString('base64')}` };

test('Discord answers image capability questions from the available local vision path', async () => {
    const replies = [];
    const arbiter = new DiscordArbiter({ selectVisionModel: async () => 'moondream:latest' });
    const msg = { channelId: 'test-channel', reply: async value => replies.push(value) };
    for (const question of ['Can you see images?', 'I think u have image creation though']) {
        const response = await arbiter._handleDiscordCommand(msg, question);
        assert.equal(response.handled, true);
        assert.match(replies.at(-1), /I can analyze an image you attach/i);
        assert.match(replies.at(-1), /attempt image generation/i);
        assert.doesNotMatch(replies.at(-1), /can't directly see|can't directly create/i);
    }
    const withImage = await arbiter._handleDiscordCommand({ ...msg,
        attachments: new Map([['image', image]]) }, 'Can you see this image?');
    assert.equal(withImage.handled, false);
});

test('Discord analyzes an uploaded image without the optional legacy vision arbiter', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'discord-upload-turn-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const replies = [];
    let observed = null;
    const arbiter = new DiscordArbiter({ conversationJobs: new DiscordConversationJobStore({ statePath: path.join(root, 'jobs.json') }), attachmentAnalyzer: async () => ({
        summary: 'A blue pencil drawing of a bird.', ocrText: 'morning'
    }) });
    arbiter.brain = { processQuery: async (_content, context) => {
        observed = context.visualContext;
        return { response: 'I see your blue bird drawing.' };
    } };
    const msg = { id: 'drawing-turn', content: 'Can you see this image?', channelId: 'test-channel',
        author: { id: 'owner', username: 'Owner' },
        attachments: new Map([['image', { ...image, contentType: null }]]),
        channel: { sendTyping: async () => {} }, reply: async value => { replies.push(value); return { id: 'delivered-image-analysis' }; } };
    await arbiter._handleIncomingMessage(msg);
    assert.match(observed, /blue pencil drawing of a bird/);
    assert.match(observed, /morning/);
    assert.match(replies.at(-1).content, /blue bird drawing/);
});

test('Discord reports an image-analysis failure without letting the brain invent sight', async () => {
    const replies = [];
    let brainCalled = false;
    const arbiter = new DiscordArbiter({ attachmentAnalyzer: async () => { throw new Error('model offline'); } });
    arbiter.brain = { processQuery: async () => { brainCalled = true; return { response: 'invented scene' }; } };
    const msg = { id: 'failed-turn', content: 'What did I draw?', channelId: 'test-channel',
        author: { id: 'owner', username: 'Owner' }, attachments: new Map([['image', image]]),
        reply: async value => replies.push(value) };
    await arbiter._handleIncomingMessage(msg);
    assert.equal(brainCalled, false);
    assert.match(replies[0], /image analysis failed/i);
});

test('an uncertain model description is not passed to the conversation brain as sight', async () => {
    const arbiter = new DiscordArbiter({ attachmentAnalyzer: async () => ({
        summary: 'The local vision model could not confidently describe this image.', uncertain: true
    }) });
    const context = await arbiter._processAttachments({ content: 'What is this?',
        attachments: new Map([['image', image]]) });
    assert.equal(context, '');
});
