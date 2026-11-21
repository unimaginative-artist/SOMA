import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';
import { SemanticMemoryIndex } from '../core/memory/SemanticMemoryIndex.js';
import { MnemonicShadowRetrieval, attachMnemonicShadow } from '../core/memory/MnemonicShadowRetrieval.js';

async function memoryFixture(t) {
  const memory = new MnemonicArbiter({ dbPath: ':memory:', redisUrl: null, skipEmbedder: true });
  memory.log = () => {};
  await memory._initSQLite();
  const cache = new Map();
  memory.redis = { isOpen: true, get: async key => cache.get(key), setEx: async (key, _ttl, value) => cache.set(key, value) };
  t.after(() => memory.destroy());
  return memory;
}

function fakeIndex(search = async () => []) {
  return {
    initialize() {}, close() {}, search,
    counts: () => ({ documents: 1 }), latestRelease: () => null,
    getMeta: () => null, releaseById: () => null
  };
}

async function settle(shadow) {
  for (let i = 0; shadow.pending && i < 200; i++) await delay(5);
  assert.equal(shadow.pending, null);
}

async function semanticFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-mnemonic-shadow-'));
  const disposers = [];
  t.after(() => {
    for (const dispose of disposers) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const indexDbPath = path.join(root, 'semantic.sqlite');
  const writer = new SemanticMemoryIndex({ dbPath: indexDbPath, embed: () => [1, 0] }).initialize();
  await writer.indexRecord({
    id: 'shadow-fixture', content: 'A failed retry needs a different plan and fresh evidence.',
    metadata: { type: 'goal_lesson', importance: 8 }, importance: 8
  });
  writer.recordRelease({ status: 'promoted', reason: 'Fixture only, not a production release', metrics: { privateQuery: 'private-fixture-query' } });
  writer.setMeta('active_release_id', '1');
  writer.close();
  return { indexDbPath, root, dispose: fn => disposers.push(fn) };
}

test('semantic shadow uses the existing index without writes or model loading', async t => {
  const { indexDbPath, dispose } = await semanticFixture(t);
  const index = new SemanticMemoryIndex({ dbPath: indexDbPath, readOnly: true }).initialize();
  dispose(() => index.close());
  const before = index.counts();
  const rows = await index.search('failed retry fresh evidence', { dense: false });
  assert.equal(rows[0].id, 'shadow-fixture');
  assert.deepEqual(index.counts(), before);
  assert.equal(index.pipeline, null);
  assert.equal(index.ledger, null);
  assert.equal(index.db.readonly, true);
  await assert.rejects(index.initializeEncoder(), /cannot load an encoder/);
  await assert.rejects(index.search('retry'), /requires dense: false/);
  assert.throws(() => index.setMeta('active_release_id', '99'), /readonly/i);
});

test('startup attachment stays non-authoritative even with a promoted release', async t => {
  const { indexDbPath, dispose } = await semanticFixture(t);
  const memory = await memoryFixture(t);
  dispose(() => memory.destroy());
  const system = {};
  const shadow = attachMnemonicShadow(system, memory, { indexDbPath });
  shadow.index.search = () => { throw new Error('lookup must stay off the main thread'); };
  assert.equal(system.memorySubstrateV2, shadow);
  assert.equal(memory.memoryShadow, shadow);
  assert.equal(memory.externalRetriever, undefined);
  assert.equal(shadow.behaviorGate, undefined);
  assert.equal(shadow.status().mode, 'shadow');
  assert.equal(shadow.status().workerIsolated, true);
  assert.equal(shadow.status().activeRelease.status, 'promoted');
  assert.equal(JSON.stringify(shadow.status()).includes('private-fixture-query'), false);
  assert.equal(shadow.isAuthoritative(), false);
  await assert.rejects(shadow.search('retry'), /cannot supply candidates/);
  await memory.recall('failed retry');
  await settle(shadow);
  assert.equal(shadow.status().comparison.last.candidateCount, 1);
  assert.deepEqual(shadow.status().workerEvidence, { readOnly: true, connectionWrites: 0, encoderLoaded: false });
});

test('worker exit is a diagnostic failure and never disrupts foreground recall', async t => {
  const { indexDbPath, dispose } = await semanticFixture(t);
  const memory = await memoryFixture(t);
  dispose(() => memory.destroy());
  await memory.remember('Legacy fixture evidence.');
  const shadow = attachMnemonicShadow({}, memory, { indexDbPath });
  shadow.minimumIntervalMs = 0;
  await memory.recall('retry');
  await settle(shadow);
  await shadow.worker.terminate();
  const result = await memory.recall('Legacy fixture');
  assert.equal(result.results[0].content, 'Legacy fixture evidence.');
  await settle(shadow);
  assert.equal(shadow.status().comparison.last.status, 'retrieval_failed');
});

test('missing or disabled shadow leaves legacy memory intact and creates no store', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-mnemonic-shadow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memory = await memoryFixture(t);
  const system = {};
  const indexDbPath = path.join(root, 'missing.sqlite');
  let warnings = 0;
  assert.equal(attachMnemonicShadow(system, memory, { indexDbPath, enabled: false }), null);
  assert.equal(attachMnemonicShadow(system, memory, { indexDbPath, logger: { warn() { warnings++; } } }), null);
  assert.equal(warnings, 1);
  assert.equal(fs.existsSync(indexDbPath), false);
  assert.equal(system.memorySubstrateV2, undefined);
  await memory.remember('Legacy memory still works.');
  assert.equal((await memory.recall('Legacy memory')).results.length, 1);
});

test('shadow results never replace legacy recall or leak into diagnostic status', async t => {
  const memory = await memoryFixture(t);
  const saved = await memory.remember('Fixture legacy evidence.', { source: 'unit-test' });
  let calls = 0;
  const shadow = new MnemonicShadowRetrieval({ index: fakeIndex(async (_query, options) => {
    calls++;
    assert.equal(options.dense, false);
    return [{ id: 'private-candidate', content: 'sensitive shadow content', constraints: ['do something'] }];
  }), minimumIntervalMs: 0 }).initialize();
  memory.setMemoryShadow(shadow);
  const result = await memory.recall('Fixture legacy evidence.');
  assert.equal(calls, 0, 'foreground recall did not wait for shadow');
  assert.equal(result.results[0].id, saved.id);
  assert.equal(result.constraints, undefined);
  await settle(shadow);
  assert.equal(calls, 1);
  const status = JSON.stringify(shadow.status());
  assert.equal(/sensitive|private-candidate|Fixture legacy/.test(status), false);
  assert.equal(shadow.status().comparison.last.overlapCount, 0);
});

test('public scoped recall bypasses global cache, causal expansion, and shadow', async t => {
  const memory = await memoryFixture(t);
  await memory.remember('Private owner note.', { source: 'discord' });
  await memory.remember('Public viewer note.', { source: 'twitch_public', channel: 'owner', viewerId: '123' });
  const forbidden = () => { throw new Error('global retrieval must not run'); };
  memory.setMemoryShadow({ observe: forbidden, close() {} });
  memory._hotGet = forbidden;
  memory.causalityArbiter = { queryCausalChains: forbidden };
  const result = await memory.recall('note', 5, { publicScope: { source: 'twitch_public', channel: 'owner', viewerId: '123' } });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].content, 'Public viewer note.');
  await assert.rejects(memory.recall('note', 5, { publicScope: { source: 'discord' } }), /Invalid public/);
});

test('retrieval failure is distinct from a successful empty comparison', async t => {
  const memory = await memoryFixture(t);
  await memory.remember('Fixture evidence.');
  const index = fakeIndex(async () => { throw new Error('private query and details'); });
  const shadow = new MnemonicShadowRetrieval({ index, minimumIntervalMs: 0 }).initialize();
  memory.setMemoryShadow(shadow);
  assert.equal((await memory.recall('Fixture')).results.length, 1);
  await settle(shadow);
  assert.equal(shadow.status().comparison.last.status, 'retrieval_failed');
  assert.equal(shadow.metrics.failed, 1);
  index.search = async () => [];
  await memory.recall('Fixture');
  await settle(shadow);
  assert.equal(shadow.status().comparison.last.status, 'compared');
  assert.equal(shadow.status().comparison.last.candidateCount, 0);
});

test('a timeout retains its slot until settlement and does not pile up work', async t => {
  let release;
  let calls = 0;
  const shadow = new MnemonicShadowRetrieval({ index: fakeIndex(() => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  }), timeoutMs: 10, minimumIntervalMs: 0 }).initialize();
  t.after(() => shadow.close());
  shadow.observe('fixture', 5, []);
  await nextTurn();
  await delay(30);
  assert.equal(shadow.status().comparison.last.status, 'timeout');
  assert.equal(shadow.status().comparison.inFlight, true);
  for (let i = 0; i < 10; i++) shadow.observe('fixture', 5, []);
  assert.equal(calls, 1);
  assert.equal(shadow.metrics.skippedBusy, 10);
  release([]);
  await settle(shadow);
  assert.equal(shadow.metrics.completed, 0);
  assert.equal(shadow.metrics.timedOut, 1);
});

test('closing cancels queued comparison and throttling caps comparison frequency', async () => {
  let calls = 0;
  const index = fakeIndex(async () => { calls++; return []; });
  const cancelled = new MnemonicShadowRetrieval({ index }).initialize();
  cancelled.observe('fixture', 5, []);
  cancelled.close();
  await nextTurn();
  assert.equal(calls, 0);
  assert.equal(cancelled.pending, null);
  const shadow = new MnemonicShadowRetrieval({ index, minimumIntervalMs: 10000 }).initialize();
  shadow.observe('fixture', 5, []);
  await settle(shadow);
  shadow.observe('fixture', 5, []);
  assert.equal(shadow.metrics.skippedThrottle, 1);
  shadow.close();
});

test('closing an active comparison ignores late results and releases its connection', async () => {
  let release;
  let closed = 0;
  const index = fakeIndex(() => new Promise(resolve => { release = resolve; }));
  index.close = () => { closed++; };
  const shadow = new MnemonicShadowRetrieval({ index }).initialize();
  shadow.observe('fixture', 5, []);
  await nextTurn();
  shadow.close();
  assert.equal(closed, 0);
  release([{ id: 'late' }]);
  await settle(shadow);
  assert.equal(closed, 1);
  assert.equal(shadow.lastComparison, null);
  assert.equal(shadow.status().initialized, false);
});

test('saving and reading do not manufacture verification timestamps', async t => {
  const memory = await memoryFixture(t);
  const saved = await memory.remember('Timestamp fixture memory.');
  assert.equal(saved.provenance.lastVerifiedAt, null);
  memory.db.prepare('UPDATE memories SET metadata = ?, created_at = ?, accessed_at = ? WHERE id = ?')
    .run(JSON.stringify({ confidence: 0 }), 100, 200, saved.id);
  const row = (await memory.recall('Timestamp')).results[0];
  assert.equal(row.provenance.createdAt, 100);
  assert.equal(row.provenance.lastVerifiedAt, null);
  assert.equal(row.confidence, 0);
  assert.ok(memory.db.prepare('SELECT accessed_at FROM memories WHERE id = ?').get(saved.id).accessed_at > 200);
  const explicit = await memory.remember('Explicit verification metadata fixture.', { lastVerifiedAt: 12345 });
  assert.equal(explicit.provenance.lastVerifiedAt, 12345);
  assert.equal((await memory.recall('Explicit verification')).results[0].provenance.lastVerifiedAt, 12345);
});

test('read-only evaluation uses the same cold ranking without changing access evidence', async t => {
  const memory = await memoryFixture(t);
  const saved = await memory.remember('Evaluation fixture evidence.');
  const before = memory.db.prepare('SELECT accessed_at, access_count FROM memories WHERE id = ?').get(saved.id);
  const writes = memory.db.prepare('SELECT total_changes() AS n').get().n;
  const ranked = memory._sqliteSearch('Evaluation fixture', 5, { recordAccess: false });
  assert.equal(ranked[0].id, saved.id);
  assert.deepEqual(memory.db.prepare('SELECT accessed_at, access_count FROM memories WHERE id = ?').get(saved.id), before);
  assert.equal(memory.db.prepare('SELECT total_changes() AS n').get().n, writes);
});

test('warm recall caches respect topK, writes, and process-local cache namespace', async t => {
  const memory = await memoryFixture(t);
  const cache = new Map();
  memory.redis = { isOpen: true, get: async key => cache.get(key), setEx: async (key, _ttl, value) => cache.set(key, value) };
  memory.embedder = async () => ({ data: [1, 0] });
  for (let i = 0; i < 4; i++) memory.vectorStore.set(`v${i}`, { id: `v${i}`, memoryId: `m${i}`, vector: [1, 0], content: `fixture ${i}` });
  assert.equal((await memory.recall('fixture', 1)).results.length, 1);
  assert.equal((await memory.recall('fixture', 3)).results.length, 3);
  assert.equal((await memory.recall('fixture', 3)).tier, 'hot');
  await memory.remember('New fixture memory.');
  assert.equal((await memory.recall('fixture', 3)).tier, 'warm');
  assert.notEqual(new MnemonicArbiter()._queryCacheNamespace, memory._queryCacheNamespace);
});
