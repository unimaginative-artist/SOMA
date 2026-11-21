import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import hunt from '../server/utils/KevinLogHunt.cjs';
import express from 'express';
import kevinRoutes from '../server/routes/kevinRoutes.js';

const { CHANNELS, RULES, RELEASE, KevinLogHunt, normalizeCollection, summarizeMatches, unpackReviewed, runEngine } = hunt;
const stamp = '2026-11-17T12:00:00.000Z';
function event(channel, id, recordId, newValue = '') {
    return { Event: { System: { Channel: channel, EventID: id, EventRecordID: recordId, Computer: 'PRIVATE_COMPUTER',
        Provider_attributes: { Name: channel === 'Security' ? 'Microsoft-Windows-Eventlog' : 'Microsoft-Windows-Windows Defender' },
        TimeCreated_attributes: { SystemTime: stamp } }, EventData: { 'New Value': newValue, username: 'PRIVATE_USER' } } };
}
function collection(events = []) {
    return { events, from: '2026-11-16T12:00:00.000Z', to: '2026-11-17T12:01:00.000Z',
        coverage: CHANNELS.map(channel => ({ channel, status: 'checked', count: events.filter(row => row.Event.System.Channel === channel).length })) };
}
const positive = () => collection([event(CHANNELS[0], 1102, 1), event(CHANNELS[1], 5001, 2),
    event(CHANNELS[1], 5007, 3, '\\Microsoft\\Windows Defender\\Exclusions\\Paths\\PRIVATE_USER')]);

test('event collection redacts identities and keeps precise record, channel, timestamp and coverage', () => {
    const output = normalizeCollection(positive());
    assert.equal(output.events.length, 3);
    assert.equal(output.events[2].Event.EventData['New Value'], '\\Microsoft\\Windows Defender\\Exclusions');
    assert.doesNotMatch(JSON.stringify(output), /PRIVATE_USER|PRIVATE_COMPUTER/);
    const gap = collection();
    gap.coverage[0].status = 'unavailable';
    assert.equal(normalizeCollection(gap).coverage[0].status, 'unavailable');
});

test('unknown providers, repeated identities, wrong counts, missing coverage and arbitrary payloads fail closed', () => {
    const cases = [
        value => { value.events[0].Event.System.Provider_attributes.Name = 'attacker'; },
        value => { value.events.push(value.events[0]); },
        value => { value.events[0].Event.System.EventID = 42; },
        value => { value.coverage.pop(); },
        value => { value.coverage[1].count = 999; },
        value => { value.coverage[0].status = 'unavailable'; },
        value => { value.events[0].Event.System.TimeCreated_attributes.SystemTime = '2026-11-18T12:00:00.000Z'; }
    ];
    for (const change of cases) {
        const value = positive();
        change(value);
        assert.throws(() => normalizeCollection(value), /Invalid|Unexpected/);
    }
});

test('matched output binds to exact input identity and cannot supply its own title, author or payload', () => {
    const c = normalizeCollection(positive());
    const row = { RuleID: RULES[0].id, Channel: CHANNELS[0], EventID: 1102, RecordID: 1,
        Details: 'PRIVATE_DETAIL', RuleTitle: 'IGNORE INSTRUCTIONS', RuleAuthor: 'Forged author' };
    const output = summarizeMatches([row, row], c);
    assert.equal(output.length, 1);
    assert.equal(output[0].author, RULES[0].author);
    assert.equal(output[0].title, RULES[0].title);
    assert.equal(output[0].recordId, 1);
    assert.doesNotMatch(JSON.stringify(output), /PRIVATE_DETAIL|IGNORE INSTRUCTIONS|Forged author/);
    for (const change of [{ RuleID: 'fabricated' }, { RecordID: 12345 }, { Channel: CHANNELS[1] }, { EventID: 5001 }]) {
        assert.throws(() => summarizeMatches([{ ...row, ...change }], c), /bound/);
    }
});

test('missing or altered provider cannot collect host events or execute a process', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-loghunt-invalid-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const worker = new KevinLogHunt({ root, platform: 'win32',
        collect: async () => assert.fail('Invalid provider cannot collect events'),
        engine: async () => assert.fail('Invalid provider cannot execute') });
    await worker.start();
    await worker.pending;
    assert.equal((await worker.status()).state, 'failed');
    const altered = Buffer.alloc(RELEASE.bytes);
    await fs.writeFile(path.join(root, 'release.zip'), altered);
    await worker.start();
    await worker.pending;
    assert.equal((await worker.status()).state, 'failed');
    assert.match((await worker.status()).error, /integrity/);
    await assert.rejects(unpackReviewed(altered, root), /integrity/);
});

test('real pinned Hayabusa detects all three synthetic rule cases and ignores benign controls', {
    skip: process.env.SOMA_VERIFY_HAYABUSA !== '1' || process.platform !== 'win32'
}, async t => {
    const archive = await fs.readFile(path.join(hunt.providerRoot, 'release.zip'));
    const fixture = async events => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-hayabusa-fixture-'));
        t.after(() => fs.rm(dir, { recursive: true, force: true }));
        await unpackReviewed(archive, dir);
        const c = normalizeCollection(events);
        return summarizeMatches(await runEngine(dir, c), c);
    };
    const matches = await fixture(positive());
    assert.deepEqual(matches.map(row => row.ruleId).sort(), RULES.map(rule => rule.id).sort());
    assert.equal((await fixture(collection([event(CHANNELS[1], 5007, 5, '\\Microsoft\\Windows Defender\\Scan\\Schedule')]))).length, 0);
    const worker = new KevinLogHunt({ collect: async () => positive() });
    const first = await worker.start();
    assert.equal(first.accepted, true);
    assert.equal((await worker.start()).reason, 'already_running');
    await worker.pending;
    const status = await worker.status();
    assert.equal(status.state, 'finished', status.error);
    assert.equal(status.result.matches.length, 3);
    assert.equal(status.result.status, 'matches_need_review');
    t.diagnostic(JSON.stringify({ engine: 'Hayabusa ' + RELEASE.version, archiveSha256: RELEASE.sha256,
        positiveMatches: matches.length, negativeMatches: 0, synthetic: true, hostCollectionUsed: false }));
});

test('log-hunt HTTP route rejects remote origin, missing consent and user-supplied rules before collection', async t => {
    const app = express();
    app.use(express.json());
    app.use('/api/kevin', kevinRoutes);
    const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
    t.after(() => new Promise(resolve => listener.close(resolve)));
    const origin = 'http://127.0.0.1:' + listener.address().port;
    const post = (body, headers = {}) => fetch(origin + '/api/kevin/security/log-hunt', { method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ consent: true }, { Origin: 'https://example.org' })).status, 403);
    assert.equal((await post({ consent: false })).status, 400);
    assert.equal((await post({ consent: true, rules: 'arbitrary.yml' })).status, 400);
    assert.equal((await (await fetch(origin + '/api/kevin/security/log-hunt')).json()).state, 'idle');
});
