import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemorySubstrateV2 } from '../core/memory/MemorySubstrateV2.js';

async function fixture(t, records) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-memory-judgment-'));
  const sourceDbPath = path.join(root, 'source.sqlite');
  const source = new Database(sourceDbPath);
  source.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, metadata TEXT, importance REAL, created_at INTEGER, accessed_at INTEGER)');
  for (const row of records) source.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)')
    .run(row.id, row.content, JSON.stringify(row.metadata || { type: 'goal_lesson' }), 8, 1, 1);
  const substrate = new MemorySubstrateV2({ sourceDbPath, indexDbPath: path.join(root, 'index.sqlite'), embed: () => [1, 0] });
  await substrate.initialize(); await substrate.sync({ limit: 'all' });
  t.after(() => { source.close(); substrate.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { source, substrate, index: substrate.index };
}

test('retained rejected and gold-conflicted rows cannot enter lexical or dense recall', async t => {
  const { index } = await fixture(t, [{ id: 'rejected', content: 'Rejected fixture retry evidence.' }, { id: 'conflict', content: 'Conflicted fixture retry evidence.' }]);
  for (const id of ['rejected', 'conflict']) {
    if (id === 'conflict') index.ledger.appendDecision({ memoryId: id, state: 'episodic_admitted', actor: 'reviewer',
      goldLocked: true, contentHash: index.ledger.resolve(id).decision.content_hash });
    index.ledger.appendDecision({ memoryId: id, state: 'rejected_noise', actor: 'reviewer',
      goldLocked: id === 'conflict', contentHash: index.ledger.resolve(id).decision.content_hash });
  }
  assert.equal(index.counts().documents, 2);
  assert.deepEqual(await index.search('retry evidence', { dense: false }), []);
  assert.deepEqual(await index.search('retry evidence'), []);
});

test('changed live source and expired records are excluded without erasing history', async t => {
  const { index, source } = await fixture(t, [
    { id: 'changed', content: 'Old fixture evidence.' },
    { id: 'expired', content: 'Expired fixture evidence.', metadata: { type: 'goal_lesson', expiresAt: 1 } }
  ]);
  source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Current source no longer matches.', 'changed');
  assert.deepEqual(await index.search('fixture evidence', { dense: false }), []);
  assert.equal(index.counts().documents, 2);
});

test('hypotheses and canonical claims never acquire verified status from confidence or timestamps', async t => {
  const { substrate, index } = await fixture(t, [{ id: 'idea', content: 'A fixture hypothesis about retry evidence.',
    metadata: { type: 'hypothesis', confidence: 1, lastVerifiedAt: Date.now() } }]);
  await substrate.upsertCanonicalFact({ key: 'fixture.fact', subject: 'fixture', predicate: 'has', object: 'evidence',
    statement: 'Fixture evidence is a canonical claim.', confidence: 1, sourceMemoryIds: ['idea'] });
  const results = await index.search('fixture evidence', { dense: false });
  assert.equal(results.length, 2);
  for (const row of results) {
    assert.equal(row.memoryJudgment.verificationStatus, 'unverified');
    assert.equal(row.memoryJudgment.constraintEligible, false);
    assert.match(row.content, /MEMORY CONTEXT:.*unverified/);
  }
});

test('a supersession claim flags old context even if the replacement does not match the query', async t => {
  const { index } = await fixture(t, [
    { id: 'old', content: 'The deployment color was green.', metadata: { type: 'preference' } },
    { id: 'new', content: 'Use the updated violet setting.', metadata: { type: 'hypothesis', supersedes: 'old' } }
  ]);
  const old = (await index.search('deployment color green', { dense: false }))[0];
  assert.equal(old.id, 'old');
  assert.equal(old.memoryJudgment.conflict, true);
  assert.match(old.content, /conflicting claims require review/);
});

test('conflicting structured facts are surfaced for review, not settled by confidence', async t => {
  const { index } = await fixture(t, [
    { id: 'one', content: 'Fixture setting is green.', metadata: { type: 'observation', subject: 'fixture', predicate: 'setting', object: 'green', confidence: 1 } },
    { id: 'two', content: 'Fixture setting is violet.', metadata: { type: 'hypothesis', subject: 'fixture', predicate: 'setting', object: 'violet', confidence: 0.1 } }
  ]);
  const rows = await index.search('fixture setting', { dense: false });
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.memoryJudgment.conflict && !row.memoryJudgment.constraintEligible));
});

test('shadow recall cannot supply constraints or bypass scoped-public routing', async t => {
  const { substrate } = await fixture(t, [{ id: 'lesson', content: 'A failed unchanged approach must not retry without a different artifact plan.' }]);
  const shadow = await substrate.recall('unchanged retry artifact', 5, { forceShadow: true, dense: false });
  assert.equal(shadow.authoritative, false);
  assert.deepEqual(shadow.constraints, []);
  await assert.rejects(substrate.recall('private', 5, { publicScope: { source: 'twitch_public' } }), /scoped memory gateway/);
});

test('old stores without lookup indexes report uncertainty and cannot supply procedure constraints', async t => {
  const { index } = await fixture(t, [{ id: 'lesson', content: 'A failed unchanged approach must not retry without a different artifact plan.' }]);
  index.db.exec('DROP INDEX idx_semantic_supersedes; DROP INDEX idx_semantic_provenance_supersedes');
  const rows = await index.search('unchanged retry artifact', { dense: false });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].memoryJudgment.supersessionChecked, false);
  assert.equal(rows[0].memoryJudgment.constraintEligible, false);
  assert.match(rows[0].content, /supersession check unavailable/);
});
