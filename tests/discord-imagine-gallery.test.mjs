import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { DiscordImagineGallery, imagineButtons } from '../server/discord/DiscordImagineGallery.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-imagine-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const engine = { async generate(options) {
        calls.push(options);
        const file = path.join(root, `render-${calls.length}.png`);
        await sharp({ create: { width: options.width, height: options.height, channels: 3,
            background: { r: (calls.length * 35) % 255, g: 60, b: 130 } } }).png().toFile(file);
        return { provider: 'bonsai-http', image: { path: file }, creativeCouncil: { approved: true } };
    } };
    const uploads = [];
    const send = async payload => {
        uploads.push(payload);
        const attachment = payload.files[0];
        const file = attachment.attachment;
        const stat = await fs.stat(file);
        return { id: `message-${uploads.length}`, attachments: new Map([['file', {
            id: `attachment-${uploads.length}`, name: attachment.name, size: stat.size,
            contentType: path.extname(file) === '.jpg' ? 'image/jpeg' : 'image/png',
            url: `https://cdn.discordapp.com/${attachment.name}`
        }]]) };
    };
    return { root, calls, engine, uploads, send, gallery: new DiscordImagineGallery({ root, engine }) };
}

test('four real images create a numbered grid, durable gallery, and confirmed delivery receipt', async t => {
    const f = await fixture(t);
    const { gallery, receiptPath } = await f.gallery.create({ prompt: 'a luminous violet forest', userId: 'owner',
        channelId: 'channel', requestId: 'slash-1', send: f.send });
    assert.equal(f.calls.length, 4);
    assert.equal(new Set(f.calls.map(call => call.seed)).size, 4);
    assert.ok(f.calls.every(call => call.requireRealRenderer && call.purpose === 'discord' && call.width === 768));
    assert.equal(gallery.images.length, 4);
    assert.equal(gallery.delivery.messageId, 'message-1');
    assert.equal(f.uploads[0].components.length, 2);
    assert.equal(f.uploads[0].components[0].components[0].data.label, 'U1');
    assert.equal(f.uploads[0].components[1].components[3].data.label, 'V4');
    assert.equal((await sharp(gallery.grid.path).metadata()).width, 1024);
    assert.equal(JSON.parse(await fs.readFile(receiptPath, 'utf8')).status, 'delivered');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.gallery.directory, `${gallery.id}.json`), 'utf8')).ownerId, 'owner');
});

test('buttons bind to owner and message; U rerenders selected seed at 1024 and V creates four fresh seeds', async t => {
    const f = await fixture(t);
    const { gallery } = await f.gallery.create({ prompt: 'four crystal birds flying', userId: 'owner', channelId: 'channel', send: f.send });
    const u2 = imagineButtons(gallery.id)[0].components[1].data.custom_id;
    const denied = await f.gallery.handleButton({ customId: u2, userId: 'other', channelId: 'channel',
        messageId: gallery.messageId, send: f.send });
    assert.equal(denied.accepted, false);
    const wrongMessage = await f.gallery.handleButton({ customId: u2, userId: 'owner', channelId: 'channel',
        messageId: 'copied-message', send: f.send });
    assert.equal(wrongMessage.accepted, false);
    assert.equal(f.calls.length, 4);
    const enlarged = await f.gallery.handleButton({ customId: u2, userId: 'owner', channelId: 'channel',
        messageId: gallery.messageId, requestId: 'up-1', send: f.send });
    assert.equal(enlarged.accepted, true);
    assert.equal(f.calls[4].width, 1024);
    assert.equal(f.calls[4].seed, gallery.images[1].seed);
    assert.match(f.uploads[1].content, /not AI upscaling/);
    const v1 = imagineButtons(gallery.id)[1].components[0].data.custom_id;
    const variants = await f.gallery.handleButton({ customId: v1, userId: 'owner', channelId: 'channel',
        messageId: gallery.messageId, requestId: 'v-1', send: f.send });
    assert.equal(variants.accepted, true);
    assert.equal(variants.gallery.parentId, gallery.id);
    assert.equal(variants.gallery.selectedIndex, 1);
    assert.equal(f.calls.length, 9);
    assert.match(f.uploads[2].content, /not image-conditioned/);
});

test('failed renderer or unconfirmed Discord upload never produces a delivered gallery', async t => {
    const f = await fixture(t);
    f.engine.generate = async () => ({ provider: 'fallback-soma-card', image: { path: 'none' } });
    await assert.rejects(f.gallery.create({ prompt: 'a silver lighthouse', userId: 'owner',
        channelId: 'channel', send: f.send }), /Real image renderer/);
    assert.equal(f.uploads.length, 0);
    const receipts = await fs.readdir(path.join(f.root, 'data', 'discord', 'image-receipts'));
    assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'data', 'discord', 'image-receipts', receipts[0]), 'utf8')).status, 'failed');
    const g = new DiscordImagineGallery({ root: f.root, engine: { generate: async options => {
        const file = path.join(f.root, `good-${options.seed}.png`);
        await sharp({ create: { width: 32, height: 32, channels: 3, background: '#123456' } }).png().toFile(file);
        return { provider: 'bonsai-http', image: { path: file } };
    } } });
    await assert.rejects(g.create({ prompt: 'a silver lighthouse', userId: 'owner', channelId: 'channel',
        send: async () => ({ id: 'message-without-attachment', attachments: new Map() }) }), /matching non-empty/);
    assert.equal((await fs.readdir(g.directory)).filter(name => name.endsWith('.json')).length, 0);
});

test('Discord /imagine interaction queues gallery and acknowledges only verified delivery', async t => {
    const f = await fixture(t);
    const arbiter = new DiscordArbiter({ imagineGallery: f.gallery, masterId: 'owner' });
    const replies = [];
    const interaction = { id: 'slash-2', commandName: 'imagine', channelId: 'channel', user: { id: 'owner' },
        channel: { send: f.send }, options: { getString: () => 'a luminous violet forest' },
        isChatInputCommand: () => true, isButton: () => false,
        async deferReply() { replies.push('deferred'); }, async editReply(message) { replies.push(message); } };
    const result = await arbiter._handleImagineInteraction(interaction);
    assert.equal(result.handled, true);
    assert.equal(f.uploads.length, 1);
    assert.match(replies.at(-1), /delivered/);
    assert.match(replies.at(-1), /Receipt:/);
});

test('Discord rejects unconfigured users before rendering and registers the slash command once', async t => {
    const f = await fixture(t);
    const arbiter = new DiscordArbiter({ imagineGallery: f.gallery, masterId: 'owner' });
    const replies = [];
    const interaction = { id: 'slash-other', commandName: 'imagine', channelId: 'channel', user: { id: 'other' },
        channel: { send: f.send }, options: { getString: () => 'a luminous violet forest' },
        isChatInputCommand: () => true, isButton: () => false,
        async deferReply() {}, async editReply(message) { replies.push(message); } };
    const denied = await arbiter._handleImagineInteraction(interaction);
    assert.equal(denied.accepted, false);
    assert.equal(f.calls.length, 0);
    assert.match(replies[0], /owner or administrator/);
    const created = [];
    arbiter.client = { application: { commands: {
        fetch: async () => new Map(), create: async command => created.push(command)
    } } };
    await arbiter._registerImagineCommand();
    assert.equal(created.length, 1);
    assert.equal(created[0].name, 'imagine');
    assert.equal(created[0].options[0].name, 'prompt');
});

test('Discord button interaction uses the persisted gallery and reports a confirmed rerender', async t => {
    const f = await fixture(t);
    const { gallery } = await f.gallery.create({ prompt: 'a coral glass observatory',
        userId: 'owner', channelId: 'channel', send: f.send });
    const replies = [];
    const arbiter = new DiscordArbiter({ imagineGallery: f.gallery, masterId: 'owner' });
    const result = await arbiter._handleImagineInteraction({
        id: 'button-1', customId: imagineButtons(gallery.id)[0].components[2].data.custom_id,
        channelId: 'channel', message: { id: gallery.messageId }, user: { id: 'owner' },
        channel: { send: f.send }, isChatInputCommand: () => false, isButton: () => true,
        async deferReply() {}, async editReply(message) { replies.push(message); }
    });
    assert.equal(result.result.accepted, true);
    assert.equal(f.uploads.length, 2);
    assert.match(replies.at(-1), /delivered/);
});

test('image queue caps simultaneous and waiting work at two', async t => {
    const f = await fixture(t);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const first = f.gallery.enqueue(() => gate);
    const second = f.gallery.enqueue(async () => 'second');
    assert.throws(() => f.gallery.enqueue(async () => 'third'), /queue is full/);
    release('first');
    assert.equal(await first, 'first');
    assert.equal(await second, 'second');
});
