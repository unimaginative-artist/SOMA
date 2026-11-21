import crypto from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemoryRetrievalQualityGate } from './MemoryRetrievalQualityGate.js';
import { auditMemoryCoverage } from './MemoryCoverageAudit.js';

export function memoryFixtureDigest(fixtures) {
  return crypto.createHash('sha256').update(JSON.stringify(fixtures)).digest('hex');
}

function snapshot(sourceDbPath, indexDbPath) {
  const digest = crypto.createHash('sha256');
  for (const [file, tables] of [[sourceDbPath, ['memories']], [indexDbPath,
    ['semantic_index_meta', 'semantic_documents', 'semantic_chunks', 'semantic_fts', 'memory_admission_decisions', 'canonical_memory_facts']]]) {
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
    try {
      db.exec('BEGIN');
      for (const table of tables) {
        digest.update(table);
        for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) digest.update(JSON.stringify(row));
      }
      db.exec('COMMIT');
    } finally { db.close(); }
  }
  return digest.digest('hex');
}

/** Trusted composition supplies reviewed labels and the baseline, not the executor. */
export class MemoryPromotionVerifier {
  #issued = new WeakMap();

  constructor({ sourceDbPath, indexDbPath, fixtures, review, baselineSearch,
    minimumFixtures = 8, maxAgeMs = 15 * 60 * 1000, clock = Date.now } = {}) {
    if (!Number.isSafeInteger(minimumFixtures) || minimumFixtures < 1 || !Array.isArray(fixtures)
      || fixtures.length < minimumFixtures) throw new Error('Insufficient reviewed fixtures');
    if (!review?.reviewedBy || review.independent !== true || review.fixtureDigest !== memoryFixtureDigest(fixtures)) {
      throw new Error('A matching independent fixture-review record is required');
    }
    if (typeof baselineSearch !== 'function') throw new Error('A trusted baseline search is required');
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 15 * 60 * 1000) throw new Error('Invalid verification lifetime');
    this.sourceDbPath = path.resolve(sourceDbPath);
    this.indexDbPath = path.resolve(indexDbPath);
    this.fixtures = JSON.parse(JSON.stringify(fixtures));
    this.fixtureDigest = review.fixtureDigest;
    this.baselineSearch = baselineSearch;
    this.maxAgeMs = maxAgeMs;
    this.clock = clock;
    Object.freeze(this);
  }

  async verifyCandidate(substrate) {
    this.#checkCandidate(substrate);
    if (memoryFixtureDigest(this.fixtures) !== this.fixtureDigest) throw new Error('Reviewed fixtures changed');
    const before = snapshot(this.sourceDbPath, this.indexDbPath);
    const gate = new MemoryRetrievalQualityGate();
    const baseline = await gate.evaluate({ search: this.baselineSearch }, this.fixtures);
    const evaluation = await gate.evaluate({ search: (query, options) => substrate.search(query, options) }, this.fixtures);
    const comparison = gate.compare(evaluation, baseline);
    const coverage = auditMemoryCoverage({ sourceDbPath: this.sourceDbPath, indexDbPath: this.indexDbPath });
    if (before !== snapshot(this.sourceDbPath, this.indexDbPath) || coverage.concurrentChangeDetected) {
      throw new Error('Memory state changed during verification');
    }
    const receipt = Object.freeze({ eventId: crypto.randomUUID(), issuedAt: this.clock(), fixtureDigest: this.fixtureDigest,
      candidatePassed: evaluation.passed, comparisonPassed: comparison.passed });
    this.#issued.set(receipt, { candidate: substrate, index: substrate.index,
      digest: before, issuedAt: receipt.issuedAt, encoderId: substrate.index.encoderId,
      evaluation, comparison, coverage, consumed: false });
    return receipt;
  }

  validate(receipt, substrate) {
    this.#checkCandidate(substrate);
    const record = receipt && this.#issued.get(receipt);
    if (!record || record.consumed) throw new Error('Trusted verification receipt missing, forged, or already consumed');
    if (record.candidate !== substrate || record.index !== substrate.index) throw new Error('Verification candidate instance mismatch');
    const age = this.clock() - record.issuedAt;
    if (age < 0 || age > this.maxAgeMs) throw new Error('Verification receipt expired');
    if (record.encoderId !== substrate.index.encoderId || memoryFixtureDigest(this.fixtures) !== this.fixtureDigest
      || record.digest !== snapshot(this.sourceDbPath, this.indexDbPath)) throw new Error('Verification snapshot mismatch');
    return JSON.parse(JSON.stringify({ evaluation: record.evaluation, comparison: record.comparison, coverage: record.coverage }));
  }

  consume(receipt) {
    const record = this.#issued.get(receipt);
    if (!record || record.consumed) throw new Error('Verification receipt is not available');
    record.consumed = true;
  }

  #checkCandidate(substrate) {
    if (!substrate?.initialized || path.resolve(substrate.sourceDbPath) !== this.sourceDbPath
      || path.resolve(substrate.indexDbPath) !== this.indexDbPath) throw new Error('Verification candidate mismatch');
  }
}
