import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TabletopIdentity } from '../core/TabletopIdentity.js';
import createTabletopRoutes from '../server/routes/tabletopRoutes.js';
import { isGuardedPath } from '../server/loaders/localOnlyGuard.js';

async function harness(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-table-http-'));
    const identity = new TabletopIdentity({ dataDir: root });
    let release, called = 0;
    const worker = { getStatus: () => ({ running: false }), stop() {}, request: async (action, body) => {
        called++;
        if (action === 'observe') return await new Promise(resolve => { release = () => resolve({ ...body,
            faces: [], audio: { speechActivity: false }, method: 'test-fixture' }); });
        throw new Error('Unexpected worker call');
    } };
    const app = express(); app.use(express.json());
    app.use('/api/tabletop', createTabletopRoutes({}, { identity, observer: worker }));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${server.address().port}/api/tabletop`;
    const request = async (route, body, headers = {}) => {
        const response = await fetch(base+route, { method: body === undefined ? 'GET' : 'POST',
            headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    };
    return { request, identity, calls: () => called, release: () => release?.() };
}

test('tabletop capability status is truthful and never starts a media worker', async t => {
    const f = await harness(t);
    const response = await f.request('/health');
    assert.equal(response.status, 200);
    assert.equal(response.body.capabilities.automaticGameActions, false);
    assert.equal(response.body.capabilities.trainedFaceRecognition, false);
    assert.equal(f.calls(), 0);
    assert.equal(isGuardedPath('/api/tabletop/sessions/room/start'), true);
});

test('session creation, start and stop work without opening any devices', async t => {
    const f = await harness(t);
    await f.request('/sessions/room', {});
    const started = await f.request('/sessions/room/start', {});
    assert.ok(started.body.session.streamId);
    const stopped = await f.request('/sessions/room/stop', { streamId: started.body.session.streamId });
    assert.equal(stopped.body.session.streamId, null);
    assert.equal(f.calls(), 0);
});

test('cross-origin browser writes and invalid media are rejected before worker execution', async t => {
    const f = await harness(t);
    assert.equal((await f.request('/sessions/room', {}, { Origin: 'https://unrelated.example' })).status, 403);
    await f.request('/sessions/room', {});
    const { body } = await f.request('/sessions/room/start', {});
    const invalid = await f.request('/sessions/room/observe', { streamId: body.session.streamId, capturedAtMs: Date.now(),
        imageBase64: '', audioPcm16: '', sampleRate: 48000 });
    assert.equal(invalid.status, 400); assert.equal(f.calls(), 0);
});

test('an in-flight observation cannot restore a stopped stream', async t => {
    const f = await harness(t);
    await f.request('/sessions/room', {});
    const { body } = await f.request('/sessions/room/start', {});
    const streamId = body.session.streamId;
    const waiting = f.request('/sessions/room/observe', { streamId, capturedAtMs: Date.now(),
        imageBase64: 'AA==', audioPcm16: '', sampleRate: 16000 });
    for (let i = 0; i < 100 && !f.calls(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(f.calls(), 1);
    await f.request('/sessions/room/stop', { streamId });
    f.release();
    assert.equal((await waiting).status, 409);
    assert.equal(f.identity.get('room').latest, null);
});
