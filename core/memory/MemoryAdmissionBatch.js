import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SemanticMemoryIndex } from './SemanticMemoryIndex.js';

const TABLES = ['semantic_documents', 'semantic_chunks', 'semantic_fts', 'semantic_index_meta',
  'semantic_index_releases', 'canonical_memory_facts', 'memory_behavior_trace', 'memory_retrieval_events', 'memory_admission_decisions'];
const LEDGER = 'memory_admission_decisions';

function policyDigests() {
  return Object.fromEntries(['MemoryAdmissionBatch.js', 'MemoryAdmissionLedger.js', 'SemanticMemoryIndex.js'].map(file =>
    [file, crypto.createHash('sha256').update(fs.readFileSync(new URL(file, import.meta.url))).digest('hex')]));
}

function digestRows(rows) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) {
    for (const key of Object.keys(row).sort()) {
      hash.update(JSON.stringify(key));
      const value = row[key];
      if (Buffer.isBuffer(value)) { hash.update(`buffer:${value.length}:`); hash.update(value); }
      else hash.update(JSON.stringify(value));
      hash.update('\n');
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}

function state(db) {
  return {
    schema: digestRows(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name').iterate()),
    tables: Object.fromEntries(TABLES.map(table => [table, {
      count: db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,
      digest: digestRows(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate())
    }])),
    maxDecisionId: db.prepare(`SELECT COALESCE(MAX(decision_id), 0) n FROM ${LEDGER}`).get().n
  };
}

function sourceSignature(row) {
  return digestRows([{ id: row.id, content: row.content, metadata: row.metadata, importance: row.importance,
    category: row.category ?? null, sector: row.sector ?? null, tier: row.tier ?? null, created_at: row.created_at }]);
}

function decisionSignature(rows) {
  return digestRows(rows.map(({ decision_id, created_at, ...row }) => row).sort((a, b) => a.memory_id.localeCompare(b.memory_id)));
}

function unchanged(before, after, db) {
  if (before.schema !== after.schema) throw new Error('Admission batch changed database schema');
  for (const table of TABLES.filter(table => table !== LEDGER)) {
    if (JSON.stringify(before.tables[table]) !== JSON.stringify(after.tables[table])) throw new Error(`Admission batch changed ${table}`);
  }
  const preserved = digestRows(db.prepare(`SELECT * FROM ${LEDGER} WHERE decision_id <= ? ORDER BY rowid`).iterate(before.maxDecisionId));
  if (preserved !== before.tables[LEDGER].digest) throw new Error('Admission batch rewrote historical decisions');
}

function open(dbPath, sourceDbPath, readOnly = false) {
  return new SemanticMemoryIndex({ dbPath, sourceDbPath, readOnly, admissionOnly: true }).initialize();
}

function select(index, sourceDbPath, limit) {
  const source = new Database(sourceDbPath, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    const selection = { examined: 0, reviewBlocked: 0, blockedReasons: {} };
    const rows = index._sourceRows(source, limit, { pendingOnly: true, classifyOnly: true, selection });
    return { rows: rows.map(row => ({ memoryId: row.id, signature: sourceSignature(row), contentLength: String(row.content || '').length,
      type: (() => { try { return JSON.parse(row.metadata || '{}')?.type || 'untyped'; } catch { return 'invalid_json'; } })() })), selection };
  } finally { source.close(); }
}

async function fileDigest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function integrity(db) {
  const result = db.pragma('integrity_check');
  if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('SQLite integrity check failed');
}

function assertLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) throw new Error('Admission batch limit must be an integer from 1 to 25');
}

async function execute(index, sourceDbPath, limit, before, plannedRows, expectedDecisionSignature = null) {
  index.db.exec('BEGIN IMMEDIATE');
  try {
    if (JSON.stringify(state(index.db)) !== JSON.stringify(before)) throw new Error('Semantic database changed since backup/rehearsal');
    const selected = select(index, sourceDbPath, limit);
    if (JSON.stringify(selected.rows) !== JSON.stringify(plannedRows)) throw new Error('Selected source records changed since planning');
    const stats = await index.syncFromSource({ sourceDbPath, limit, classifyOnly: true, pendingOnly: true });
    if (stats.errors.length || stats.indexed || stats.scanned !== plannedRows.length) throw new Error('Admission batch did not match its bounded plan');
    const after = state(index.db);
    unchanged(before, after, index.db);
    const decisions = index.db.prepare(`SELECT * FROM ${LEDGER} WHERE decision_id > ? ORDER BY decision_id`).all(before.maxDecisionId);
    if (decisions.length !== stats.classified || decisions.length > limit || decisions.some(row => row.gold_locked
      || !plannedRows.some(planned => planned.memoryId === row.memory_id))) throw new Error('Unexpected admission decision writes');
    if (after.tables[LEDGER].count !== before.tables[LEDGER].count + decisions.length) throw new Error('Ledger append count mismatch');
    const decisionDigest = decisionSignature(decisions);
    if (expectedDecisionSignature && expectedDecisionSignature !== decisionDigest) throw new Error('Live decisions differ from the rehearsal');
    if (JSON.stringify(select(index, sourceDbPath, limit).rows) === JSON.stringify(plannedRows) && decisions.length) {
      throw new Error('The classification batch made no pending-selection progress');
    }
    // A fresh source connection checks the pinned payloads again before commit.
    const source = new Database(sourceDbPath, { readonly: true, fileMustExist: true, timeout: 100 });
    try {
      const columns = new Set(source.prepare('PRAGMA table_info(memories)').all().map(row => row.name));
      const optional = name => columns.has(name) ? name : `NULL AS ${name}`;
      const find = source.prepare(`SELECT id, content, metadata, importance, created_at,
        ${optional('category')}, ${optional('sector')}, ${optional('tier')} FROM memories WHERE id = ?`);
      if (plannedRows.some(row => { const current = find.get(row.memoryId); return !current || sourceSignature(current) !== row.signature; })) {
        throw new Error('Source payload changed during the admission batch');
      }
    } finally { source.close(); }
    index.db.exec('COMMIT');
    return { stats, after, decisionDigest, decisions, preservedOtherTables: true, rewroteHistoricalDecisions: false, encoderLoaded: index.pipeline != null };
  } catch (error) {
    if (index.db.inTransaction) index.db.exec('ROLLBACK');
    throw error;
  }
}

export async function prepareAdmissionBatch({ sourceDbPath, indexDbPath, outputDirectory, limit = 25 }) {
  assertLimit(limit);
  const policy = policyDigests();
  sourceDbPath = path.resolve(sourceDbPath); indexDbPath = path.resolve(indexDbPath);
  fs.mkdirSync(outputDirectory, { recursive: true });
  const directory = fs.mkdtempSync(path.join(path.resolve(outputDirectory), 'admission-'));
  const backupPath = path.join(directory, 'semantic-before.sqlite');
  const rehearsalPath = path.join(directory, 'semantic-rehearsal.sqlite');
  const live = new Database(indexDbPath, { readonly: true, fileMustExist: true, timeout: 100 });
  try { await live.backup(backupPath); } finally { live.close(); }
  const backup = new Database(backupPath, { readonly: true, fileMustExist: true, timeout: 100 });
  let before;
  try { integrity(backup); before = state(backup); await backup.backup(rehearsalPath); } finally { backup.close(); }
  const rehearsal = open(rehearsalPath, sourceDbPath);
  let planned, result;
  try {
    planned = select(rehearsal, sourceDbPath, limit);
    result = await execute(rehearsal, sourceDbPath, limit, before, planned.rows);
    integrity(rehearsal.db);
  } finally { rehearsal.close(); }
  if (JSON.stringify(policy) !== JSON.stringify(policyDigests())) throw new Error('Admission policy changed during rehearsal');
  const plan = { version: 2, policy, preparedAt: new Date().toISOString(), sourceDbPath, indexDbPath, limit,
    backupPath, backupSha256: await fileDigest(backupPath), rehearsalPath, before, planned,
    rehearsal: result, scientificVerification: false, liveApplied: false };
  const planPath = path.join(directory, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
  return { planPath, plan };
}

export async function applyAdmissionBatch(planPath) {
  planPath = path.resolve(planPath);
  if (fs.existsSync(path.join(path.dirname(planPath), 'review-rejected.json'))) throw new Error('This admission plan was rejected during review');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  assertLimit(plan.limit);
  if (plan.version !== 2 || plan.planned.rows.length > plan.limit || !plan.rehearsal.preservedOtherTables || plan.rehearsal.encoderLoaded) throw new Error('Invalid admission plan');
  if (JSON.stringify(plan.policy) !== JSON.stringify(policyDigests())) throw new Error('Admission policy changed since rehearsal');
  const resultPath = path.join(path.dirname(planPath), 'applied.json');
  if (fs.existsSync(resultPath)) throw new Error('This admission plan has already been applied');
  if (await fileDigest(plan.backupPath) !== plan.backupSha256) throw new Error('Backup checksum mismatch');
  const live = open(plan.indexDbPath, plan.sourceDbPath);
  let result;
  try { result = await execute(live, plan.sourceDbPath, plan.limit, plan.before, plan.planned.rows, plan.rehearsal.decisionDigest); }
  finally { live.close(); }
  const report = { appliedAt: new Date().toISOString(), planPath, backupPath: plan.backupPath,
    ...result, liveApplied: true, scientificVerification: false, deployment: false, promotion: false };
  fs.writeFileSync(resultPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  return { resultPath, report };
}
