import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import kevinRoutes from '../server/routes/kevinRoutes.js';
import defenderModule from '../server/utils/KevinDefender.cjs';

const { KevinDefender, normalizeSnapshot, matchDefenderRequest, defenderTimeline, defenderRemovalReview } = defenderModule;
const now = Date.parse('2026-11-17T12:00:00.000Z');
const at = offset => new Date(now + offset).toISOString();
const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const other = 'aaaaaaaa-bbbb-cccc-dddd-aaaaaaaaaaaa';
const requested = { mode: 'quick', requestedAt: at(0), baseline: 10 };
const protection = { mode: 'Normal', service: true, antivirus: true, realTime: true, tamperProtection: null,
    signaturesOutOfDate: false, definitionVersion: '1.2.3.4', definitionsUpdatedAt: at(-60_000) };
const event = (eventId, recordId, fields = {}) => ({ eventId, recordId, scanId: id, at: at(10_000 * (recordId - 10)),
    mode: 'quick', currentAccount: true, systemAccount: false, ...fields });
const snapshot = ({ scans = [], threats = [],...extra } = {}) => normalizeSnapshot({ protection, scans, threats, ...extra }, now);

test('read coverage is independent and unknown fields do not become false', () => {
    let result = snapshot({ scans: null });
    assert.equal(result.protection.realTime, true);
    assert.equal(result.protection.tamperProtection, null);
    assert.deepEqual(result.coverage, { protection: 'checked', scans: 'unavailable', detections: 'checked' });
    assert.equal(snapshot({ scans: [{ events: 'broken' }] }).coverage.scans, 'partial');
    result = normalizeSnapshot(null, now);
    assert.equal(result.protection, null);
    assert.deepEqual(result.coverage, { protection: 'unavailable', scans: 'unavailable', detections: 'unavailable' });
});

test('a detection is not a quarantine, and scan start is not a finish', () => {
    const scan = snapshot({ scans: [event(1000, 11), event(1002, 12)], threats: [
        { detectionId: id, threatId: '12345', statusId: 3, actionSuccess: true, detectedAt: at(0), changedAt: at(10_000),
            resourcePath: 'PRIVATE_RESOURCE' },
        { detectionId: other, statusId: 6, actionSuccess: false, detectedAt: at(0), changedAt: at(10_000),
            rawName: 'PRIVATE_RESOURCE' }
    ] });
    const rows = defenderTimeline(scan);
    assert.deepEqual(rows.map(row => row.status), ['scan_started', 'scan_stopped', 'detected', 'quarantined', 'detected', 'action_failed']);
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_RESOURCE/);
    assert.deepEqual(defenderTimeline(snapshot({ threats: [{ detectionId: id, statusId: 3, detectedAt: at(0) }] }))
        .map(row => row.status), ['detected']);
});

test('removal review lists only recent actionable Windows records and strips raw resources', () => {
    const record = { detectionId: id, threatId: '12345', threatName: 'Trojan:Win32/Fixture.A!test', statusId: 3, actionSuccess: true,
        detectedAt: at(-60_000), changedAt: at(-30_000), resourcePath: 'PRIVATE_RESOURCE' };
    const scan = snapshot({ threats: [record,
        { ...record, detectionId: other, statusId: 1, actionSuccess: null, threatName: 'C:Users/PRIVATE_RESOURCE' },
        { ...record, detectionId: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee', statusId: 4 },
        { ...record, detectionId: 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee', changedAt: null, remediatedAt: null,
            detectedAt: at(-15 * 24 * 60 * 60 * 1000) }] });
    const review = defenderRemovalReview(scan);
    assert.deepEqual(review.map(row => row.status), ['quarantined', 'detected']);
    assert.equal(review[0].threatName, record.threatName);
    assert.equal(review[0].detectedAt, record.detectedAt);
    assert.equal(review[1].threatName, null);
    assert.doesNotMatch(JSON.stringify(review), /PRIVATE_RESOURCE/);
});

test('superseded or ambiguous Defender records never get an actionable removal review', () => {
    const record = { detectionId: id, threatId: '12345', statusId: 3, actionSuccess: true,
        detectedAt: at(-60_000), changedAt: at(-30_000) };
    for (const newer of [
        { ...record, statusId: 4, changedAt: at(-10_000) },
        { ...record, statusId: null, actionSuccess: null, changedAt: at(-10_000) },
        { ...record, statusId: 4 }
    ]) {
        assert.deepEqual(defenderRemovalReview(snapshot({ threats: [record, newer] })), []);
    }
});

test('request only completes on the terminal event for the observed scan ID and mode', () => {
    let records = [event(1000, 11), event(1001, 12, { scanId: other }), event(1001, 13, { mode: 'full' })];
    assert.equal(matchDefenderRequest(requested, snapshot({ scans: records }), now + 40_000).state, 'observed_running');
    records = [...records, event(1001, 14)];
    let result = matchDefenderRequest(requested, snapshot({ scans: records }), now + 45_000);
    assert.equal(result.state, 'finished');
    assert.equal(result.startRecordId, 11);
    assert.equal(result.endRecordId, 14);
    result = matchDefenderRequest(requested, snapshot({ scans: [event(1000, 11), event(1002, 12)] }), now + 30_000);
    assert.equal(result.state, 'stopped');
});

test('scheduled, stale, ambiguous, and missing events cannot confirm a scan', () => {
    const stale = event(1000, 9);
    const scheduled = event(1000, 11, { systemAccount: true, currentAccount: false });
    const terminal = event(1001, 12);
    assert.equal(matchDefenderRequest(requested, snapshot({ scans: [stale, scheduled, terminal] }), now + 130_000).state, 'unconfirmed');
    assert.equal(matchDefenderRequest(requested, snapshot({ scans: [event(1000, 11), event(1000, 12, { scanId: other }), terminal] }),
        now + 150_000).state, 'unconfirmed');
    assert.equal(matchDefenderRequest(requested, snapshot({ scans: [] }), now + 10_000), null);
    assert.equal(matchDefenderRequest(requested, snapshot({ scans: null }), now + 150_000).state, 'unconfirmed');
});

test('Defender accepts one bounded request and command success never proves completion', async () => {
    let runs = 0;
    let clock = now;
    let scans = [];
    const service = new KevinDefender({ platform: 'win32', now: () => clock,
        read: async () => ({ protection, scans, threats: [] }),
        launch: async mode => { assert.equal(mode, 'quick'); runs++; } });
    assert.equal((await service.start('custom')).accepted, false);
    assert.equal((await service.start('quick', () => true)).accepted, false);
    const outcomes = await Promise.all([service.start('quick'), service.start('full')]);
    assert.equal(outcomes.filter(row => row.accepted).length, 1);
    await service.pending;
    assert.equal(runs, 1);
    let status = await service.status();
    assert.equal(status.request.command, 'returned');
    assert.equal(status.request.state, 'requested');
    assert.equal(status.canRequestScan, false);
    clock += 20_000;
    scans = [event(1000, 11)];
    status = await service.status();
    assert.equal(status.request.state, 'observed_running');
    clock += 20_000;
    scans = [...scans, event(1001, 12)];
    status = await service.status([{ id: 'audit-uuid', source: 'kevin_audit', at: at(30_000), status: 'audit_incomplete' }]);
    assert.equal(status.request.state, 'finished');
    assert.equal(status.canRequestScan, true);
    assert.deepEqual(status.timeline.map(row => row.source), ['kevin_audit', 'defender', 'defender']);
});

test('scan launch is blocked when Defender visibility is unavailable or another Windows scan is open', async () => {
    for (const raw of [{ protection, scans: null, threats: [] }, { protection, scans: [event(1000, 11, { at: at(-1) })], threats: [] },
        { protection: { ...protection, mode: 'Passive Mode' }, scans: [], threats: [] }]) {
        const service = new KevinDefender({ platform: 'win32', now: () => now, read: async () => raw,
            launch: async () => assert.fail('A blocked request must not call Windows') });
        assert.equal((await service.start('quick')).accepted, false);
    }
});

test('live route contract rejects remote origin, missing consent, and arbitrary arguments before calling Defender', async t => {
    const app = express();
    app.use(express.json());
    app.use('/api/kevin', kevinRoutes);
    const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
    t.after(() => new Promise(resolve => listener.close(resolve)));
    const origin = 'http://127.0.0.1:' + listener.address().port;
    const post = (body, headers = {}) => fetch(origin + '/api/kevin/security/defender/scan', { method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ mode: 'quick', consent: true }, { Origin: 'https://example.org' })).status, 403);
    assert.equal((await post({ mode: 'quick', consent: false })).status, 400);
    assert.equal((await post({ mode: 'quick', consent: true, path: 'C:\\' })).status, 400);
    assert.equal((await post({ mode: 'offline', consent: true })).status, 400);
});
