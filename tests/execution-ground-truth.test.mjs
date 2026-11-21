import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionGroundTruth } from '../core/executive/ExecutionGroundTruth.js';
import cjsModule from '../core/executive/ExecutionGroundTruth.cjs';

test('ExecutionGroundTruth - Both ESM and CJS exports match', () => {
  assert.equal(typeof ExecutionGroundTruth.evaluate, 'function');
  assert.equal(typeof cjsModule.ExecutionGroundTruth.evaluate, 'function');
});

test('ExecutionGroundTruth - Clean execution passes', () => {
  const result = ExecutionGroundTruth.evaluate({
    executionLogs: [
      { exitCode: 0, output: 'Build completed successfully.' },
      '[SHELL "git status"]: On branch main'
    ],
    plan: {
      actions: ['git status'],
      toolCalls: []
    }
  });

  assert.equal(result.success, true);
  assert.equal(result.score, 1.0);
  assert.equal(result.factors.shellClean, true);
  assert.equal(result.factors.planComplete, true);
});

test('ExecutionGroundTruth - Distinguishes benign "NO_ERROR_DETECTED" from real errors', () => {
  const result = ExecutionGroundTruth.evaluate({
    executionLogs: [
      { exitCode: 0, output: 'Audit: NO_ERROR_FOUND. 0 errors detected.' }
    ],
    plan: {
      actions: ['audit'],
      toolCalls: []
    }
  });

  assert.equal(result.success, true);
  assert.equal(result.factors.shellClean, true);
});

test('ExecutionGroundTruth - Catches non-zero exit code and error logs', () => {
  const resultNonZero = ExecutionGroundTruth.evaluate({
    executionLogs: [
      { exitCode: 1, error: 'Command failed' }
    ],
    plan: { actions: ['test'] }
  });
  assert.equal(resultNonZero.success, false);
  assert.equal(resultNonZero.factors.shellClean, false);

  const resultErrorString = ExecutionGroundTruth.evaluate({
    executionLogs: [
      '[SHELL "cat /etc/shadow" ERROR]: Permission denied'
    ],
    plan: { actions: ['cat'] }
  });
  assert.equal(resultErrorString.success, false);
  assert.equal(resultErrorString.factors.shellClean, false);
});

test('ExecutionGroundTruth - Incomplete plan steps fail', () => {
  const result = ExecutionGroundTruth.evaluate({
    executionLogs: [
      { exitCode: 0, output: 'step 1 done' }
    ],
    plan: {
      actions: ['step 1', 'step 2', 'step 3'],
      toolCalls: []
    }
  });

  assert.equal(result.success, false);
  assert.equal(result.factors.planComplete, false);
});

test('ExecutionGroundTruth - Temporal user correction flips reward to negative', () => {
  const result = ExecutionGroundTruth.evaluate({
    executionLogs: [
      { exitCode: 0, output: 'File updated.' }
    ],
    plan: { actions: ['update'] },
    userNextTurn: { text: 'Wait, no that is wrong, undo that change' }
  });

  assert.equal(result.success, false);
  assert.equal(result.score, -1.0);
  assert.equal(result.factors.userCorrected, true);
});

test('ExecutionGroundTruth - Nemesis audit rejection fails ground truth', () => {
  const result = ExecutionGroundTruth.evaluate({
    executionLogs: [{ exitCode: 0, output: 'ok' }],
    plan: { actions: ['run'] },
    nemesisVerdict: { passed: false, score: 0.45, reason: 'Potential hallucination in regex' }
  });

  assert.equal(result.success, false);
  assert.equal(result.factors.nemesisPassed, false);
});
