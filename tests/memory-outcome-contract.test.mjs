import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemorySubstrateV2 } from '../core/memory/MemorySubstrateV2.js';
import { MemoryBehaviorGate, MEMORY_BEHAVIOR_STAGES } from '../core/memory/MemoryBehaviorGate.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-memory-outcome-'));
  const sourceDbPath = path.join(root, 'source.sqlite');
  const source = new Database(sourceDbPath);
  source.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, metadata TEXT, importance REAL, created_at INTEGER, accessed_at INTEGER)');
  const insert = source.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('lesson', 'A failed observation-only loop must not retry the unchanged approach. Use a different artifact-first plan.', JSON.stringify({ type: 'goal_lesson' }), 8, 1, 1);
  insert.run('hypothesis', 'Fixture hypothesis: the recovery process should be faster.', JSON.stringify({ type: 'hypothesis', confidence: 1 }), 8, 1, 1);
  const substrate = new MemorySubstrateV2({ sourceDbPath, indexDbPath: path.join(root, 'index.sqlite'), embed: () => [1, 0] });
  await substrate.initialize(); await substrate.sync({ limit: 'all' });
  t.after(() => { source.close(); substrate.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return substrate;
}

test('real retrieval changes an unchanged-retry decision, but does not claim task completion', async t => {
  const substrate = await fixture(t);
  const action = { fingerprint: 'same-arguments', tools: ['read_file'] };
  const previousAttempt = { ...action };
  const baseline = substrate.behaviorGate.evaluateAction(action, { constraints: [], previousAttempt });
  assert.equal(baseline.allowed, true);
  const rows = await substrate.index.search('failed observation retry unchanged artifact', { dense: false });
  const constraints = substrate.behaviorGate.deriveConstraints(rows);
  assert.equal(constraints.length, 1);
  const after = substrate.behaviorGate.evaluateAction(action, { constraints, previousAttempt });
  assert.equal(after.allowed, false);
  const revised = substrate.behaviorGate.evaluateAction({ fingerprint: 'different-arguments', tools: ['read_file'] }, { constraints, previousAttempt });
  assert.equal(revised.allowed, true, 'same tool with materially different arguments is not the same attempt');
  assert.throws(() => substrate.behaviorGate.record({ correlationId: 'trial', memoryId: 'lesson', stage: 'behavior_changed', evidence: { success: true } }), /Independent outcome verification/);
});

test('claimed new evidence, changed-input flags and artifact names cannot excuse an unchanged retry', () => {
  const gate = new MemoryBehaviorGate();
  const options = { constraints: [{ id: 'require_changed_artifact_first_plan' }], previousAttempt: { fingerprint: 'same', tools: ['read_file'] } };
  const verdict = gate.evaluateAction({ fingerprint: 'same', tools: ['read_file'], newEvidence: true,
    changedInputs: true, expectedArtifact: 'claimed-result.json', patchPlan: 'I will fix it', evidenceReference: 'invented' }, options);
  assert.equal(verdict.allowed, false);
});

test('only independent, correctly scoped retry evidence can justify repeating an action', () => {
  const gate = new MemoryBehaviorGate({ verifyEvidence: (reference, scope) =>
    reference === 'tool-event-1' && scope.purpose === 'retry_evidence' && scope.goalId === 'goal-1' && scope.executionId === 'exec-1' });
  const options = { constraints: [{ id: 'require_changed_artifact_first_plan' }], previousAttempt: { fingerprint: 'same', tools: ['run_tests'] } };
  const action = { fingerprint: 'same', tools: ['run_tests'], evidenceReference: 'tool-event-1', goalId: 'goal-1', executionId: 'exec-1' };
  assert.equal(gate.evaluateAction(action, options).allowed, true);
  assert.equal(gate.evaluateAction({ ...action, goalId: 'another-goal' }, options).allowed, false);
});

test('hypothesis warnings survive actual executor content-only recall and cannot become verified facts', async t => {
  const substrate = await fixture(t);
  const result = await substrate.recall('fixture hypothesis recovery', 5, { forceShadow: true, dense: false });
  assert.equal(result.evidenceAssessment.canClaimVerifiedFact, false);
  const executor = Object.create(SomaAgenticExecutor.prototype);
  executor.memory = { recall: async () => result };
  const recalled = await executor._recallMemories('fixture hypothesis', { timeoutMs: 100 });
  assert.ok(recalled.some(content => /MEMORY CONTEXT: hypothesis; unverified/.test(content)));
  assert.deepEqual(executor._activeMemoryConstraints, []);
  assert.equal(substrate.behaviorGate.assessEvidence([]).nextStep, 'seek_evidence');
});

test('failed, mismatched or historical outcome claims cannot make a trace complete', () => {
  const db = new Database(':memory:');
  const gate = new MemoryBehaviorGate({ db, verifyEvidence: (reference, scope) => reference === 'verified-run'
    && scope.purpose === 'behavior_outcome' && scope.correlationId === 'exec-1' && scope.memoryId === 'lesson' }).initialize();
  try {
    for (const stage of MEMORY_BEHAVIOR_STAGES.filter(stage => stage !== 'behavior_changed')) gate.record({ correlationId: 'exec-1', memoryId: 'lesson', stage });
    for (const [reference, correlationId] of [['failed-run', 'exec-1'], ['verified-run', 'other-execution']]) {
      assert.throws(() => gate.record({ correlationId, memoryId: 'lesson', stage: 'behavior_changed', evidence: { verification: reference } }), /Independent outcome verification/);
    }
    db.prepare('INSERT INTO memory_behavior_trace(correlation_id, memory_id, stage, evidence_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('exec-1', 'lesson', 'behavior_changed', JSON.stringify({ success: true }), 1);
    assert.equal(gate.summarize('exec-1').complete, false);
    gate.record({ correlationId: 'exec-1', memoryId: 'lesson', stage: 'behavior_changed', evidence: { verification: 'verified-run' } });
    assert.equal(gate.summarize('exec-1').complete, true);
  } finally { db.close(); }
});
