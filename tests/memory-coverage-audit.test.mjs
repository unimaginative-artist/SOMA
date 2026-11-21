import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SemanticMemoryIndex } from '../core/memory/SemanticMemoryIndex.js';
import { auditMemoryCoverage } from '../core/memory/MemoryCoverageAudit.js';

test('read-only reconciliation distinguishes missing, stale, rejected and malformed indexed memories', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-coverage-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDbPath = path.join(root, 'source.sqlite');
  const indexDbPath = path.join(root, 'index.sqlite');
  const source = new Database(sourceDbPath);
  source.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT)');
  const index = new SemanticMemoryIndex({ dbPath: indexDbPath, embed: () => [1, 0] }).initialize();
  try {
    for (const id of ['matched', 'missing', 'stale', 'stale-normal', 'conflicted', 'rejected', 'broken-fts', 'broken-vector', 'bad-ref', 'wrong-encoder', 'corrupt-content', 'canonical_fixture', 'deleted']) {
      const content = `${id}: A failed retry needs fresh evidence and a materially different plan.`;
      if (!id.startsWith('canonical_') && id !== 'deleted') source.prepare('INSERT INTO memories VALUES (?, ?)').run(id, content);
      await index.indexRecord({ id, content, metadata: { type: 'goal_lesson' }, importance: 8 }, { classifyOnly: id === 'missing', goldLocked: ['stale', 'conflicted'].includes(id) });
    }
    source.prepare('INSERT INTO memories VALUES (?, ?)').run('unclassified', 'Sensitive source text must not enter reports.');
    source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Changed source needs a new gold review.', 'stale');
    source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Changed source needs reclassification.', 'stale-normal');
    index.ledger.appendDecision({ memoryId: 'conflicted', state: 'rejected_noise',
      contentHash: index.ledger.resolve('conflicted').decision.content_hash, actor: 'test', goldLocked: true });
    const rejected = index.ledger.resolve('rejected').decision;
    index.ledger.appendDecision({ memoryId: 'rejected', state: 'rejected_noise', contentHash: rejected.content_hash, actor: 'test' });
    index.db.prepare('DELETE FROM semantic_fts WHERE memory_id = ?').run('broken-fts');
    index.db.prepare('UPDATE semantic_chunks SET vector = ? WHERE memory_id = ?').run(Buffer.alloc(1), 'broken-vector');
    index.db.prepare('UPDATE semantic_documents SET admission_decision_id = ? WHERE memory_id = ?').run(index.ledger.resolve('matched').decision.decision_id, 'bad-ref');
    index.db.prepare('UPDATE semantic_documents SET encoder_id = ? WHERE memory_id = ?').run('wrong', 'wrong-encoder');
    index.db.prepare('UPDATE semantic_documents SET content = ? WHERE memory_id = ?').run('Forged content with unchanged claimed hash.', 'corrupt-content');
    index.setMeta('encoder_id', index.encoderId);
    index.setMeta('dimensions', '2');
  } finally { source.close(); index.close(); }
  const report = auditMemoryCoverage({ sourceDbPath, indexDbPath });
  assert.equal(report.currentAdmitted, 7);
  assert.equal(report.fullyMatched, 1);
  assert.equal(report.issues.missing_index_document, 1);
  assert.equal(report.issues.stale_gold_admission, 1);
  assert.equal(report.issues.stale_admission, 1);
  assert.equal(report.issues.admission_conflict, 1);
  assert.equal(report.issues.invalid_chunks, 1);
  assert.equal(report.issues.admission_reference_mismatch, 1);
  assert.equal(report.issues.indexed_rejected_memory, 1);
  assert.equal(report.issues.fts_count_mismatch, 1);
  assert.equal(report.issues.encoder_mismatch, 1);
  assert.equal(report.issues.stale_index_content, 1);
  assert.equal(report.issues.index_orphan, 1);
  assert.equal(report.issues.admission_orphan, 1);
  assert.equal(report.issues.missing_admission, 1);
  assert.equal(report.canonicalDocuments, 1);
  assert.equal(report.currentCoverage, 1 / 7);
  assert.deepEqual(report.connectionWrites, [0, 0]);
  assert.equal(report.concurrentChangeDetected, false);
  assert.equal(JSON.stringify(report).includes('Sensitive source text'), false);
});

test('reconciliation never creates a missing source or index database', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-coverage-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const missing = path.join(root, 'missing.sqlite');
  assert.throws(() => auditMemoryCoverage({ sourceDbPath: missing, indexDbPath: missing }));
  assert.equal(fs.existsSync(missing), false);
});
