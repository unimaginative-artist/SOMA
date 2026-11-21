const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');

function canonical(value) {
  if (Array.isArray(value)) return value.map(item => canonical(item) ?? null);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort()
      .filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function binding(goal = {}, result = {}) {
  const contract = {
    id: goal.id, title: goal.title, description: goal.description,
    category: goal.category, successCriteria: goal.successCriteria,
    verification: goal.verification,
    goalContract: goal.metadata?.goalContract,
    metadataVerification: goal.metadata?.verification,
    metadataCriteria: goal.metadata?.successCriteria,
    metadataEvidence: goal.metadata?.evidence
  };
  const inputHash = digest({ contract, result });
  const executionId = result.executionId || goal.metadata?.executionId || `execution_${inputHash}`;
  return { goalId: String(goal.id || ''), executionId: String(executionId), inputHash };
}

function executionProblem(result = {}) {
  const state = String(result.state || result.status || '').toLowerCase();
  const stop = String(result.stopReason || '').toLowerCase();
  if (result.needsContinuation || result.incomplete ||
      /incomplete|paused|budget|pending|running|blocked|cancel|interrupt/.test(state) ||
      /budget|iterations|timeout|interrupt|cancel/.test(stop)) return 'incomplete_execution';
  if (result.success === false || result.done === false || result.error ||
      /failed|rejected|error/.test(state)) return 'failed_execution';
  if (result.testPassed === false || result.testsFailed === true ||
      result.passed === false || result.exitCode != null && result.exitCode !== 0) return 'failed_test_run';
  const checks = [result.evidence?.completionEvidence?.checks, result.evidence?.checks, result.verification?.checks]
    .filter(Array.isArray).flat();
  if (checks.some(check => check?.passed === false && /test|syntax|build|command/.test(String(check.type)))) return 'failed_test_run';
  if (result.force) return 'manual_override';
  return null;
}

function fileSnapshot(repoRoot, target) {
  const root = fs.realpathSync(repoRoot);
  const file = fs.realpathSync(path.resolve(root, target));
  const relative = path.relative(root, file);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Evidence path escapes workspace');
  }
  if (!fs.statSync(file).isFile()) throw new Error('Evidence is not a regular file');
  return { file, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

function evidenceProblem(receipt) {
  if (receipt.authority !== 'goal-quality-gate-v2' ||
      digest({ checks: receipt.checks, snapshots: receipt.snapshots }) !== receipt.proofHash) {
    return 'invalid_verification_record';
  }
  try {
    for (const snapshot of receipt.snapshots) {
      const current = fileSnapshot(receipt.repoRoot, snapshot.file);
      if (current.file !== snapshot.file || current.sha256 !== snapshot.sha256) return 'changed_verification_evidence';
    }
  } catch { return 'missing_verification_evidence'; }
  return null;
}

class LearningEvidenceLedger {
  constructor(options = {}) {
    this.learningDir = options.learningDir || path.join(options.root || process.cwd(), 'data', 'learning');
    this.databasePath = path.join(this.learningDir, 'verified-learning.sqlite');
  }

  _withDb(write, action) {
    if (!write && !fs.existsSync(this.databasePath)) return action(null);
    if (write) fs.mkdirSync(this.learningDir, { recursive: true });
    const db = new Database(this.databasePath, { readonly: !write, timeout: 10000 });
    try {
      db.pragma('busy_timeout = 10000');
      if (write) {
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = FULL');
        db.exec(`
          CREATE TABLE IF NOT EXISTS verifications (
            id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, execution_id TEXT NOT NULL,
            input_hash TEXT NOT NULL, proof_hash TEXT NOT NULL, payload TEXT NOT NULL,
            UNIQUE(goal_id, execution_id, input_hash, proof_hash)
          );
          CREATE TABLE IF NOT EXISTS lessons (
            id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, execution_id TEXT NOT NULL,
            verification_id TEXT, success INTEGER NOT NULL CHECK(success IN (0, 1)),
            payload TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS one_success_per_execution
            ON lessons(goal_id, execution_id) WHERE success = 1;
          CREATE UNIQUE INDEX IF NOT EXISTS consume_verification_once
            ON lessons(verification_id) WHERE success = 1;
        `);
      }
      return action(db);
    } finally { db.close(); }
  }

  _validate(db, goal, result, reference = {}) {
    const problem = executionProblem(result);
    if (problem) return { accepted: false, reason: problem };
    const id = reference.receiptId || reference.id;
    if (!id || !reference.goalId || !reference.executionId) return { accepted: false, reason: 'missing_verification_binding' };
    if (reference.id && reference.receiptId && reference.id !== reference.receiptId) return { accepted: false, reason: 'mismatched_verification_reference' };
    const stored = db?.prepare('SELECT payload FROM verifications WHERE id = ?').get(id);
    if (!stored) return { accepted: false, reason: 'unknown_verification' };
    const receipt = JSON.parse(stored.payload);
    const identity = binding(goal, result);
    if (receipt.goalId !== identity.goalId || reference.goalId !== receipt.goalId) return { accepted: false, reason: 'mismatched_goal_verification' };
    if (receipt.executionId !== identity.executionId || reference.executionId !== receipt.executionId) return { accepted: false, reason: 'mismatched_execution_verification' };
    if (receipt.inputHash !== identity.inputHash) return { accepted: false, reason: 'changed_execution_or_contract' };
    if (reference.passed !== true || receipt.passed !== true || receipt.poseidon?.state !== 'TRUE') return { accepted: false, reason: 'verification_failed' };
    if (reference.checks && digest(reference.checks) !== digest(receipt.checks)) return { accepted: false, reason: 'mismatched_verification_checks' };
    const evidenceFailure = evidenceProblem(receipt);
    if (evidenceFailure) return { accepted: false, reason: evidenceFailure };
    return { accepted: true, receipt };
  }

  recordOutcome(goal, result, reference, buildLesson) {
    return this._withDb(true, db => db.transaction(() => {
      const trusted = this._validate(db, goal, result, reference);
      const lesson = buildLesson(trusted);
      if (lesson.success === true && (!trusted.accepted || lesson.verified !== true)) {
        throw new Error('Untrusted success rejected at the learning persistence boundary');
      }
      const identity = binding(goal, result);
      lesson.executionId = identity.executionId;
      lesson.integrityVersion = 2;
      lesson.truth = lesson.success ? 'TRUE' : executionProblem(result) ? 'FALSE' : 'UNCERTAIN';
      const id = lesson.success
        ? `lesson_${digest([identity.goalId, identity.executionId])}`
        : `diagnostic_${digest([identity, reference, lesson.failureReason])}`;
      lesson.id = id;
      if (lesson.success) {
        const old = db.prepare('SELECT payload FROM lessons WHERE goal_id = ? AND execution_id = ? AND success = 1')
          .get(identity.goalId, identity.executionId);
        if (old) return { ...JSON.parse(old.payload), duplicate: true, persisted: false };
      } else if (db.prepare('SELECT 1 FROM lessons WHERE id = ?').get(id)) {
        return { ...lesson, duplicate: true, persisted: false };
      }
      db.prepare('INSERT INTO lessons VALUES (?, ?, ?, ?, ?, ?)').run(
        id, identity.goalId, identity.executionId,
        lesson.success ? trusted.receipt.id : null, lesson.success ? 1 : 0, JSON.stringify(lesson));
      return { ...lesson, persisted: true };
    }).immediate());
  }

  lessons() {
    return this._withDb(false, db => db
      ? db.prepare('SELECT payload FROM lessons ORDER BY rowid DESC').all().map(row => JSON.parse(row.payload)) : []);
  }

  approvedLessons() {
    return this._withDb(false, db => {
      if (!db) return [];
      return db.prepare(`SELECT lessons.payload, verifications.payload AS verification FROM lessons JOIN verifications
        ON lessons.verification_id = verifications.id WHERE lessons.success = 1 ORDER BY lessons.rowid`)
        .all().filter(row => !evidenceProblem(JSON.parse(row.verification))).map(row => JSON.parse(row.payload));
    });
  }
}

function filterLegacyLearningRows(data) {
  return String(data || '').split(/\r?\n/).filter(line => {
    if (!line.trim()) return false;
    try {
      const row = JSON.parse(line);
      return !['learning_spine', 'experience_learning_spine', 'verified_learning_spine'].includes(row.source);
    } catch { return false; }
  }).join('\n');
}

module.exports = { LearningEvidenceLedger, binding, digest, executionProblem, fileSnapshot, filterLegacyLearningRows };
