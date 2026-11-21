import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';
import { SemanticMemoryIndex } from '../core/memory/SemanticMemoryIndex.js';
import { MemoryRetrievalQualityGate } from '../core/memory/MemoryRetrievalQualityGate.js';

const fixtureFile = path.resolve('config/memory-retrieval-fixtures.json');
const fixtures = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
const source = new Database(path.resolve('SOMA/soma-memory.db'), { readonly: true, fileMustExist: true, timeout: 100 });
const candidate = new SemanticMemoryIndex({ dbPath: path.resolve('SOMA/memory-semantic.sqlite'), readOnly: true });
const legacy = Object.create(MnemonicArbiter.prototype);
legacy.db = source;
const summary = result => ({
  passed: result.passed, thresholds: result.thresholds, metrics: result.metrics,
  cases: result.cases.map((row, i) => ({ case: i + 1, passed: row.passed, rank: row.rank }))
});
try {
  candidate.initialize();
  const gate = new MemoryRetrievalQualityGate();
  const baseline = await gate.evaluate({ search: async (query, { limit }) =>
    legacy._sqliteSearch(query, limit * 2, { recordAccess: false }).slice(0, limit) }, fixtures);
  const evaluated = await gate.evaluate({ search: (query, options) => candidate.search(query, { ...options, dense: false }) }, fixtures);
  const report = {
    evaluatedAt: new Date().toISOString(), mode: 'read_only_existing_fixtures',
    baseline: summary(baseline), candidate: summary(evaluated), comparison: gate.compare(evaluated, baseline),
    fixtureCount: fixtures.length,
    sourceHashes: Object.fromEntries([fixtureFile, path.resolve('arbiters/MnemonicArbiter.js'), path.resolve('core/memory/SemanticMemoryIndex.js'),
      path.resolve('core/memory/MemoryJudgmentPolicy.js'), path.resolve('core/memory/MemoryAdmissionLedger.js')]
      .map(file => [path.relative(process.cwd(), file), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')])),
    metricDefinition: 'recallAtK is the fraction of fixture queries with at least one labeled match in top K',
    limitations: ['Existing fixtures were not independently reviewed in this phase.',
      'Candidate is lexical-only; dense/hybrid retrieval was not evaluated.',
      'Baseline is current cold SQL ranking, without hot/warm tiers or System 1 reranking.',
      'Fixture construction intentionally indexed expected answers first; passing is not representative production quality.'],
    writes: [source.prepare('SELECT total_changes() AS n').get().n, candidate.db.prepare('SELECT total_changes() AS n').get().n],
    encoderLoaded: candidate.pipeline != null, promotion: false, deployment: false
  };
  const receipt = path.resolve('data/repair-verification', `memory-retrieval-comparison-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  fs.writeFileSync(receipt, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify({ receipt, ...report }, null, 2));
} finally { candidate.close(); source.close(); }
