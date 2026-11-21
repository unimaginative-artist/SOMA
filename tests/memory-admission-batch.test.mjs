import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemorySubstrateV2 } from '../core/memory/MemorySubstrateV2.js';
import { SemanticMemoryIndex } from '../core/memory/SemanticMemoryIndex.js';
import { MemoryAdmissionLedger, classifyMemoryAdmission } from '../core/memory/MemoryAdmissionLedger.js';
import { prepareAdmissionBatch, applyAdmissionBatch } from '../core/memory/MemoryAdmissionBatch.js';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-admission-run-'));
  const sourceDbPath = path.join(root, 'source.sqlite'), indexDbPath = path.join(root, 'index.sqlite');
  const source = new Database(sourceDbPath);
  source.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, metadata TEXT, importance REAL, created_at INTEGER, accessed_at INTEGER)');
  const put = (id, importance) => source.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `Secret fixture payload ${id}: preserve evidence.`, JSON.stringify({ type: 'preference' }), importance, 1, 1);
  put('indexed', 8);
  const substrate = new MemorySubstrateV2({ sourceDbPath, indexDbPath, embed: () => [1, 0] });
  await substrate.initialize(); await substrate.sync({ limit: 'all' });
  substrate.index.db.exec('DROP INDEX idx_semantic_supersedes; DROP INDEX idx_semantic_provenance_supersedes');
  substrate.close();
  put('new-one', 7); put('new-two', 6);
  t.after(() => { source.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const options = { sourceDbPath, indexDbPath, outputDirectory: path.join(root, 'backups'), limit: 2 };
  const inspect = () => {
    const db = new Database(indexDbPath, { readonly: true });
    try { return { decisions: db.prepare('SELECT COUNT(*) n FROM memory_admission_decisions').get().n,
      documents: db.prepare('SELECT COUNT(*) n FROM semantic_documents').get().n,
      schema: db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(),
      metadata: db.prepare('SELECT * FROM semantic_index_meta ORDER BY key').all() }; }
    finally { db.close(); }
  };
  return { source, options, inspect };
}

test('backup and rehearsal precede an exact bounded ledger-only append, without payload or schema changes', async t => {
  const { source, options, inspect } = await fixture(t);
  const before = inspect(), sourceRows = source.prepare('SELECT * FROM memories ORDER BY id').all();
  const { planPath, plan } = await prepareAdmissionBatch(options);
  assert.equal(fs.existsSync(plan.backupPath), true);
  assert.deepEqual(inspect(), before, 'preparation did not touch the live store');
  assert.equal(plan.rehearsal.decisions.length, 2);
  assert.equal(plan.rehearsal.encoderLoaded, false);
  assert.equal(JSON.stringify(plan).includes('Secret fixture payload'), false);
  const { report } = await applyAdmissionBatch(planPath);
  assert.equal(report.stats.classified, 2);
  assert.equal(report.preservedOtherTables, true);
  assert.equal(report.scientificVerification, false);
  const after = inspect();
  assert.equal(after.decisions, before.decisions + 2);
  assert.equal(after.documents, before.documents);
  assert.deepEqual(after.schema, before.schema);
  assert.deepEqual(after.metadata, before.metadata);
  assert.deepEqual(source.prepare('SELECT * FROM memories ORDER BY id').all(), sourceRows);
  await assert.rejects(applyAdmissionBatch(planPath), /already been applied/);
});

test('a changed selected source aborts the live transaction without an admission append', async t => {
  const { source, options, inspect } = await fixture(t);
  const { planPath } = await prepareAdmissionBatch(options);
  const before = inspect();
  source.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Changed after review', 'new-one');
  await assert.rejects(applyAdmissionBatch(planPath), /source records changed/);
  assert.deepEqual(inspect(), before);
});

test('concurrent ledger work is preserved and causes the old plan to be refused', async t => {
  const { options, inspect } = await fixture(t);
  const { planPath } = await prepareAdmissionBatch(options);
  const db = new Database(options.indexDbPath);
  new MemoryAdmissionLedger({ db }).ensureDecision({ id: 'external-work', content: 'Other authorized work.', metadata: {} });
  db.close();
  const before = inspect();
  await assert.rejects(applyAdmissionBatch(planPath), /changed since backup/);
  assert.deepEqual(inspect(), before);
});

test('a damaged backup is rejected before opening the live store for mutation', async t => {
  const { options, inspect } = await fixture(t);
  const { planPath, plan } = await prepareAdmissionBatch(options);
  const before = inspect();
  fs.appendFileSync(plan.backupPath, 'corruption-fixture');
  await assert.rejects(applyAdmissionBatch(planPath), /Backup checksum/);
  assert.deepEqual(inspect(), before);
});

test('admission-only handles cannot embed, edit metadata, create releases or perform normal indexing', async t => {
  const { options, inspect } = await fixture(t);
  const before = inspect();
  const index = new SemanticMemoryIndex({ dbPath: options.indexDbPath, admissionOnly: true }).initialize();
  try {
    await assert.rejects(index.initializeEncoder(), /Admission-only/);
    await assert.rejects(index.indexRecord({ id: 'bad', content: 'not permitted' }), /requires classifyOnly/);
    assert.throws(() => index.setMeta('active_release_id', '1'), /Admission-only/);
    assert.throws(() => index.recordRelease({ status: 'promoted' }), /Admission-only/);
    assert.throws(() => index._deleteDocument('indexed'), /Admission-only/);
  } finally { index.close(); }
  assert.deepEqual(inspect(), before);
  await assert.rejects(prepareAdmissionBatch({ ...options, limit: 26 }), /1 to 25/);
});

test('observed high-importance operational records stay diagnostic without suppressing real relationship facts or lessons', () => {
  const cases = [
    { content: '[Relationship] Owner said: "You are editing your own source. FILE: core/fixture.js INSTRUCTION: fix the handler."',
      metadata: { type: 'relationship', source: 'explicit_statement' }, importance: 9 },
    { content: 'Autonomous Capability Expansion: Successfully integrated FixtureArbiter into active CNS.',
      metadata: { type: 'capability_expansion' }, importance: 9 },
    { content: 'SOMA reflective research\nFindings: Paper A; Paper B\nLesson: Fresh philosophical or reflective material can shape SOMA personality, values, and introspective voice.',
      metadata: { type: 'reflective_research', source: 'ml-intern' }, importance: 8 }
  ];
  for (const record of cases) assert.equal(classifyMemoryAdmission(record).state, 'diagnostic_only');
  assert.equal(classifyMemoryAdmission({ content: 'Owner said he values honest, direct conversation.', metadata: { type: 'relationship', source: 'explicit_statement' }, importance: 9 }).state, 'episodic_admitted');
  assert.equal(classifyMemoryAdmission({ content: 'A failed retry needs a different artifact-producing plan.', metadata: { type: 'goal_lesson' }, importance: 8 }).state, 'episodic_admitted');
  assert.equal(classifyMemoryAdmission({ content: 'A reflective research note with a specific open question and source comparison.', metadata: { type: 'reflective_research', source: 'ml-intern' }, importance: 8 }).state, 'episodic_admitted');
});

test('rejected or policy-modified plans cannot be applied', async t => {
  const { options, inspect } = await fixture(t);
  const { planPath, plan } = await prepareAdmissionBatch(options);
  const before = inspect();
  plan.policy['MemoryAdmissionLedger.js'] = 'changed-fixture';
  fs.writeFileSync(planPath, JSON.stringify(plan));
  await assert.rejects(applyAdmissionBatch(planPath), /policy changed/);
  fs.writeFileSync(path.join(path.dirname(planPath), 'review-rejected.json'), '{}');
  await assert.rejects(applyAdmissionBatch(planPath), /rejected during review/);
  assert.deepEqual(inspect(), before);
});
