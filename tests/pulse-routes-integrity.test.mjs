import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import createPulseRoutes from '../server/routes/pulseRoutes.js';
import { isGuardedPath } from '../server/loaders/localOnlyGuard.js';

async function withPulse(context, callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/pulse', createPulseRoutes(context));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('Pulse workflow execution queues a real goal instead of returning a demo success', async () => {
  let captured = null;
  await withPulse({
    pulseArbiter: {},
    goalPlanner: {
      async createGoal(goal) {
        captured = goal;
        return { success: true, goalId: 'pulse-goal-1' };
      }
    }
  }, async base => {
    const response = await fetch(`${base}/api/pulse/workflow/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Repair the runtime', steps: [{ title: 'Run tests' }] })
    });
    const body = await response.json();
    assert.equal(response.status, 202);
    assert.equal(body.status, 'queued');
    assert.equal(body.goalId, 'pulse-goal-1');
    assert.equal(captured.metadata.source, 'pulse_workflow');
    assert.deepEqual(captured.successCriteria, ['Run tests']);
  });
});

test('Pulse workflow execution fails honestly when GoalPlanner is offline', async () => {
  await withPulse({ pulseArbiter: {} }, async base => {
    const response = await fetch(`${base}/api/pulse/workflow/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Repair the runtime', steps: [{ title: 'Run tests' }] })
    });
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.success, false);
  });
});

test('Pulse task HTTP path returns queued then persisted receipt rather than a model answer', async () => {
  let input;
  const receipt = { id: 'pulse-test-1', status: 'queued', phase: 'queued', instruction: 'Fix a test' };
  await withPulse({ pulseTaskService: {
    async submit(value) { input = value; return receipt; },
    async list() { return [receipt]; },
    async get(id) { return id === receipt.id ? { ...receipt, status: 'verified', checks: [{ code: 0 }] } : null; },
  } }, async base => {
    const admitted = await fetch(`${base}/api/pulse/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instruction: 'Fix a test', files: ['tests/example.test.mjs'] }) });
    assert.equal(admitted.status, 202);
    assert.equal((await admitted.json()).task.status, 'queued');
    assert.deepEqual(input.files, ['tests/example.test.mjs']);
    const listed = await (await fetch(`${base}/api/pulse/tasks`)).json();
    assert.equal(listed.tasks[0].id, receipt.id);
    const loaded = await (await fetch(`${base}/api/pulse/tasks/${receipt.id}`)).json();
    assert.equal(loaded.task.status, 'verified');
    assert.equal(loaded.task.checks[0].code, 0);
  });
});

test('Pulse rejects the legacy direct agent write route', async () => {
  await withPulse({}, async base => {
    const response = await fetch(`${base}/api/pulse/arbiter/modify-code`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filepath: 'core/example.js', request: 'danger' }) });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).success, false);
  });
});

test('Pulse task and schedule routes require the local or operator boundary', () => {
  for (const route of ['/api/pulse/tasks', '/api/pulse/tasks/pulse-123/apply', '/api/pulse/task-schedules']) {
    assert.equal(isGuardedPath(route), true, route);
  }
});
