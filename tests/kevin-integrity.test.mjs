import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import express from 'express';
import kevinRoutes from '../server/routes/kevinRoutes.js';
import integrity from '../server/utils/KevinIntegrityBaseline.cjs';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { KevinIntegrityBaseline, WATCHED } = integrity;
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-kevin-integrity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (name, text) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    write('package.json', 'PRIVATE_SECRET_A');
    const service = new KevinIntegrityBaseline({ root });
    return { root, write, service, save: () => { const state = service.compare(); return service.saveReference(state); } };
}

test('status is read-only; legacy rolling baseline is retained, not imported as safe', t => {
    const { root, write, service } = fixture(t);
    write('data/kevin/file-baseline.json', '{"files":{"package.json":"fabricated"}}');
    const before = fs.readFileSync(path.join(root, 'data/kevin/file-baseline.json'));
    const result = service.status();
    assert.equal(result.status, 'reference_required');
    assert.equal(result.observationId, null);
    assert.equal(result.legacyReference, 'retained_not_imported');
    assert.equal(fs.existsSync(service.databasePath), false);
    assert.deepEqual(fs.readFileSync(path.join(root, 'data/kevin/file-baseline.json')), before);
});

test('comparison never establishes a reference, stores no file contents, and repeated input is idempotent', t => {
    const { service } = fixture(t);
    const first = service.compare();
    assert.equal(first.referenceId, null);
    assert.equal(first.rows.length, WATCHED.length);
    for (let i = 0; i < 3; i++) assert.equal(service.compare().observationId, first.observationId);
    assert.equal(service.status().history.length, 1);
    assert.doesNotMatch(fs.readFileSync(service.databasePath).toString(), /PRIVATE_SECRET_A/);
});

test('add/change/remove remain detected through repeated comparisons and restart; reference and history are retained', t => {
    const { root, write, service, save } = fixture(t);
    const initial = save();
    write('package.json', 'changed'); write('.env', 'PRIVATE_SECRET_B');
    fs.rmSync(path.join(root, 'package.json'));
    let state = service.compare();
    assert.equal(state.rows.find(row => row.name === '.env').status, 'added');
    assert.equal(state.rows.find(row => row.name === 'package.json').status, 'removed');
    write('package.json', 'changed');
    state = service.compare();
    assert.equal(state.rows.find(row => row.name === 'package.json').status, 'changed');
    assert.equal(state.referenceId, initial.referenceId);
    const resumed = new KevinIntegrityBaseline({ root });
    assert.equal(resumed.compare().observationId, state.observationId);
    assert.equal(resumed.status().history.length, 3);
    const replaced = resumed.saveReference(state);
    assert.equal(replaced.referenceCount, 2);
    assert.equal(replaced.status, 'unchanged_in_checked_scope');
    assert.equal(replaced.referenceKind, 'operator_observed_not_known_safe');
    assert.equal(resumed.saveReference(replaced).referenceCount, 2);
});

test('unreadable files are not removed or accepted as a reference and errors do not expose contents', t => {
    const { root, service, save } = fixture(t);
    const original = save();
    const io = Object.create(fs);
    io.openSync = () => { throw Object.assign(new Error('PRIVATE_SECRET_C'), { code: 'EACCES' }); };
    const denied = new KevinIntegrityBaseline({ root, io });
    const result = denied.compare();
    assert.equal(result.status, 'incomplete');
    assert.equal(result.rows.find(row => row.name === 'package.json').status, 'unreadable');
    assert.equal(result.rows.find(row => row.name === 'package.json').reason, 'EACCES');
    assert.equal(result.referenceId, original.referenceId);
    assert.equal(result.canSaveReference, false);
    assert.throws(() => denied.saveReference(result), /Unreadable/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SECRET/);
    assert.equal(service.compare().status, 'unchanged_in_checked_scope');
});

test('oversize and symlink files are unreadable, never followed or removed', t => {
    const { root, write, service } = fixture(t);
    const file = path.join(root, 'package.json');
    fs.truncateSync(file, 16 * 1024 * 1024 + 1);
    assert.equal(service.compare().rows.find(row => row.name === 'package.json').reason, 'unsupported_file');
    fs.rmSync(file); write('external/secret', 'DO_NOT_READ');
    // A directory junction works without Windows symlink privileges.
    fs.mkdirSync(path.join(root, 'config'));
    fs.rmSync(path.join(root, 'config'), { recursive: true });
    fs.symlinkSync(path.join(root, 'external'), path.join(root, 'config'), 'junction');
    assert.equal(service.compare().rows.find(row => row.name === 'config/api-keys.env').reason, 'unsafe_path');
});

test('reference save rejects stale observation, changed files, and competing reference changes', t => {
    const { write, service, save } = fixture(t);
    const first = service.compare();
    write('package.json', 'changed');
    assert.throws(() => service.saveReference(first), /compare again/);
    const second = save();
    assert.throws(() => service.saveReference(first), /compare again/);
    write('.env', 'new');
    const third = service.compare();
    const fourth = service.saveReference(third);
    assert.throws(() => service.saveReference(third), /compare again/);
    assert.equal(fourth.referenceCount, 2);
    assert.equal(second.referenceCount, 1);
});

test('corrupt persisted observation fails closed without replacing reference', t => {
    const { service, save } = fixture(t);
    const original = save();
    const db = new Database(service.databasePath);
    db.prepare('UPDATE observations SET payload = ?').run('{}'); db.close();
    assert.throws(() => service.status(), /invalid/);
    assert.throws(() => service.compare(), /invalid/);
    assert.throws(() => service.saveReference(original), /invalid/);
    const check = new Database(service.databasePath);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM references_saved').get().n, 1); check.close();
});

test('database transaction rollback leaves no observation or event after persistence failure', t => {
    const { service, write, save } = fixture(t); const first = save();
    const db = new Database(service.databasePath);
    db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON change_events BEGIN SELECT RAISE(ABORT, 'fixture_failure'); END;"); db.close();
    write('package.json', 'changed');
    assert.throws(() => service.compare(), /fixture_failure/);
    assert.equal(service.status().observationId, first.observationId);
    assert.equal(service.status().history.length, 1);
});

test('a separate process retains reference and deduplicates the same input', t => {
    const { root, service, save } = fixture(t); const first = save();
    const modulePath = require.resolve('../server/utils/KevinIntegrityBaseline.cjs');
    const child = spawnSync(process.execPath, ['-e', `const {KevinIntegrityBaseline}=require(${JSON.stringify(modulePath)});process.stdout.write(JSON.stringify(new KevinIntegrityBaseline({root:${JSON.stringify(root)}}).compare()));`], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.referenceId, first.referenceId);
    assert.equal(result.observationId, first.observationId);
    assert.equal(service.status().history.length, 1);
});

test('concurrent processes produce one observation per transition, including a change back', async t => {
    const { root, write, service, save } = fixture(t); save();
    write('package.json', 'concurrent change');
    const modulePath = require.resolve('../server/utils/KevinIntegrityBaseline.cjs');
    const run = () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', `const {KevinIntegrityBaseline}=require(${JSON.stringify(modulePath)});new KevinIntegrityBaseline({root:${JSON.stringify(root)}}).compare();`]);
        let error = ''; child.stderr.on('data', data => { error += data; }); child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(error)));
    });
    await Promise.all([run(), run(), run(), run()]);
    assert.equal(service.status().history.length, 2);
    write('package.json', 'PRIVATE_SECRET_A');
    assert.equal(service.compare().status, 'unchanged_in_checked_scope');
    assert.equal(service.status().history.length, 3);
    assert.equal(service.compare().history.length, 3);
});

test('HTTP production route uses the same durable predicate and requires consent for reference replacement', async t => {
    const { service, write } = fixture(t);
    const singleton = integrity.fileIntegrity;
    const originals = Object.fromEntries(['status', 'compare', 'saveReference'].map(name => [name, singleton[name]]));
    for (const name of Object.keys(originals)) singleton[name] = service[name].bind(service);
    t.after(() => { for (const name of Object.keys(originals)) singleton[name] = originals[name]; });
    const app = express(); app.use(express.json()); app.use('/api/kevin', kevinRoutes);
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const post = (route, body) => fetch(origin + '/api/kevin/security/integrity/' + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const first = await (await post('compare', { consent: true })).json();
    const ref = { consent: true, observationId: first.observationId, referenceId: first.referenceId };
    assert.equal((await post('reference', { ...ref, consent: false })).status, 400);
    assert.equal(service.status().referenceCount, 0);
    assert.equal((await post('reference', ref)).status, 200);
    write('package.json', 'changed');
    const changed = await (await post('compare', { consent: true })).json();
    assert.equal(changed.status, 'changes_detected');
    assert.equal((await post('reference', ref)).status, 409);
    assert.equal(service.status().referenceCount, 1);
});

test('HTTP guards reject non-local origins, arbitrary scope, missing consent and old reset endpoint', async t => {
    const app = express(); app.use(express.json()); app.use('/api/kevin', kevinRoutes);
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const post = (route, body, headers = {}) => fetch(origin + '/api/kevin/' + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post('security/integrity/compare', { consent: true }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('security/integrity/compare', {})).status, 400);
    assert.equal((await post('security/integrity/compare', { consent: true, files: ['/arbitrary'] })).status, 400);
    assert.equal((await post('security/integrity/reference', { consent: true })).status, 400);
    assert.equal((await post('security/integrity/reference', { consent: true, observationId: {}, referenceId: null })).status, 400);
    assert.equal((await post('local-watch/rebaseline', {})).status, 410);
    assert.equal((await post('local-watch/rebaseline', {}, { Origin: 'https://evil.example' })).status, 403);
});
