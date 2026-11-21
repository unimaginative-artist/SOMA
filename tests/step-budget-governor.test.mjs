import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { STEP_BUDGETS, resolveGoalStepBudget, SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';

test('1. STEP_BUDGETS exports expected tier constants', () => {
  assert.equal(STEP_BUDGETS.simple_question, 8);
  assert.equal(STEP_BUDGETS.local_inspection, 20);
  assert.equal(STEP_BUDGETS.code_change, 40);
  assert.equal(STEP_BUDGETS.multi_file_change, 60);
  assert.equal(STEP_BUDGETS.architecture_change, 80);
});

test('2. resolveGoalStepBudget resolves tiers from classification metadata', () => {
  assert.equal(resolveGoalStepBudget({ metadata: { classification: { kind: 'simple_question' } } }), 8);
  assert.equal(resolveGoalStepBudget({ metadata: { classification: { kind: 'local_inspection' } } }), 20);
  assert.equal(resolveGoalStepBudget({ metadata: { classification: { type: 'code_change' } } }), 40);
  assert.equal(resolveGoalStepBudget({ metadata: { classification: { kind: 'multi_file_change' } } }), 60);
  assert.equal(resolveGoalStepBudget({ metadata: { classification: { kind: 'architecture_change' } } }), 80);

  // Explicit initial_budget override takes precedence
  assert.equal(resolveGoalStepBudget({ metadata: { classification: { initial_budget: 33 } } }), 33);

  // executionMode inspect maps to local_inspection (20)
  assert.equal(resolveGoalStepBudget({ metadata: { executionMode: 'inspect' } }), 20);

  // goalContract maxSteps
  assert.equal(resolveGoalStepBudget({ metadata: { goalContract: { maxSteps: 25 } } }), 25);

  // fallback default
  assert.equal(resolveGoalStepBudget({}, 15), 15);
  assert.equal(resolveGoalStepBudget({}, 12), 12);
});

test('3. _getToolCollection prunes introspection distractions for engineering goals', () => {
  const executor = new SomaAgenticExecutor();
  executor.system = {
    toolRegistry: {
      tools: new Map([
        ['read_file', { execute: () => {} }],
        ['write_file', { execute: () => {} }],
        ['get_self_awareness', { execute: () => {} }],
        ['list_arbiters', { execute: () => {} }],
        ['system_scan', { execute: () => {} }],
        ['moltbook_search', { execute: () => {} }],
        ['twitch_chat', { execute: () => {} }],
      ]),
      getToolsManifest: () => []
    }
  };

  const engineeringGoal = {
    id: 'goal-eng-1',
    title: 'Fix Discord ingestion bug',
    category: 'engineering',
    metadata: {}
  };

  const engTools = executor._getToolCollection(engineeringGoal);
  assert.ok(engTools.has('read_file'), 'should retain read_file');
  assert.ok(engTools.has('write_file'), 'should retain write_file');
  assert.equal(engTools.has('get_self_awareness'), false, 'should prune get_self_awareness');
  assert.equal(engTools.has('list_arbiters'), false, 'should prune list_arbiters');
  assert.equal(engTools.has('system_scan'), false, 'should prune system_scan');
  assert.equal(engTools.has('moltbook_search'), false, 'should prune moltbook_search');
  assert.equal(engTools.has('twitch_chat'), false, 'should prune twitch_chat');

  // If explicitly allowed in contract, it should not be pruned
  const allowedGoal = {
    id: 'goal-eng-2',
    title: 'Inspect arbiters',
    category: 'engineering',
    metadata: {
      allowedTools: ['list_arbiters', 'read_file']
    }
  };
  const allowedTools = executor._getToolCollection(allowedGoal);
  assert.ok(allowedTools.has('list_arbiters'), 'should retain list_arbiters when explicitly allowed');
});

test('4. step budget exhaustion yields paused_for_budget and step_budget_exhausted', async () => {
  const executor = new SomaAgenticExecutor({ maxIterations: 2, sessionTimeout: 10_000 });
  const memory = { recall: async () => [], remember: async () => true };
  const goalId = `test-budget-goal-${Date.now()}`;
  const goal = {
    id: goalId,
    title: 'Test Budget Exhaustion',
    category: 'engineering',
    metadata: {
      classification: { initial_budget: 2 }
    }
  };
  executor.initialize({
    brain: { name: 'mock-brain' },
    memory,
    goalPlanner: { goals: new Map(), completedGoals: [], updateGoalProgress: async () => ({ success: true }) },
    system: { mnemonicArbiter: memory }
  });
  executor._callDirectAPI = async () => ({
    text: 'THINK: inspect package json\nTOOL: read_file\nARGS: {"path":"package.json"}'
  });

  try {
    const outcome = await executor._executeGoal(goal);
    assert.equal(outcome.status, 'paused_for_budget');
    assert.equal(outcome.stopReason, 'step_budget_exhausted');
    assert.equal(outcome.needsContinuation, true);
    assert.equal(outcome.extensionGranted, true);
    assert.equal(outcome.iterations, 3);
    assert.equal(outcome.maxIterations, 3);
  } finally {
    const progressDir = path.join(process.cwd(), 'data', 'goal-progress');
    await fs.rm(path.join(progressDir, `${goalId}.json`), { force: true });
    await fs.rm(path.join(progressDir, `${goalId}.json.bak`), { force: true });
    await fs.rm(path.join(progressDir, `${goalId}.observations.jsonl`), { force: true });
  }
});

test('6. step budget pauses without extension when no verified progress is made', async () => {
  const executor = new SomaAgenticExecutor({ maxIterations: 2, sessionTimeout: 10_000 });
  const memory = { recall: async () => [], remember: async () => true };
  const goalId = `test-no-progress-goal-${Date.now()}`;
  const goal = {
    id: goalId,
    title: 'Test Budget Without Extension',
    category: 'engineering',
    metadata: {
      classification: { initial_budget: 2 }
    }
  };
  executor.initialize({
    brain: { name: 'mock-brain' },
    memory,
    goalPlanner: { goals: new Map(), completedGoals: [], updateGoalProgress: async () => ({ success: true }) },
    system: { mnemonicArbiter: memory }
  });
  // Tool call that errors with no progress
  executor._tools = {
    noop_fail: {
      description: 'Failing tool',
      execute: async () => ({ error: 'failed' })
    }
  };
  executor._callDirectAPI = async () => ({
    text: 'THINK: failing tool\nTOOL: noop_fail\nARGS: {}'
  });

  try {
    const outcome = await executor._executeGoal(goal);
    assert.equal(outcome.status, 'paused_for_budget');
    assert.equal(outcome.stopReason, 'step_budget_exhausted');
    assert.equal(outcome.needsContinuation, true);
    assert.equal(outcome.extensionGranted, false);
    assert.equal(outcome.iterations, 2);
    assert.equal(outcome.maxIterations, 2);
  } finally {
    const progressDir = path.join(process.cwd(), 'data', 'goal-progress');
    await fs.rm(path.join(progressDir, `${goalId}.json`), { force: true });
    await fs.rm(path.join(progressDir, `${goalId}.json.bak`), { force: true });
    await fs.rm(path.join(progressDir, `${goalId}.observations.jsonl`), { force: true });
  }
});

test('5. anti-loop repetition guard detects repeated zero-progress calls and injects correction', async () => {
  const executor = new SomaAgenticExecutor({ maxIterations: 5, sessionTimeout: 10_000 });
  const memory = { recall: async () => [], remember: async () => true };
  const goalId = `test-repetition-goal-${Date.now()}`;
  const goal = {
    id: goalId,
    title: 'Test Repetition Guard',
    category: 'engineering',
    metadata: {
      classification: { initial_budget: 5 }
    }
  };
  executor.initialize({
    brain: { name: 'mock-brain' },
    memory,
    goalPlanner: { goals: new Map(), completedGoals: [], updateGoalProgress: async () => ({ success: true }) },
    system: { mnemonicArbiter: memory }
  });
  // Mock web_search returning 0 results
  executor._tools = {
    web_search: {
      description: 'Search the web',
      execute: async () => ({ count: 0, results: [] })
    }
  };
  executor._callDirectAPI = async () => ({
    text: 'THINK: search web\nTOOL: web_search\nARGS: {"query":"discord attachment fix"}'
  });

  try {
    const outcome = await executor._executeGoal(goal);
    const loopCorrections = outcome.observations.filter(o => o._loopCorrection === true);
    assert.ok(loopCorrections.length > 0, 'Repetition guard should inject loop correction');
    assert.match(loopCorrections[0].thought, /REPETITION GUARD/);
  } finally {
    const progressDir = path.join(process.cwd(), 'data', 'goal-progress');
    await fs.rm(path.join(progressDir, `${goalId}.json`), { force: true });
    await fs.rm(path.join(progressDir, `${goalId}.json.bak`), { force: true });
    await fs.rm(path.join(progressDir, `${goalId}.observations.jsonl`), { force: true });
  }
});

test('7. ask_max bridge and create_new_tool dynamic synthesis execute properly', async () => {
  const executor = new SomaAgenticExecutor();
  const mockBridge = {
    isAvailable: async () => true,
    chat: async (msg) => ({ message: `MAX reply to: ${msg}` }),
    runShell: async (cmd) => ({ stdout: `output of ${cmd}`, exitCode: 0 }),
    readFile: async (file) => ({ content: `contents of ${file}` }),
    grepFiles: async (dir, pat) => ({ matches: [`match for ${pat} in ${dir}`] }),
    injectGoal: async (title, opts) => ({ success: true, goalId: 'max-goal-123' })
  };
  executor.system = { maxBridge: mockBridge };
  executor._tools = executor._buildTools();

  // Test ask_max actions
  assert.ok(executor._tools.ask_max, 'ask_max tool should be present');
  const chatRes = await executor._tools.ask_max.execute({ action: 'chat', query: 'status update' });
  assert.equal(chatRes.reply, 'MAX reply to: status update');

  const shellRes = await executor._tools.ask_max.execute({ action: 'run_shell', command: 'git status' });
  assert.equal(shellRes.stdout, 'output of git status');

  const readRes = await executor._tools.ask_max.execute({ action: 'read_file', filePath: 'package.json' });
  assert.equal(readRes.content, 'contents of package.json');

  const grepRes = await executor._tools.ask_max.execute({ action: 'grep_files', pattern: 'DiscordArbiter' });
  assert.deepEqual(grepRes.matches, ['match for DiscordArbiter in .']);

  const goalRes = await executor._tools.ask_max.execute({ action: 'inject_goal', title: 'Verify Cluster' });
  assert.equal(goalRes.goalId, 'max-goal-123');

  // Test create_new_tool dynamic synthesis and registration
  assert.ok(executor._tools.create_new_tool, 'create_new_tool tool should be present');
  const toolName = `test_dynamic_calculator_${Date.now()}`;
  const toolCode = `module.exports = {\n  name: '${toolName}',\n  description: 'Calculates dynamic sum',\n  parameters: { type: 'object' },\n  execute: async ({ x, y }) => ({ result: Number(x) * Number(y) })\n};\n`;

  const synthRes = await executor._tools.create_new_tool.execute({
    toolName,
    description: 'Calculates dynamic product',
    code: toolCode
  });

  assert.equal(synthRes.success, true);
  assert.ok(executor._tools[toolName], `Synthesized tool ${toolName} should be registered in _tools`);

  // Execute synthesized tool immediately
  const executionRes = await executor._tools[toolName].execute({ x: 6, y: 7 });
  assert.equal(executionRes.result, 42);

  // Clean up synthesized tool file
  if (synthRes.path) {
    await fs.rm(synthRes.path, { force: true });
  }
});

