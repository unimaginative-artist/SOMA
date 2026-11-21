import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { randomUUID } from 'node:crypto';
import CampaignEngine from '../core/rpg/CampaignEngine.js';
import CampaignRecaps from '../core/rpg/CampaignRecaps.js';
import LocalKeeperModel from '../core/rpg/LocalKeeperModel.js';
import createCampaignRoutes from '../server/routes/campaignRoutes.js';
import { isGuardedPath } from '../server/loaders/localOnlyGuard.js';

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-campaign-http-'));
    const engine = new CampaignEngine({ dataDir: path.join(root, 'state'), rng: () => 1 });
    const app = express(); app.use(express.json());
    app.use('/api/campaigns', createCampaignRoutes({}, { engine,
        recaps: new CampaignRecaps({ engine, dataDir: path.join(root, 'recaps') }), model: null }));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    t.after(async () => { await new Promise(resolve => server.close(resolve));
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${server.address().port}/api/campaigns`;
    async function request(route, body, headers = {}) {
        const response = await fetch(base+route, { method: body === undefined ? 'GET' : 'POST',
            headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: response.status, data: await response.json() };
    }
    return { request, engine };
}

test('campaign controls are locally guarded and reject unrelated browser origins', async t => {
    const f = await fixture(t);
    assert.equal(isGuardedPath('/api/campaigns/abc/context'), true);
    assert.equal((await f.request('/abc', {}, { Origin: 'https://unrelated.example' })).status, 403);
    const created = await f.request('/abc', {}); assert.equal(created.status, 200);
    assert.ok(!JSON.stringify(created.data).includes('contraband medicine'));
});

test('HTTP replies expose receipts, return revision conflicts and preserve duplicate commands', async t => {
    const f = await fixture(t); await f.request('/abc', {});
    const body = { requestId: randomUUID(), expectedRevision: 0, command: { type: 'addCharacter', playerName: 'Ben', characterName: 'Mr Green' } };
    const result = await f.request('/abc/command', body); assert.equal(result.status, 200);
    const replay = await f.request('/abc/command', body); assert.equal(replay.data.replayed, true);
    const stale = await f.request('/abc/command', { requestId: randomUUID(), expectedRevision: 0, command: { type: 'pause' } });
    assert.equal(stale.status, 409); assert.equal(f.engine.view('abc').revision, 1);
    const invalid = await f.request('/abc/command', { requestId: randomUUID(), expectedRevision: 1, command: { type: 'execute_shell', command: 'anything' } });
    assert.equal(invalid.status, 400); assert.equal(f.engine.view('abc').revision, 1);
});

test('private context retrieval stays separate from the default public view', async t => {
    const f = await fixture(t); await f.request('/abc', {});
    const context = await f.request('/abc/context', { audience: { kind: 'npc', id: 'general' } });
    assert.equal(context.status, 200); assert.ok(context.data.context.prompt.includes('contraband medicine'));
    const publicView = await f.request('/abc'); assert.ok(!JSON.stringify(publicView.data).includes('contraband medicine'));
    const invalid = await f.request('/abc/context', { audience: { kind: 'npc', id: '__proto__' } });
    assert.equal(invalid.status, 400);
});

test('ending a paused session saves recaps idempotently and does not replay an old close after resuming', async t => {
    const f = await fixture(t); await f.request('/abc', {});
    await f.request('/abc/command', { requestId: randomUUID(), expectedRevision: 0, command: { type: 'pause' } });
    const input = { requestId: randomUUID(), expectedRevision: 1, sessionId: 'session-1' };
    const first = await f.request('/abc/end', input);
    assert.equal(first.status, 200); assert.equal(first.data.status, 'SESSION_SAVED');
    const again = await f.request('/abc/end', input);
    assert.equal(again.status, 200); assert.equal(again.data.view.revision, first.data.view.revision);
    await f.request('/abc/command', { requestId: randomUUID(), expectedRevision: again.data.view.revision, command: { type: 'resume' } });
    const late = await f.request('/abc/end', input); assert.equal(late.status, 409);
    const publicRecap = await f.request('/abc/recaps/session-1/public');
    assert.equal(publicRecap.status, 200); assert.equal(publicRecap.data.stale, true);
});

test('local model integration uses installed weights, CPU admission and isolated messages', async () => {
    const requests = [];
    const model = new LocalKeeperModel({ fetchImpl: async (url, options) => {
        requests.push({ url, options });
        return { ok: true, json: async () => url.endsWith('/api/tags')
            ? { models: [{ name: 'gemma3:4b', size: 3_000_000_000 }] }
            : { message: { content: '{"text":"Rain falls.","factIds":[]}' } } };
    } });
    await model.complete('PUBLIC GAME FACTS');
    const sent = JSON.parse(requests.find(row => row.url.endsWith('/api/chat')).options.body);
    assert.equal(sent.options.num_gpu, 0); assert.equal(sent.stream, false);
    assert.equal(sent.messages.length, 2); assert.equal(sent.messages[1].content, 'PUBLIC GAME FACTS');
    assert.throws(() => new LocalKeeperModel({ endpoint: 'https://external.example' }), /loopback/);
    assert.throws(() => new LocalKeeperModel({ model: 'glm-5.1:cloud' }), /loopback/);
});

test('cloud-backed aliases or missing local weights never receive the prompt', async () => {
    const calls = [];
    const model = new LocalKeeperModel({ fetchImpl: async url => { calls.push(url); return { ok: true,
        json: async () => ({ models: [{ name: 'gemma3:4b', size: 327, remote_host: 'remote' }] }) }; } });
    await assert.rejects(() => model.complete('must stay local'), /not installed/);
    assert.equal(calls.length, 1); assert.ok(calls[0].endsWith('/api/tags'));
});
