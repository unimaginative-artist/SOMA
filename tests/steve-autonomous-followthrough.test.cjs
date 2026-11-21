const test = require('node:test');
const assert = require('node:assert/strict');
const SteveArbiter = require('../arbiters/SteveArbiter.cjs');
const { heartbeatWake } = require('../core/autonomy/HeartbeatWake.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkGovernor } = require('../core/WorkGovernor.cjs');
const { AutonomousMissionDirector } = require('../core/AutonomousMissionDirector.cjs');

function fixture(planner) {
  const events = [];
  const steve = new SteveArbiter({ publish: (topic, data) => events.push({ topic, data }) }, {});
  steve.goalEngine = planner || null;
  steve.logger = { info() {}, warn() {}, error() {} };
  steve.learningPipeline = null;
  steve._callLocal = async () => { throw new Error('Repair should use the engineering executor'); };
  return { steve, events };
}

test('repair requests become verified engineering contracts, not local opinions', async () => {
  let request;
  const { steve, events } = fixture({
    async createGoal(data, source) {
      request = { data, source };
      return { success: true, goal: { id: 'repair-goal' } };
    }
  });
  const result = await steve._executeAutonomousTask({ id: 'task-1', description: 'Fix core/LogAnalyzer.js latency', priority: 7 });
  assert.equal(result.status, 'delegated');
  assert.equal(result.goalId, 'repair-goal');
  assert.equal(result.success, false);
  assert.equal(steve._stats.tasksCompleted, 0);
  assert.equal(request.data.priority, 70);
  assert.equal(request.source, 'steve_arbiter');
  assert.equal(request.data.verification.requiresCodeChange, true);
  assert.equal(request.data.verification.requiresExecutableProof, true);
  assert.match(request.data.description, /Locate and read the actual implementation/);
  assert.equal(events[0].topic, 'steve.task.delegated');
  assert.equal(steve._isWorking, false);
});

test('planner rejection is a blocker rather than a claimed successful dispatch', async () => {
  const { steve, events } = fixture({ async createGoal() { return { success: false, error: 'Queue full' }; } });
  const result = await steve._executeAutonomousTask({ id: 'task-2', description: 'Refactor the parser' });
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'Queue full');
  assert.equal(result.goalId, undefined);
  assert.equal(steve._stats.tasksCompleted, 0);
  assert.equal(steve._stats.tasksFailed, 1);
  assert.equal(events[0].topic, 'steve.task.blocked');
});

test('an existing delegated repair is reused rather than recursively recreated', async () => {
  const task = { id: 'task-3', description: 'Repair parser failure' };
  const { steve } = fixture({
    goals: new Map([['existing', { id: 'existing', status: 'active', metadata: { steveTaskDescription: task.description } }]]),
    async createGoal() { assert.fail('Duplicate repair goal'); }
  });
  const result = await steve._executeAutonomousTask(task);
  assert.equal(result.goalId, 'existing');
});

test('a successful inspection still hands a discovered repair to the executor', async () => {
  let request;
  const { steve } = fixture({
    async createGoal(data) { request = data; return { success: true, goal: { id: 'followup' } }; }
  });
  steve._callLocal = async () => JSON.stringify({
    response: 'Recommend a refactor after inspecting the runtime', actions: ['node --version'], updatedFiles: []
  });
  const result = await steve._executeAutonomousTask({ id: 'task-4', description: 'Inspect runtime version' });
  assert.equal(result.status, 'delegated');
  assert.equal(result.actions[0].success, true);
  assert.match(request.description, /node --version/);
  assert.doesNotMatch(request.description, /Recommend a refactor/);
  assert.equal(steve._stats.tasksCompleted, 0);
});

test('unsupported prose and blocked proposed writes never count as completed repairs', async () => {
  const { steve, events } = fixture();
  steve._callLocal = async () => JSON.stringify({
    response: 'Simulation validated a 200 millisecond improvement from removing KEVIN', actions: [], updatedFiles: []
  });
  let result = await steve._executeAutonomousTask({ id: 'task-5', description: 'Analyze sensor pipeline' });
  assert.equal(result.status, 'analysis_only');
  assert.equal(result.success, false);
  assert.equal(steve._stats.tasksCompleted, 0);
  steve._callLocal = async () => JSON.stringify({ response: 'Updated it', actions: [], updatedFiles: [{ path: 'server/never-write-this.js', content: 'bad' }] });
  result = await steve._executeAutonomousTask({ id: 'task-6', description: 'Inspect core/example.js' });
  assert.equal(result.status, 'failed');
  assert.equal(result.actions[0].blocked, true);
  assert.equal(result.success, false);
  assert.equal(events.some(event => event.topic === 'steve.task.complete'), false);
});

test('Steve does not pull engineering goals back out of the engineering lane', async () => {
  const { steve } = fixture({ getActiveGoals: () => ({ goals: [{ id: 'g', title: 'Repair parser', status: 'active', category: 'engineering' }] }) });
  assert.equal(await steve._checkGoalEngine(), false);
});

test('curiosity only schedules a real file supplied in the repository context', async () => {
  const { steve } = fixture();
  const queued = [];
  steve.addTask = task => queued.push(task);
  steve._callLocal = async () => JSON.stringify({ task: 'Optimize cooling hardware', targetPath: 'core/imaginary.js' });
  await steve._generateCuriosityTask();
  assert.equal(queued.length, 0);
  steve._callLocal = async prompt => {
    const targets = JSON.parse(prompt.match(/^Targets: (.+)$/m)[1]);
    return JSON.stringify({ task: `Inspect ${targets[0]} error handling`, targetPath: targets[0], type: 'code' });
  };
  await steve._generateCuriosityTask();
  assert.equal(queued.length, 1);
  assert.ok(fs.existsSync(queued[0].targetPaths[0]));
});

for (const occupied of [false, true]) {
  test(`real mission director ${occupied ? 'queues repair while another mission runs' : 'admits repair through the standing charter'}`, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steve-admission-'));
    try {
      const governor = new WorkGovernor({ dataDir });
      const planner = {
        goals: new Map(), activeGoals: new Set(), workGovernor: governor, isTradingGoal: () => false,
        async createGoal(data, source) {
          assert.equal(governor.decide(data, source).admitted, true);
          const goal = { ...data, id: 'admitted-repair', status: 'pending' };
          this.goals.set(goal.id, goal);
          this.activeGoals.add(goal.id);
          return { success: true, goal };
        }
      };
      if (occupied) {
        planner.goals.set('busy', { id: 'busy', title: 'Existing mission', status: 'active', category: 'research', metadata: {} });
        planner.activeGoals.add('busy');
      }
      planner.missionDirector = new AutonomousMissionDirector({ planner, governor, dataDir, logger: { info() {} } });
      planner.missionDirector.initialize();
      const { steve } = fixture(planner);
      const task = { id: 'task-real', description: 'Fix error handling in core/MessageBroker.js', priority: 8 };
      const result = await steve._executeAutonomousTask(task);
      assert.equal(result.status, occupied ? 'queued' : 'delegated');
      assert.equal(result.success, false);
      if (occupied) {
        assert.equal(governor.getProposal(result.proposalId).status, 'proposed');
        assert.equal(result.reason, 'autonomous_execution_slot_occupied');
      } else {
        const goal = planner.goals.get(result.goalId);
        assert.equal(goal.metadata.requiresCodeChange, true);
        assert.equal(goal.metadata.requiresExecutableProof, true);
        assert.ok(goal.allowedTools.includes('run_tests'));
        const repeated = await steve._executeAutonomousTask({ ...task, id: 'repeat' });
        assert.equal(repeated.goalId, result.goalId);
        assert.equal(governor.proposals.length, 1);
      }
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });
}

test.after(() => { heartbeatWake.drainPendingEvents(); });
