import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LearningSpine } = require('../core/LearningSpine.cjs');
const { verifyGoal } = require('../core/GoalQualityGate.cjs');

async function createTempSpine() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-spine-test-'));
  test.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const learningDir = path.join(tmpDir, 'learning');
  const trainingDir = path.join(tmpDir, 'training');
  const seedDir = path.join(tmpDir, 'seeds');
  await fs.mkdir(learningDir, { recursive: true });
  await fs.mkdir(trainingDir, { recursive: true });
  await fs.mkdir(seedDir, { recursive: true });

  const spine = new LearningSpine({
    root: tmpDir,
    learningDir,
    trainingDir,
    seedDir
  });

  return { spine, tmpDir, learningDir, trainingDir, seedDir };
}

async function verifiedReceipt(spine, goal, result) {
  await fs.writeFile(path.join(spine.root, 'proof.txt'), 'Host-observed fixture evidence');
  goal.verification = { profile: 'operational', filesExist: ['proof.txt'], evidenceRequired: [] };
  goal.metadata = { goalContract: { verification: goal.verification, successCriteria: [], evidenceRequired: [] } };
  const receipt = await verifyGoal(goal, result, { repoRoot: spine.root, learningDir: spine.learningDir });
  assert.ok(receipt.receiptId, JSON.stringify(receipt));
  return receipt;
}

test('1. an independently verified execution produces one success record', async () => {
  const { spine, seedDir, spine: { eventsPath } } = await createTempSpine();

  const goal = { id: 'goal-101', title: 'Compile Apollo module', category: 'engineering' };
  const result = {
    success: true,
    executionId: 'exec-101',
    evidence: 'artifact data/apollo.json created'
  };
  const verification = await verifiedReceipt(spine, goal, result);

  const lesson = spine.recordGoalOutcome(goal, result, verification);

  assert.equal(lesson.success, true);
  assert.equal(lesson.verified, true);
  assert.equal(lesson.incomplete, false);
  assert.match(lesson.signal, /Goal completed with verified evidence/);

  // Check seed file
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedExists = await fs.access(seedFile).then(() => true).catch(() => false);
  assert.equal(seedExists, false, 'Canonical training is exported from the transactional ledger, not appended twice');

  const seedLines = spine.approvedTrainingRows().map(row => JSON.stringify(row));
  assert.equal(seedLines.length, 1);
  const parsed = JSON.parse(seedLines[0]);
  assert.equal(parsed.goalId, 'goal-101');
  assert.match(parsed.output, /CORE SIGNAL: Goal completed with verified evidence/);

  // Check events file
  const eventLines = spine.evidenceLedger.lessons();
  assert.equal(eventLines.length, 1);
});

test('2. replaying that execution produces no duplicate record', async () => {
  const { spine, seedDir, spine: { eventsPath } } = await createTempSpine();

  const goal = { id: 'goal-202', title: 'Verify Apollo telemetry', category: 'engineering' };
  const result = {
    success: true,
    executionId: 'exec-202',
    evidence: 'telemetry checksum matched'
  };
  const verification = await verifiedReceipt(spine, goal, result);

  // First execution
  const first = spine.recordGoalOutcome(goal, result, verification);
  assert.equal(first.success, true);
  assert.equal(first.persisted ?? true, true);

  // Second execution (replay)
  const replay = spine.recordGoalOutcome(goal, result, verification);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.persisted, false);

  // Seed file must still only contain 1 record
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedLines = spine.approvedTrainingRows();
  assert.equal(seedLines.length, 1, 'Replay must not append a second row to seeds');

  // Events file must still only contain 1 record
  const eventLines = spine.evidenceLedger.lessons();
  assert.equal(eventLines.length, 1, 'Replay must not append a second row to events');
});

test('3. an incomplete execution produces no success record', async () => {
  const { spine, seedDir } = await createTempSpine();

  const goal = { id: 'goal-303', title: 'Refactor Discord Arbiter', category: 'engineering' };
  const result = {
    success: false,
    state: 'incomplete_step_budget',
    stopReason: 'max_iterations_reached',
    executionId: 'exec-303',
    iterations: 15
  };
  // Even if verification erroneously claimed passed: true
  const verification = {
    id: 'receipt-303',
    passed: true,
    goalId: 'goal-303',
    executionId: 'exec-303',
    checks: [{ type: 'syntax', passed: true }]
  };

  const lesson = spine.recordGoalOutcome(goal, result, verification);

  assert.equal(lesson.success, false);
  assert.equal(lesson.incomplete, true);
  assert.equal(lesson.failureReason, 'incomplete_execution');
  assert.match(lesson.signal, /Goal did not verify.*incomplete_execution/);

  // Seed file must NOT be written
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedExists = await fs.access(seedFile).then(() => true).catch(() => false);
  if (seedExists) {
    const seedLines = (await fs.readFile(seedFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(seedLines.length, 0);
  }
});

test('4. an execution without evidence cannot claim verified success', async () => {
  const { spine, seedDir } = await createTempSpine();

  const goal = { id: 'goal-404', title: 'Optimize loop performance', category: 'engineering' };
  const result = {
    success: true, // Executor claimed success
    executionId: 'exec-404'
    // No evidence provided
  };
  const verification = {
    id: 'receipt-404',
    passed: true,
    goalId: 'goal-404',
    executionId: 'exec-404',
    checks: [] // Empty checks, no tangible physical proof
  };

  const lesson = spine.recordGoalOutcome(goal, result, verification);

  assert.equal(lesson.success, false);
  assert.equal(lesson.verified, false);
  assert.equal(lesson.failureReason, 'missing_evidence');

  // Seed file must NOT have any record
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedExists = await fs.access(seedFile).then(() => true).catch(() => false);
  if (seedExists) {
    const seedLines = (await fs.readFile(seedFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(seedLines.length, 0);
  }
});

test('5. a fabricated verification ID is rejected', async () => {
  const { spine, seedDir } = await createTempSpine();

  const goal = { id: 'goal-505', title: 'Deploy sovereign token', category: 'engineering' };
  const result = {
    success: true,
    executionId: 'exec-505',
    evidence: 'token minted'
  };
  const verification = {
    id: 'fabricated', // Explicit fabricated reference
    passed: true,
    goalId: 'goal-505',
    executionId: 'exec-505',
    checks: [{ type: 'file_exists', passed: true }]
  };

  const lesson = spine.recordGoalOutcome(goal, result, verification);

  assert.equal(lesson.success, false);
  assert.equal(lesson.verified, false);
  assert.equal(lesson.failureReason, 'fabricated_verification');

  // Forged flag rejection
  const forgedVerification = {
    id: 'valid-looking-receipt',
    forged: true,
    passed: true,
    goalId: 'goal-505',
    executionId: 'exec-505',
    checks: [{ type: 'file_exists', passed: true }]
  };
  const forgedLesson = spine.recordGoalOutcome(goal, result, forgedVerification);
  assert.equal(forgedLesson.success, false);
  assert.equal(forgedLesson.failureReason, 'fabricated_verification');

  // Seed file must remain empty
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedExists = await fs.access(seedFile).then(() => true).catch(() => false);
  if (seedExists) {
    const seedLines = (await fs.readFile(seedFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(seedLines.length, 0);
  }
});

test('6. a verification result for a different goal or execution is rejected', async () => {
  const { spine, seedDir } = await createTempSpine();

  const goal = { id: 'goal-606', title: 'Audit learning spine', category: 'engineering' };
  const result = {
    success: true,
    executionId: 'exec-606',
    evidence: 'audit complete'
  };

  // Mismatched goal ID
  const mismatchedGoalVerification = {
    id: 'receipt-606',
    passed: true,
    goalId: 'goal-DIFFERENT',
    executionId: 'exec-606',
    checks: [{ type: 'file_exists', passed: true }]
  };
  const lessonGoalMismatch = spine.recordGoalOutcome(goal, result, mismatchedGoalVerification);
  assert.equal(lessonGoalMismatch.success, false);
  assert.equal(lessonGoalMismatch.failureReason, 'mismatched_goal_verification');

  // Mismatched execution ID
  const mismatchedExecVerification = {
    id: 'receipt-606b',
    passed: true,
    goalId: 'goal-606',
    executionId: 'exec-DIFFERENT',
    checks: [{ type: 'file_exists', passed: true }]
  };
  const lessonExecMismatch = spine.recordGoalOutcome(goal, result, mismatchedExecVerification);
  assert.equal(lessonExecMismatch.success, false);
  assert.equal(lessonExecMismatch.failureReason, 'mismatched_execution_verification');

  // Seed file must remain empty
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedExists = await fs.access(seedFile).then(() => true).catch(() => false);
  if (seedExists) {
    const seedLines = (await fs.readFile(seedFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(seedLines.length, 0);
  }
});

test('7. a failed test run cannot become a verified success', async () => {
  const { spine, seedDir } = await createTempSpine();

  const goal = { id: 'goal-707', title: 'Pass all regression gates', category: 'engineering' };
  const result = {
    success: true, // Executor falsely claims success
    executionId: 'exec-707',
    evidence: 'ran tests',
    testPassed: false // Explicit test failure
  };
  const verification = {
    id: 'receipt-707',
    passed: true, // Verifier falsely marked passed despite failed test check
    goalId: 'goal-707',
    executionId: 'exec-707',
    checks: [
      { type: 'tests', label: 'Unit tests', passed: false, error: '3 tests failed' }
    ]
  };

  const lesson = spine.recordGoalOutcome(goal, result, verification);

  assert.equal(lesson.success, false);
  assert.equal(lesson.verified, false);
  assert.equal(lesson.failureReason, 'failed_test_run');

  // Seed file must remain empty
  const seedFile = path.join(seedDir, 'logos-seed.jsonl');
  const seedExists = await fs.access(seedFile).then(() => true).catch(() => false);
  if (seedExists) {
    const seedLines = (await fs.readFile(seedFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(seedLines.length, 0);
  }
});
