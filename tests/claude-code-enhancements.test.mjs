import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { gitWorktreeManager } from '../core/tools/GitWorktreeTool.js';

test('1. todo_write tool updates active task board and persists to goal metadata', async () => {
  const executor = new SomaAgenticExecutor();
  const goal = {
    id: 'test-todo-goal',
    title: 'Test Todo Board Subsystem',
    metadata: {}
  };
  executor._currentGoal = goal;

  const tools = executor._buildTools();
  assert.ok(tools.todo_write, 'todo_write tool must exist in _buildTools');

  const res = await tools.todo_write.execute({
    todos: [
      { content: 'Reconnaissance phase', status: 'completed' },
      { content: 'Surgical code changes', status: 'in_progress', activeForm: 'Executing code patch' },
      { content: 'Physical verification and unit tests', status: 'pending' }
    ]
  });

  assert.equal(res.success, true);
  assert.equal(res.count, 3);
  assert.equal(executor._currentGoalTodos.length, 3);
  assert.equal(goal.metadata.todos.length, 3);
  assert.equal(executor._currentGoalTodos[0].status, 'completed');
  assert.equal(executor._currentGoalTodos[1].status, 'in_progress');
  assert.equal(executor._currentGoalTodos[2].status, 'pending');

  // Verify prompt rendering contains ACTIVE TODO BOARD
  const prompt = executor._buildPrompt(goal, [], []);
  assert.ok(prompt.includes('[ACTIVE TODO BOARD]'), 'Prompt must contain [ACTIVE TODO BOARD]');
  assert.ok(prompt.includes('[x] 1. Reconnaissance phase (completed)'));
  assert.ok(prompt.includes('[>] 2. Executing code patch (in_progress)'));
  assert.ok(prompt.includes('[ ] 3. Physical verification and unit tests (pending)'));
});

test('2. 7-Phase Feature Engineering Protocol renders in prompt for engineering goals', () => {
  const executor = new SomaAgenticExecutor();
  const engineeringGoal = {
    id: 'test-eng-protocol',
    title: 'Multi-file Architectural Refactor',
    category: 'engineering',
    metadata: {
      goalKind: 'code_change',
      completionPromise: 'All unit tests pass with zero regressions'
    }
  };

  const prompt = executor._buildPrompt(engineeringGoal, [], []);
  assert.ok(prompt.includes('[7-PHASE FEATURE DEV PROTOCOL]'), 'Prompt must render 7-Phase protocol');
  assert.ok(prompt.includes('Phase 1: RECON'));
  assert.ok(prompt.includes('Phase 2: CLARIFY & PLAN'));
  assert.ok(prompt.includes('Phase 3: ISOLATE'));
  assert.ok(prompt.includes('Phase 4: SURGICAL EDIT'));
  assert.ok(prompt.includes('Phase 5: TEST & VERIFY'));
  assert.ok(prompt.includes('Phase 6: FALSIFY & PROVE'));
  assert.ok(prompt.includes('Phase 7: MERGE & REPORT'));
  assert.ok(prompt.includes('COMPLETION PROMISE: "All unit tests pass with zero regressions"'));
  assert.ok(prompt.includes('RALPH WIGGUM PERSISTENCE'));
  assert.ok(prompt.includes('ACTIVE WORKTREES'));
});

test('3. Deterministic PreToolUse Guardrails enforce Poseidon truncation safety (>10KB)', async () => {
  const executor = new SomaAgenticExecutor();
  const tempFile = path.join(process.cwd(), 'temp-poseidon-test.txt');

  try {
    // Create a 15KB file
    const largeContent = 'A'.repeat(15 * 1024);
    await fs.writeFile(tempFile, largeContent, 'utf8');

    // Attempt to truncate with only 100 bytes without overwrite: true
    const truncatingCall = {
      tool: 'write_file',
      args: {
        filepath: tempFile,
        content: 'Small truncated text'
      }
    };

    let blocked = false;
    try {
      await executor._validatePreToolUse(truncatingCall);
    } catch (err) {
      blocked = true;
      assert.ok(err.message.includes('[POSEIDON_VIOLATION]'), 'Must throw POSEIDON_VIOLATION error');
      assert.ok(err.message.includes('Refusing to truncate protected asset'));
    }
    assert.equal(blocked, true, 'PreToolUse guard must block truncation of >10KB file');

    // Attempting with overwrite: true must be allowed
    const authorizedCall = {
      tool: 'write_file',
      args: {
        filepath: tempFile,
        content: 'Small truncated text',
        overwrite: true
      }
    };
    await executor._validatePreToolUse(authorizedCall); // should not throw
  } finally {
    await fs.unlink(tempFile).catch(() => {});
  }
});

test('4. Deterministic PreToolUse Guardrails protect core sovereign arbiters and block destructive commands', async () => {
  const executor = new SomaAgenticExecutor();

  // Guard protected core files
  const coreCall = {
    tool: 'write_file',
    args: {
      filepath: 'arbiters/BaseArbiter.js',
      content: '// wiped'
    }
  };

  let arbiterBlocked = false;
  try {
    await executor._validatePreToolUse(coreCall, { id: 'unauthorized-goal', metadata: {} });
  } catch (err) {
    arbiterBlocked = true;
    assert.ok(err.message.includes('[PRETOOL_GUARD]'));
    assert.ok(err.message.includes('Modification of protected core sovereign architecture'));
  }
  assert.equal(arbiterBlocked, true, 'PreToolUse must protect BaseArbiter.js');

  // Guard destructive shell commands
  const destructiveCmd = {
    tool: 'execute_command',
    args: {
      command: 'rm -rf /'
    }
  };

  let cmdBlocked = false;
  try {
    await executor._validatePreToolUse(destructiveCmd);
  } catch (err) {
    cmdBlocked = true;
    assert.ok(err.message.includes('[PRETOOL_GUARD]'));
    assert.ok(err.message.includes('Destructive system command rejected'));
  }
  assert.equal(cmdBlocked, true, 'PreToolUse must reject destructive command');

  // Verify dynamic PreToolUse hooks
  let hookFired = false;
  executor._preToolUseHooks.push(async (call) => {
    hookFired = true;
    if (call.tool === 'banned_tool') throw new Error('[CUSTOM_HOOK] Tool banned');
  });

  await executor._validatePreToolUse({ tool: 'read_file', args: {} });
  assert.equal(hookFired, true, 'Custom PreToolUse hook must execute');

  let hookBlocked = false;
  try {
    await executor._validatePreToolUse({ tool: 'banned_tool', args: {} });
  } catch (err) {
    hookBlocked = true;
    assert.ok(err.message.includes('[CUSTOM_HOOK] Tool banned'));
  }
  assert.equal(hookBlocked, true, 'Custom PreToolUse hook must be able to reject call');
});

test('5. Git Worktree Isolation enters, lists, and exits cleanly', async () => {
  const testSlug = `test-wt-${Date.now()}`;
  const enterRes = await gitWorktreeManager.enterWorktree({ name: testSlug });
  assert.equal(enterRes.success, true, `enterWorktree failed: ${enterRes.error}`);
  assert.ok(enterRes.worktreePath);
  assert.ok(enterRes.branchName);

  // List worktrees
  const listRes = await gitWorktreeManager.listWorktrees();
  assert.equal(listRes.success, true);
  const found = listRes.worktrees.some(wt => wt.worktree && wt.worktree.includes(testSlug));
  assert.equal(found, true, 'Newly created worktree must appear in git worktree list');

  // Clean exit with discardChanges: true
  const exitRes = await gitWorktreeManager.exitWorktree({
    worktreePath: enterRes.worktreePath,
    branchName: enterRes.branchName,
    action: 'remove',
    discardChanges: true
  });
  assert.equal(exitRes.success, true, `exitWorktree failed: ${exitRes.error}`);

  // Confirm removed from list
  const listAfter = await gitWorktreeManager.listWorktrees();
  const stillFound = listAfter.worktrees.some(wt => wt.worktree && wt.worktree.includes(testSlug));
  assert.equal(stillFound, false, 'Worktree must be removed from git worktree list');
});

test('6. Ralph Wiggum Autonomous Persistence Loop intercepts premature completion and enforces completion promise', async () => {
  const executor = new SomaAgenticExecutor({ maxIterations: 6 });
  executor.brain = { name: 'mock-brain' };

  let stepCounter = 0;
  // Mock API: tries to claim DONE prematurely 3 times, then satisfies proof
  executor._callDirectAPI = async () => {
    stepCounter++;
    if (stepCounter <= 3) {
      return {
        text: `DONE: yes
RESULT: I think everything is done!
FALSIFICATION_TEST: file missing.txt exists
TEST_RESULT: false`
      };
    }
    return {
      text: `DONE: yes
RESULT: Completed verification test suite and verified artifact.
FALSIFICATION_TEST: unit test passed and artifact confirmed
TEST_RESULT: true`
    };
  };

  const goal = {
    id: `test-ralph-loop-${Date.now()}`,
    title: 'Autonomous Persistence Goal',
    category: 'engineering',
    metadata: {
      completionPromise: 'verified artifact confirmed',
      maxRalphLoops: 5
    }
  };

  // Mock Poseidon verifier to reject first 3 attempts and accept 4th
  let poseidonAttempt = 0;
  executor._poseidon = {
    verify: async (claim, opts) => {
      poseidonAttempt++;
      if (poseidonAttempt <= 3) {
        return { state: 'FALSE', prefix: '❌', reason: 'Falsification test returned false' };
      }
      return { state: 'TRUE', prefix: '✅', reason: 'Evidence verified' };
    }
  };

  // Mock verifyCompletionEvidence
  executor._verifyCompletionEvidence = async () => ({
    passed: poseidonAttempt > 3,
    criterionCoverage: [],
    expectedArtifactChecks: [],
    requiredChecks: [],
    codeChangeProof: { passed: true },
    executableProof: { passed: true }
  });

  const res = await executor.execute(goal);

  // Assertions:
  // Must NOT have abandoned after attempt 2!
  assert.equal(res.success, true, 'Goal should successfully complete after Ralph Wiggum persistence iterations');
  assert.ok(res.totalIterations >= 4, `Must have performed at least 4 iterations (actual: ${res.totalIterations})`);

  // Verify that observations contain Ralph Wiggum persistence blocks
  const ralphObservations = res.observations.filter(o => o._ralphPersistenceLoop);
  assert.ok(ralphObservations.length >= 3, `Must have at least 3 Ralph persistence intercept blocks (actual: ${ralphObservations.length})`);
  assert.ok(ralphObservations[0].thought.includes('[RALPH_PERSISTENCE_LOOP: Exit denied. Physical verification failed.]'));
  assert.ok(ralphObservations[0].thought.includes('REQUIRED NEXT STEPS'));
});
