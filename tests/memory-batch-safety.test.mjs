import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SemanticMemoryIndex } from '../core/memory/SemanticMemoryIndex.js';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-memory-batches-'));
  const sourceDbPath = path.join(root, 'source.sqlite');
  const source = new Database(sourceDbPath);
  source.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, metadata TEXT, importance REAL, created_at INTEGER, accessed_at INTEGER)');
  const index = new SemanticMemoryIndex({ dbPath: path.join(root, 'index.sqlite'), embed: () => [1, 0] }).initialize();
  t.after(() => { source.close(); index.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const add = (id, importance = 8) => {
    const row = { id, content: `${id}: keep source evidence and review decisions distinct.`, metadata: { type: 'goal_lesson' }, importance };
    source.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)').run(id, row.content, JSON.stringify(row.metadata), importance, 1, 1);
    return row;
  };
  const snapshot = () => ['semantic_documents', 'semantic_chunks', 'semantic_fts'].map(table => index.db.prepare(`SELECT * FROM ${table}`).all());
  return { source, index, sourceDbPath, add, snapshot };
}

test('classification-only preserves all index rows and encoder metadata after rejection', async t => {
  const { index, add, snapshot } = await fixture(t);
  const row = add('rejected');
  await index.indexRecord(row);
  index.setMeta('encoder_id', index.encoderId); index.setMeta('dimensions', '2');
  const before = snapshot();
  index.ledger.appendDecision({ memoryId: row.id, contentHash: index.ledger.resolve(row.id).decision.content_hash, state: 'rejected_noise', actor: 'fixture' });
  const result = await index.indexRecord(row, { classifyOnly: true });
  assert.equal(result.maintenanceRequired, true);
  assert.equal(result.removed, false);
  assert.equal(result.decisionCreated, false);
  assert.deepEqual(snapshot(), before);
  assert.equal(index.getMeta('encoder_id').value, index.encoderId);
});

test('gold-stale and conflicting rows neither mutate the index nor pretend decisions were created', async t => {
  const { index, add, snapshot } = await fixture(t);
  const stale = add('stale');
  const conflict = add('conflict');
  await index.indexRecord(stale, { goldLocked: true });
  await index.indexRecord(conflict, { goldLocked: true });
  index.ledger.appendDecision({ memoryId: conflict.id, contentHash: index.ledger.resolve(conflict.id).decision.content_hash,
    state: 'rejected_noise', actor: 'reviewer', goldLocked: true });
  const before = snapshot();
  const decisions = index.db.prepare('SELECT COUNT(*) n FROM memory_admission_decisions').get().n;
  for (const [row, expected] of [[{ ...stale, content: 'Changed gold source' }, 'stale'], [conflict, 'conflict']]) {
    const result = await index.indexRecord(row, { classifyOnly: true });
    assert.equal(result.status, expected);
    assert.equal(result.reviewRequired, true);
    assert.equal(result.decisionCreated, false);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(index.db.prepare('SELECT COUNT(*) n FROM memory_admission_decisions').get().n, decisions);
});

test('pending batches bypass and report review blockers rather than starving new classification', async t => {
  const { index, source, sourceDbPath, add } = await fixture(t);
  const stale = add('priority-gold', 10);
  await index.indexRecord(stale, { goldLocked: true });
  source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Changed source needs review', stale.id);
  add('new-low-priority', 1);
  const before = index.db.prepare('SELECT * FROM semantic_documents').all();
  const stats = await index.syncFromSource({ sourceDbPath, classifyOnly: true, pendingOnly: true, limit: 1 });
  assert.equal(stats.scanned, 1); assert.equal(stats.classified, 1);
  assert.equal(stats.selection.reviewBlocked, 1);
  assert.equal(stats.selection.blockedReasons.stale_gold, 1);
  assert.equal(index.ledger.resolve('new-low-priority').status, 'effective');
  assert.deepEqual(index.db.prepare('SELECT * FROM semantic_documents').all(), before);
});

test('invalid limits fail closed and empty/rejected batches never load an encoder', async t => {
  const { index, sourceDbPath, add } = await fixture(t);
  let loads = 0;
  index.initializeEncoder = async () => { loads++; throw new Error('must not load'); };
  for (const limit of [NaN, Infinity, 'garbage', 0, -1, 1.5, '', null, true, [1], {}]) {
    await assert.rejects(index.syncFromSource({ sourceDbPath, limit }), /positive integer/);
  }
  const row = add('noise');
  row.metadata = { type: 'file_content' }; row.content = '';
  const rejected = await index.indexRecord(row);
  assert.equal(rejected.indexed, false);
  assert.equal(loads, 0);
  await index.syncFromSource({ sourceDbPath, classifyOnly: true, pendingOnly: true, limit: 1 });
  assert.equal(loads, 0);
  assert.equal(index.getMeta('encoder_id'), null);
});

test('metadata-only source changes remain maintenance work and catch up without re-embedding', async t => {
  const { index, source, sourceDbPath, add } = await fixture(t);
  const row = add('metadata-change');
  await index.syncFromSource({ sourceDbPath, limit: 'all' });
  const changed = { ...row.metadata, expiresAt: 1 };
  source.prepare('UPDATE memories SET metadata = ? WHERE id = ?').run(JSON.stringify(changed), row.id);
  const classification = await index.indexRecord({ ...row, metadata: changed }, { classifyOnly: true });
  assert.equal(classification.maintenanceRequired, true);
  let encoderLoads = 0;
  index.initializeEncoder = async () => { encoderLoads++; throw new Error('no embedding needed'); };
  const batch = await index.syncFromSource({ sourceDbPath, limit: 1, pendingOnly: true });
  assert.equal(batch.scanned, 1);
  assert.equal(batch.unchanged, 1);
  assert.deepEqual(JSON.parse(index.db.prepare('SELECT metadata_json FROM semantic_documents WHERE memory_id = ?').get(row.id).metadata_json), changed);
  assert.equal(encoderLoads, 0);
});
