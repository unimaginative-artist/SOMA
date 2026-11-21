import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemorySubstrateV2 } from '../core/memory/MemorySubstrateV2.js';
import { MemoryPromotionVerifier, memoryFixtureDigest } from '../core/memory/MemoryPromotionVerifier.js';
import { MemoryRetrievalQualityGate } from '../core/memory/MemoryRetrievalQualityGate.js';

async function fixture(t, { baselineSearch = async () => [], clock = Date.now } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-memory-proof-'));
  const sourceDbPath = path.join(root, 'source.sqlite'), indexDbPath = path.join(root, 'index.sqlite');
  const source = new Database(sourceDbPath);
  source.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, metadata TEXT, importance REAL, created_at INTEGER, accessed_at INTEGER)');
  source.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)').run('lesson', 'A failed unchanged retry needs fresh evidence.', JSON.stringify({ type: 'goal_lesson' }), 8, 1, 1);
  const fixtures = [{ name: 'controlled review fixture', query: 'failed unchanged retry evidence', expectedIds: ['lesson'] }];
  const verifier = new MemoryPromotionVerifier({ sourceDbPath, indexDbPath, fixtures,
    review: { reviewedBy: 'test-reviewer', independent: true, fixtureDigest: memoryFixtureDigest(fixtures) },
    minimumFixtures: 1, baselineSearch, clock, maxAgeMs: 1000 });
  const options = { sourceDbPath, indexDbPath, embed: () => [1, 0], minimumPromotionFixtures: 1,
    promotionVerifier: verifier, forceAuthority: true };
  const substrate = new MemorySubstrateV2(options);
  await substrate.initialize(); await substrate.sync({ limit: 'all' });
  t.after(() => { source.close(); substrate.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { substrate, verifier, source, options };
}

test('promotion needs an unforgeable verifier result, beats baseline and cannot replay after success', async t => {
  const { substrate, verifier, options } = await fixture(t);
  assert.equal(substrate.isAuthoritative(), false, 'forceAuthority cannot bypass proof');
  assert.throws(() => substrate.promote({ evaluation: { passed: true } }), /verification receipt/);
  const verification = await verifier.verifyCandidate(substrate);
  assert.throws(() => substrate.promote({ verification: { ...verification } }), /forged/);
  substrate.promote({ verification });
  assert.equal(substrate.isAuthoritative(), true);
  assert.throws(() => substrate.promote({ verification }), /consumed/);
  const reopened = new MemorySubstrateV2(options);
  await reopened.initialize();
  assert.equal(reopened.isAuthoritative(), false, 'disk release alone cannot restore fresh authority');
  reopened.close();
});

test('a baseline tie or failed candidate cannot become a promotion', async t => {
  const { substrate, verifier } = await fixture(t, { baselineSearch: async () => [{ id: 'lesson' }] });
  const verification = await verifier.verifyCandidate(substrate);
  assert.equal(verification.comparisonPassed, false);
  assert.throws(() => substrate.promote({ verification }), /did not beat baseline/);
});

test('expired results and source/index mutations invalidate verification', async t => {
  let now = 100;
  const { substrate, verifier, source } = await fixture(t, { clock: () => now });
  const expired = await verifier.verifyCandidate(substrate);
  now = 2000;
  assert.throws(() => substrate.promote({ verification: expired }), /expired/);
  const fresh = await verifier.verifyCandidate(substrate);
  source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('changed source', 'lesson');
  assert.throws(() => substrate.promote({ verification: fresh }), /snapshot mismatch/);
});

test('review metadata must match the test suite and cannot be a bare passed flag', () => {
  assert.throws(() => new MemoryPromotionVerifier({ fixtures: [{}], minimumFixtures: 1, review: { passed: true } }), /review/);
});

test('a failed candidate run cannot produce an authorized release', async t => {
  const { substrate, verifier } = await fixture(t);
  substrate.search = async () => [];
  const verification = await verifier.verifyCandidate(substrate);
  assert.equal(verification.candidatePassed, false);
  assert.throws(() => substrate.promote({ verification }), /did not pass/);
  assert.equal(substrate.isAuthoritative(), false);
});

test('index mutation and receipts belonging to a different candidate are rejected', async t => {
  const first = await fixture(t), second = await fixture(t);
  const verification = await first.verifier.verifyCandidate(first.substrate);
  assert.throws(() => first.verifier.validate(verification, second.substrate), /candidate mismatch/);
  first.substrate.index.db.prepare('UPDATE semantic_documents SET importance = importance + 1').run();
  assert.throws(() => first.substrate.promote({ verification }), /snapshot mismatch/);
});

test('a changing source during evaluation cannot receive a trusted result', async t => {
  let source;
  const setup = await fixture(t, { baselineSearch: async () => {
    source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Changed during evaluation', 'lesson');
    return [];
  } });
  source = setup.source;
  await assert.rejects(setup.verifier.verifyCandidate(setup.substrate), /changed during verification/);
});

test('better aggregate scores cannot hide a regression on a previously passing case', () => {
  const gate = new MemoryRetrievalQualityGate();
  const baseline = { passed: true, metrics: { recallAtK: 0.5, mrr: 0.5 },
    cases: [{ name: 'known', query: 'known query', passed: true }, { name: 'other', query: 'other query', passed: false }] };
  const candidate = { passed: true, metrics: { recallAtK: 0.9, mrr: 0.9 },
    cases: [{ name: 'known', query: 'known query', passed: false }, { name: 'other', query: 'other query', passed: true }] };
  const result = gate.compare(candidate, baseline);
  assert.equal(result.passed, false);
  assert.equal(result.reason, 'candidate_regressed_known_case');
  assert.deepEqual(result.regressions, [1]);
});

test('a comparison against different questions is not a valid baseline', () => {
  const gate = new MemoryRetrievalQualityGate();
  const candidate = { passed: true, metrics: { recallAtK: 1, mrr: 1 }, cases: [{ name: 'one', query: 'one', passed: true }] };
  const baseline = { metrics: { recallAtK: 0, mrr: 0 }, cases: [{ name: 'other', query: 'other', passed: false }] };
  assert.equal(gate.compare(candidate, baseline).reason, 'fixture_suite_mismatch');
});

test('invalid or weakened promotion thresholds fail closed instead of disabling the gate', () => {
  for (const coverage of [NaN, Infinity, 0, 0.5, 1.1]) {
    assert.throws(() => new MemorySubstrateV2({ minimumPromotionCoverage: coverage }), /coverage/);
  }
  assert.throws(() => new MemorySubstrateV2({ minimumPromotionFixtures: NaN }), /fixture count/);
  const substrate = new MemorySubstrateV2();
  assert.throws(() => { substrate.minimumPromotionCoverage = 0; }, TypeError);
});
