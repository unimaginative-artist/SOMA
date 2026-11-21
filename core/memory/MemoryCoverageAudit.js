import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { ADMITTED_STATES, memoryContentHash } from './MemoryAdmissionLedger.js';

/** Reconcile current source text, admission decisions and index structure without writes. */
export function auditMemoryCoverage({ sourceDbPath, indexDbPath, sampleLimit = 5 }) {
  let source;
  let index;
  try {
    source = new Database(sourceDbPath, { readonly: true, fileMustExist: true, timeout: 100 });
    index = new Database(indexDbPath, { readonly: true, fileMustExist: true, timeout: 100 });
    const versions = [source.pragma('data_version', { simple: true }), index.pragma('data_version', { simple: true })];
    source.exec('BEGIN');
    index.exec('BEGIN');
    const encoderId = index.prepare("SELECT value FROM semantic_index_meta WHERE key = 'encoder_id'").get()?.value;
    const dimensions = Number(index.prepare("SELECT value FROM semantic_index_meta WHERE key = 'dimensions'").get()?.value || 0);
    const decisions = new Map();
    for (const row of index.prepare(`SELECT memory_id, decision_id, state, content_hash, gold_locked
      FROM memory_admission_decisions ORDER BY created_at DESC, decision_id DESC`).iterate()) {
      let entry = decisions.get(row.memory_id);
      if (!entry) { entry = { latest: row, gold: null, goldStates: new Set() }; decisions.set(row.memory_id, entry); }
      if (row.gold_locked) { entry.gold ||= row; entry.goldStates.add(row.state); }
    }
    const documents = new Map(index.prepare(`SELECT memory_id, content, content_hash, encoder_id, dimensions,
      admission_decision_id, admission_state, chunk_count FROM semantic_documents`).all().map(row => {
        const { content, ...doc } = row;
        return [row.memory_id, { ...doc, actualContentHash: memoryContentHash(content) }];
      }));
    const chunks = new Map(index.prepare(`SELECT memory_id, COUNT(*) AS count,
      SUM(CASE WHEN encoder_id <> ? OR dimensions <> ? OR vector IS NULL OR length(vector) <> dimensions * 4 THEN 1 ELSE 0 END) AS invalid
      FROM semantic_chunks GROUP BY memory_id`).all(encoderId || '', dimensions).map(row => [row.memory_id, row]));
    const fts = new Map(index.prepare('SELECT memory_id, COUNT(*) AS count FROM semantic_fts GROUP BY memory_id').all().map(row => [row.memory_id, row.count]));
    const report = {
      mode: 'read_only_reconciliation', encoderId, dimensions,
      sourceMemories: 0, decisionMemoryIds: decisions.size, indexedDocuments: documents.size,
      currentAdmitted: 0, fullyMatched: 0, indexedCurrentContent: 0,
      issues: {}, samples: {}, historicalAdmissionStates: {}, canonicalDocuments: 0
    };
    const issue = (kind, id) => {
      report.issues[kind] = (report.issues[kind] || 0) + 1;
      const examples = report.samples[kind] ||= [];
      if (examples.length < sampleLimit) examples.push(crypto.createHash('sha256').update(id).digest('hex').slice(0, 16));
    };
    for (const [id, entry] of decisions) {
      const state = entry.goldStates.size > 1 ? 'conflict' : (entry.gold || entry.latest).state;
      report.historicalAdmissionStates[state] = (report.historicalAdmissionStates[state] || 0) + 1;
    }
    const seen = new Set();
    for (const row of source.prepare('SELECT id, content FROM memories').iterate()) {
      report.sourceMemories++;
      seen.add(row.id);
      const entry = decisions.get(row.id);
      const doc = documents.get(row.id);
      const hash = memoryContentHash(row.content);
      if (!entry) { issue('missing_admission', row.id); if (doc) issue('indexed_without_current_admission', row.id); continue; }
      if (entry.goldStates.size > 1) { issue('admission_conflict', row.id); if (doc) issue('indexed_without_current_admission', row.id); continue; }
      const decision = entry.gold || entry.latest;
      if (decision.content_hash !== hash) {
        issue(decision.gold_locked ? 'stale_gold_admission' : 'stale_admission', row.id);
        if (doc) issue('indexed_without_current_admission', row.id);
        continue;
      }
      if (!ADMITTED_STATES.has(decision.state)) { if (doc) issue('indexed_rejected_memory', row.id); continue; }
      report.currentAdmitted++;
      if (!doc) { issue('missing_index_document', row.id); continue; }
      let valid = true;
      const check = (condition, kind) => { if (!condition) { valid = false; issue(kind, row.id); } };
      const contentMatches = doc.content_hash === hash && doc.actualContentHash === hash;
      check(contentMatches, 'stale_index_content');
      if (contentMatches) report.indexedCurrentContent++;
      check(doc.encoder_id === encoderId && doc.dimensions === dimensions, 'encoder_mismatch');
      check(doc.admission_decision_id === decision.decision_id && doc.admission_state === decision.state, 'admission_reference_mismatch');
      const chunk = chunks.get(row.id);
      check(doc.chunk_count > 0 && chunk?.count === doc.chunk_count && !chunk.invalid, 'invalid_chunks');
      check(fts.get(row.id) === doc.chunk_count, 'fts_count_mismatch');
      if (valid) report.fullyMatched++;
    }
    for (const id of documents.keys()) {
      if (!seen.has(id)) {
        if (id.startsWith('canonical_')) report.canonicalDocuments++;
        else issue('index_orphan', id);
      }
    }
    for (const id of decisions.keys()) if (!seen.has(id) && !id.startsWith('canonical_')) issue('admission_orphan', id);
    report.currentCoverage = report.currentAdmitted ? report.fullyMatched / report.currentAdmitted : 0;
    report.contentCoverage = report.currentAdmitted ? report.indexedCurrentContent / report.currentAdmitted : 0;
    report.unclassifiedOrStale = (report.issues.missing_admission || 0) + (report.issues.stale_admission || 0) + (report.issues.stale_gold_admission || 0);
    report.structuralMatchIsNotQualityVerification = true;
    report.connectionWrites = [source.prepare('SELECT total_changes() AS n').get().n, index.prepare('SELECT total_changes() AS n').get().n];
    source.exec('COMMIT'); index.exec('COMMIT');
    report.concurrentChangeDetected = versions[0] !== source.pragma('data_version', { simple: true }) || versions[1] !== index.pragma('data_version', { simple: true });
    return report;
  } finally {
    source?.close(); index?.close();
  }
}
