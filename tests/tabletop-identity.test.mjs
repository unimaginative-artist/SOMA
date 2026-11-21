import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TabletopIdentity, parseTableIntroduction } from '../core/TabletopIdentity.js';

const vector = (provider, slot = 0) => ({ provider, vector: Array.from({ length: 8 }, (_, i) => i === slot ? 1 : 0) });
const face = (trackId, slot = 0, speakingScore = 0.9) => ({ trackId, bbox: [0.1,0.1,0.2,0.3],
    faceDescriptor: vector('soma-lbp-v1', slot), speakingScore });
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-table-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let time = 100_000;
    const service = new TabletopIdentity({ dataDir: root, now: () => time });
    service.create('table'); const { streamId } = service.start('table');
    const observe = (faces = [face('a')], extra = {}) => {
        time += 200;
        return service.ingest('table', { streamId, capturedAtMs: time, faces,
            audio: { speechActivity: true, overlap: 'UNKNOWN' }, ...extra });
    };
    const enroll = (extra = {}) => service.enroll('table', { streamId, requestId: 'intro_1', trackId: 'a',
        playerName: 'Ben', characterName: 'Mr Green', voiceDescriptor: vector('soma-logbands-v1'), ...extra });
    return { root, service, streamId, observe, enroll, advance: ms => { time += ms; }, now: () => time };
}

test('soft introductions parse the player separately from the character', () => {
    assert.deepEqual(parseTableIntroduction('Hey, my name is Ben I am playing Mr Green'),
        { playerName: 'Ben', characterName: 'Mr Green' });
    assert.deepEqual(parseTableIntroduction("Hi, I'm Owner. I'm playing Mr M."),
        { playerName: 'Owner', characterName: 'Mr M' });
    assert.equal(parseTableIntroduction('Owner is playing Mr M'), null);
    assert.equal(parseTableIntroduction('I attack the general'), null);
});

test('two visible people can be enrolled by explicit selection, without guessing identities', t => {
    const f = fixture(t);
    const before = f.observe([face('a'), face('b', 1)]);
    assert.equal(before.activeSpeaker.status, 'UNKNOWN');
    assert.ok(before.faces.every(row => row.playerId === null));
    f.enroll();
    f.enroll({ requestId: 'intro_2', trackId: 'b', playerName: 'Owner', characterName: 'Mr M',
        voiceDescriptor: vector('soma-logbands-v1', 1) });
    const after = f.observe([face('a', 0, 0.95), face('b', 1, 0.1)]);
    assert.equal(after.faces[0].playerName, 'Ben');
    assert.equal(after.faces[1].characterName, 'Mr M');
    assert.equal(after.activeSpeaker.playerId, after.faces[0].playerId);
    assert.equal(after.activeSpeaker.status, 'HYPOTHESIS');
    assert.equal(after.canExecuteGameActions, false);
    assert.equal(after.calibrated, false);
});

test('enrollment deduplicates retries, rejects changed input, and never returns templates', t => {
    const f = fixture(t); f.observe();
    const first = f.enroll(); const repeated = f.enroll();
    assert.equal(first.revision, repeated.revision);
    assert.equal(repeated.roster.length, 1);
    assert.equal('face' in repeated.roster[0], false);
    assert.equal('voice' in repeated.roster[0], false);
    assert.throws(() => f.enroll({ characterName: 'Other' }), /already used/);
    assert.equal(f.service.get('table').roster.length, 1);
});

test('roster survives restart, but live face and speaker tracks do not', t => {
    const f = fixture(t); f.observe(); f.enroll();
    const restored = new TabletopIdentity({ dataDir: f.root, now: f.now });
    assert.equal(restored.get('table').roster[0].characterName, 'Mr Green');
    assert.equal(restored.get('table').streamId, null);
    const fresh = restored.start('table');
    assert.notEqual(fresh.streamId, f.streamId);
    assert.throws(() => restored.ingest('table', { streamId: f.streamId }), /expired/);
    const observation = restored.ingest('table', { streamId: fresh.streamId, capturedAtMs: f.now()+1,
        faces: [face('a')], audio: { speechActivity: true } });
    assert.equal(observation.faces[0].playerId, null);
});

test('overlapping candidates and insufficient temporal evidence abstain', t => {
    const f = fixture(t); f.observe([face('a'), face('b', 1)]); f.enroll();
    assert.equal(f.observe([face('a', 0, 0.9), face('b', 1, 0.85)]).activeSpeaker.status, 'UNKNOWN');
    assert.equal(f.observe([face('a', 0, null)]).activeSpeaker.status, 'UNKNOWN');
    assert.equal(f.observe([face('a')], { audio: { speechActivity: false } }).activeSpeaker.status, 'UNKNOWN');
});

test('changed face appearance breaks a geometric identity binding', t => {
    const f = fixture(t); f.observe(); f.enroll();
    const result = f.observe([face('a', 1)]);
    assert.equal(result.faces[0].playerId, null);
    assert.equal(result.activeSpeaker.status, 'UNKNOWN');
});

test('worker restart cannot reuse a prior face track identity', t => {
    const f = fixture(t); f.observe([face('a')], { workerEpoch: 'worker_a' }); f.enroll();
    const result = f.observe([face('a')], { workerEpoch: 'worker_b' });
    assert.equal(result.faces[0].playerId, null);
    assert.equal(result.activeSpeaker.status, 'UNKNOWN');
});

test('stale tracks, stale media, old streams and unsafe session paths are rejected', t => {
    const f = fixture(t); f.observe(); f.advance(3000);
    assert.throws(() => f.enroll(), /currently visible/);
    assert.throws(() => f.service.create('../elsewhere'), /Invalid session/);
    assert.throws(() => f.service.checkObservation('table', { streamId: f.streamId,
        capturedAtMs: f.now()-30_000 }), /Stale/);
    assert.throws(() => f.service.enroll('table', { streamId: f.streamId, requestId: 'x',
        playerName: 'Ben', characterName: 'Mr Green', voiceDescriptor: { provider: 'soma-logbands-v1', vector: [NaN] } }), /descriptor/);
});

test('voice comparison remains an unverified hint even with a perfect descriptor match', t => {
    const f = fixture(t); f.observe(); f.enroll();
    const result = f.service.voiceHint('table', f.streamId, vector('soma-logbands-v1'));
    assert.equal(result.candidate.playerName, 'Ben');
    assert.equal(result.status, 'UNVERIFIED_HINT');
    assert.equal(result.canExecuteGameActions, false);
});

test('conflicting voice and visual hypotheses suppress an attributed speaker', t => {
    const f = fixture(t); f.observe([face('a'), face('b', 1)]); f.enroll();
    f.enroll({ requestId: 'intro_2', trackId: 'b', playerName: 'Owner', characterName: 'Mr M',
        voiceDescriptor: vector('soma-logbands-v1', 1) });
    f.service.voiceHint('table', f.streamId, vector('soma-logbands-v1', 1));
    const observation = f.observe([face('a', 0, 0.95), face('b', 1, 0.1)]);
    assert.equal(observation.activeSpeaker.status, 'UNKNOWN');
    assert.equal(observation.activeSpeaker.reason, 'AUDIO_VISUAL_IDENTITY_CONFLICT');
});

test('a missing primary file recovers the last durable roster backup', t => {
    const f = fixture(t); f.observe(); f.enroll();
    f.enroll({ requestId: 'intro_2', characterName: 'Mr White' });
    fs.writeFileSync(path.join(f.root, 'table.json'), '{broken');
    const recovered = new TabletopIdentity({ dataDir: f.root, now: f.now });
    assert.equal(recovered.get('table').roster[0].characterName, 'Mr Green');
});
