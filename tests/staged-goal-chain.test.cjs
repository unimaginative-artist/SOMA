const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function setup(t) {
  const cwd = process.cwd();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-goal-chain-'));
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const Planner = require('../arbiters/GoalPlannerArbiter.cjs');
  const fresh = () => new Planner({ dataDir: path.join(root, 'data'), maxNonTradingQueue: 3 });
  const planner = fresh();
  const parent = id => {
    const goal = { id, title: 'Improve memory latency ' + id, approved: true, status: 'active',
      category: 'engineering', priority: 50, createdAt: Date.now(), metadata: { allowDecomposition: true } };
    planner.goals.set(id, goal);
    planner.activeGoals.add(id);
    return goal;
  };
  return { fresh, planner, parent };
}

test('four stages use one slot, survive restart and require the last verified output', async t => {
  const { fresh, planner, parent } = setup(t);
  const input = parent('a');
  const steps = planner._deterministicDecomposition(input).map((step, index) => ({
    ...step, title: 'Record observation number ' + index,
    description: 'Write a JSON file containing the measured byte count and step number.',
    allowedTools: ['read_file', 'write_file'], allowedWritePaths: [step.artifactPath],
    successCriteria: ['Stage number matches', 'Byte count matches']
  }));
  planner.brain = { reason: async () => ({ text: JSON.stringify(steps) }) };
  const plan = await planner.decomposeGoal('a');
  assert.equal(plan.subGoals.length, 4);
  assert.equal(plan.childGoalIds.length, 1);
  let active = planner;
  for (let i = 0; i < 4; i++) {
    if (i === 1) {
      active = fresh();
      await active._loadFromDisk();
      await active._reconcileParkedGoals();
    }
    const goal = active.goals.get('a');
    assert.equal(goal.status, 'deferred');
    assert.equal(goal.metadata.childGoalIds.length, i + 1);
    const child = active.goals.get(goal.metadata.childGoalIds[i]);
    assert.equal(active.areDependenciesSatisfied(child), true);
    assert.equal(child.metadata.decompositionOrder, i + 1);
    assert.equal(child.title, steps[i].title);
    assert.equal(active.activeGoals.size, 1);
    const artifact = child.metadata.expectedArtifact;
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, '{}');
    assert.equal((await active.completeGoal(child.id, { force: true })).success, false);
    assert.equal((await active.completeGoal(child.id, { artifact, summary: 'Empty' })).success, false);
    const measurement = fs.statSync('data/goals.json').size;
    fs.writeFileSync(artifact, JSON.stringify({ stage: i + 1, measurement }));
    const saved = JSON.parse(fs.readFileSync(artifact));
    const evidence = { 'Stage number matches': saved.stage === i + 1,
      'Byte count matches': saved.measurement === fs.statSync('data/goals.json').size };
    const result = await active.completeGoal(child.id, { artifact, evidence, summary: 'Read back the measured byte count and stage.' });
    assert.equal(result.success, true, JSON.stringify(result.verification?.checks?.filter(c => !c.passed) || result.error));
    assert.equal(child.metadata.lastVerification.passed, true);
  }
  assert.equal(active.goals.get('a').status, 'completed');
  assert.equal(active.goals.get('a').metadata.aggregateCompletion.childGoals.length, 4);
  assert.equal(JSON.parse(fs.readFileSync('data/goals.json')).goals.a.status, 'completed');
});

test('identical stage titles stay distinct and missing children never release the parent', async t => {
  const { planner, parent } = setup(t);
  const a = parent('a');
  const b = parent('b');
  await planner.decomposeGoal(a.id);
  await planner.decomposeGoal(b.id);
  const ca = planner.goals.get(a.metadata.childGoalIds[0]);
  const cb = planner.goals.get(b.metadata.childGoalIds[0]);
  assert.equal(ca.title, cb.title);
  assert.notEqual(planner._goalIntentSignature(ca).key, planner._goalIntentSignature(cb).key);
  assert.equal(planner._findSimilarActiveGoal(ca.category, ca.title, ca).id, ca.id);
  planner.goals.delete(ca.id);
  await planner._reconcileParkedGoals();
  assert.equal(a.metadata.stagedPlan.reason, 'missing_child');
  assert.equal(planner.areDependenciesSatisfied(a), false);
  assert.equal((await planner.completeGoal(a.id, { force: true })).success, false);
  assert.equal(b.metadata.childGoalIds.length, 1);
});

test('queue pressure waits, then admits once and stops on a failed stage', async t => {
  const { planner, parent } = setup(t);
  const goal = parent('waiting');
  const queued = ['x', 'y', 'z'].map(id => parent(id));
  for (const g of queued) g.status = 'pending';
  const paused = await planner.decomposeGoal(goal.id);
  assert.equal(paused.reason, 'queue_full');
  assert.equal(goal.metadata.stagedPlan.steps.length, 4);
  assert.equal(goal.metadata.childGoalIds.length, 0);
  assert.equal(goal.status, 'deferred');
  assert.equal(planner.beginExecutionAttempt(goal.id).success, false);
  planner.activeGoals.delete('z');
  planner.goals.delete('z');
  await Promise.all([planner._reconcileParkedGoals(), planner._reconcileParkedGoals()]);
  assert.equal(goal.metadata.childGoalIds.length, 1);
  const id = goal.metadata.childGoalIds[0];
  const child = planner.goals.get(id);
  assert.equal(child.metadata.expectedArtifact, 'data/self-improvement/waiting/baseline.json');
  planner.transitionGoal(id, 'broken', { reason: 'test_failure' });
  await planner._reconcileParkedGoals();
  assert.equal(goal.metadata.stagedPlan.reason, 'child_broken');
  assert.equal(goal.metadata.childGoalIds.length, 1);
  assert.equal(goal.status, 'deferred');
});

test('changed baseline invalidates the next stage and prevents aggregate completion', async t => {
  const { planner, parent } = setup(t);
  const goal = parent('drift');
  const steps = planner._deterministicDecomposition(goal).slice(0, 2).map(s => ({
    ...s, successCriteria: ['File exists', 'Measurement matches']
  }));
  planner.brain = { reason: async () => ({ text: JSON.stringify(steps) }) };
  await planner.decomposeGoal(goal.id);
  const artifact = steps[0].artifactPath;
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, JSON.stringify({ value: 7 }));
  const evidence = { 'File exists': fs.existsSync(artifact),
    'Measurement matches': JSON.parse(fs.readFileSync(artifact)).value === 7 };
  const first = await planner.completeGoal(goal.metadata.childGoalIds[0], { artifact, evidence, summary: 'Read the measurement.' });
  assert.equal(first.success, true);
  const next = goal.metadata.childGoalIds[1];
  assert.equal(planner.areDependenciesSatisfied(next), true);
  fs.writeFileSync(artifact, JSON.stringify({ value: 8 }));
  assert.equal(planner.areDependenciesSatisfied(next), false);
  assert.equal(planner.beginExecutionAttempt(next).success, false);
  await planner._reconcileParkedGoals();
  assert.equal(goal.metadata.stagedPlan.reason, 'unverified_child');
  assert.equal(goal.status, 'deferred');
});

test('a generated plan cannot grant itself unrelated write paths', async t => {
  const { planner, parent } = setup(t);
  const goal = parent('unsafe');
  const steps = planner._deterministicDecomposition(goal).slice(0, 2);
  steps[1].allowedWritePaths.push('server');
  planner.brain = { reason: async () => ({ text: JSON.stringify(steps) }) };
  assert.equal((await planner.decomposeGoal(goal.id)).success, false);
  assert.equal(planner.goals.size, 1);
});
