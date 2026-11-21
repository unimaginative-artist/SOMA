import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { IdentityArbiter } from '../arbiters/IdentityArbiter.js';
import { EVIDENCE_REVIEWER } from '../config/personas/EvidenceReviewer.js';
import { createIdentityPersonaRoutes } from '../server/routes/identityPersonaRoutes.js';
import { localOnlyGuard } from '../server/loaders/localOnlyGuard.js';
import { BusinessPlanOrchestrator } from '../server/business-planning/BusinessPlanOrchestrator.js';

test('persona API guards changes and only updates a registered card routing hint', async t => {
    const tmp = await fs.realpath(os.tmpdir());
    const base = await fs.mkdtemp(path.join(tmp, 'soma-persona-test-'));
    t.after(async () => {
        const resolved = await fs.realpath(base);
        assert.equal(path.dirname(resolved), tmp);
        assert.match(path.basename(resolved), /^soma-persona-test-/);
        await fs.rm(resolved, { recursive: true, force: true });
    });
    const repo = path.join(base, 'cards');
    await fs.mkdir(repo);
    const card = path.join(repo, 'fixture.md');
    const outside = path.join(base, 'outside.md');
    const original = '---\r\nname: Fixture\r\ndescription: |-\r\n  keep this: unchanged\r\n---\r\n# Keep the body\r\n';
    await fs.writeFile(card, original);
    await fs.writeFile(outside, original);
    const arbiter = new IdentityArbiter({ repoPath: repo });
    t.after(() => arbiter.shutdown());
    arbiter.registerPersona(EVIDENCE_REVIEWER.name, EVIDENCE_REVIEWER);
    arbiter.registerPersona(EVIDENCE_REVIEWER.name, { content: 'unreviewed replacement' });
    assert.equal(arbiter.personas.get(EVIDENCE_REVIEWER.name), EVIDENCE_REVIEWER);
    arbiter.registerPersona('Fixture', { name: 'Fixture', path: card, lobe: 'AURORA' });
    arbiter.registerPersona('Fixture', { name: 'Fixture', path: card, lobe: 'LOGOS' });
    assert.deepEqual(arbiter.getPersonasByLobe('AURORA'), []);
    const app = express();
    app.use(express.json(), localOnlyGuard);
    app.use('/api/identity', createIdentityPersonaRoutes({ identityArbiter: arbiter }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const post = (route, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/identity/${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body), signal: AbortSignal.timeout(3000)
    });
    const update = { name: 'Fixture', updates: { preferredBrain: 'THALAMUS' } };
    assert.equal((await post('persona/update', update, { 'x-forwarded-for': '192.0.2.88' })).status, 403);
    assert.equal((await post('active', { name: 'Fixture' }, { 'x-forwarded-for': '192.0.2.88' })).status, 403);
    assert.equal((await post('persona/update', { name: 'Fixture', updates: { preferredBrain: 'LOGOS', path: outside } })).status, 400);
    assert.equal((await post('persona/update', { name: 'Fixture', updates: { preferredBrain: 'LOGOS\nname: forged' } })).status, 400);
    assert.equal((await post('active', { name: EVIDENCE_REVIEWER.name })).status, 409);
    assert.equal((await post('persona/update', { ...update, name: EVIDENCE_REVIEWER.name })).status, 409);
    assert.equal(await fs.readFile(card, 'utf8'), original);
    assert.equal((await post('active', { name: 'Fixture' })).status, 200);
    const accepted = await post('persona/update', update);
    assert.equal(accepted.status, 200);
    assert.equal(arbiter.getActivePersona().preferredBrain, 'THALAMUS');
    assert.equal(await fs.readFile(card, 'utf8'), original.replace('\r\n---\r\n#', '\r\npreferredBrain: THALAMUS\r\n---\r\n#'));
    assert.equal(await fs.readFile(outside, 'utf8'), original);
    arbiter.registerPersona('Fixture', { name: 'Fixture', path: outside, lobe: 'LOGOS' });
    assert.equal((await post('persona/update', update)).status, 409);
    assert.equal(await fs.readFile(outside, 'utf8'), original);
    const junction = path.join(repo, 'redirect');
    await fs.symlink(base, junction, 'junction');
    arbiter.registerPersona('Fixture', { name: 'Fixture', path: path.join(junction, 'outside.md'), lobe: 'LOGOS' });
    assert.equal((await post('persona/update', update)).status, 409);
    assert.equal(await fs.readFile(outside, 'utf8'), original);
});

test('degraded or empty model output cannot become an Evidence Reviewer memo', async () => {
    const fixture = new BusinessPlanOrchestrator({ brain: { reason: async () => ({ text: 'overloaded', degraded: true }) } });
    const options = { persona: EVIDENCE_REVIEWER, requireUsableReply: true };
    await assert.rejects(fixture._reason('Review', options), /usable advisory memo/);
    fixture.system.brain.reason = async () => ({ ok: true });
    await assert.rejects(fixture._reason('Review', options), /usable advisory memo/);
});
