import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import express from 'express';
import { startArchivedResearchAdoption, ARCHIVED_RESEARCH_COMPARISON } from '../core/ArchivedResearchAdoption.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { CAPABILITY_TRIALS } from '../core/CapabilityTrialRegistry.js';
import archivedResearchRoutes from '../server/routes/archivedResearchRoutes.js';

const digest = value => createHash('sha256').update(value).digest('hex');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-archived-adoption-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = [...CAPABILITY_TRIALS.research.tests, ...CAPABILITY_TRIALS.research.holdoutTests];
  await fs.mkdir(path.join(root, 'core'), { recursive: true });
  await fs.mkdir(path.join(root, 'tests'), { recursive: true });
  for (const file of files) await fs.writeFile(path.join(root, file), '// pinned test fixture\n');
  const source = 'export const original = true;\n';
  await fs.writeFile(path.join(root, 'core/ResearchSourcePolicy.js'), source);
  const receipt = { state: 'comparison_passed', source: 'core/ResearchSourcePolicy.js', sourceHash: digest(source),
    suiteFingerprint: digest(JSON.stringify(files.map(file => [file, digest('// pinned test fixture\n')]))),
    patch: { files: [{ path: 'core/ResearchSourcePolicy.js', mode: 'surgical', edits: [{ old: 'true', new: 'false' }] }] } };
  const receiptPath = path.join(root, 'data/self-evolution/provider-comparisons', ARCHIVED_RESEARCH_COMPARISON, 'receipt.json');
  await fs.mkdir(path.dirname(receiptPath), { recursive: true });
  await fs.writeFile(receiptPath, JSON.stringify(receipt));
  const store = new ExecutionJobStore({ root });
  const calls = [];
  const system = { selfModificationGovernance: { ready: true, records: [] }, executionJobStore: store,
    selfModPipeline: { propose: async (...args) => {
      calls.push(args); return { state: 'deferred', implemented: false, reason: 'Independent reviewer rejected', entry: { failureStage: 'nemesis_review' } };
    } } };
  const tasks = [];
  return { root, system, store, calls, tasks, receiptPath, receipt, defer: task => tasks.push(task) };
}

test('archived adoption is operator-assisted, exact-scope, once-only, and still requires real review', async t => {
  const f = await fixture(t);
  const results = await Promise.all([startArchivedResearchAdoption(f), startArchivedResearchAdoption(f)]);
  assert.equal(results[0].jobId, results[1].jobId);
  assert.equal(f.tasks.length, 1);
  await f.tasks[0]();
  assert.equal(f.calls.length, 1);
  const options = f.calls[0][3];
  assert.equal(options.origin, 'operator_assisted');
  assert.equal(options.asiCycleId, undefined);
  assert.equal(options.capabilityContract.requiresContainer, true);
  assert.equal(f.store.getJob(results[0].jobId).status, 'blocked');
  assert.equal(f.store.getJob(results[0].jobId).verification.passed, false);
  assert.equal((await startArchivedResearchAdoption(f)).duplicate, true);
});

test('changed source, evaluator, or archived patch scope cannot enter the pipeline', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, f.receipt.source), 'owner change');
  await assert.rejects(startArchivedResearchAdoption(f), /source changed/);
  await fs.writeFile(path.join(f.root, f.receipt.source), 'export const original = true;\n');
  await fs.writeFile(f.receiptPath, JSON.stringify({ ...f.receipt, patch: { files: [{ path: 'core/SelfModificationPipeline.js' }] } }));
  await assert.rejects(startArchivedResearchAdoption(f), /scope or immutable evaluator/);
  await fs.writeFile(f.receiptPath, JSON.stringify(f.receipt));
  await fs.writeFile(path.join(f.root, CAPABILITY_TRIALS.research.tests[0]), '// weakened');
  await assert.rejects(startArchivedResearchAdoption(f), /immutable evaluator/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.tasks.length, 0);
});

test('archived adoption endpoint rejects anonymous callers and all override payloads', async t => {
  const previous = process.env.SOMA_OPERATOR_TOKEN;
  process.env.SOMA_OPERATOR_TOKEN = 'test-archived-adoption-operator-credential';
  t.after(() => { if (previous === undefined) delete process.env.SOMA_OPERATOR_TOKEN; else process.env.SOMA_OPERATOR_TOKEN = previous; });
  const app = express(); app.use(express.json()); app.use('/archived', archivedResearchRoutes({}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/archived`;
  assert.equal((await fetch(base + '/status')).status, 401);
  const result = await fetch(base + '/adopt', { method: 'POST', headers: { 'content-type': 'application/json',
    'x-operator-token': process.env.SOMA_OPERATOR_TOKEN }, body: JSON.stringify({ force: true }) });
  assert.equal(result.status, 400);
});
