import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { HeartbeatChecklistRunner as EsmRunner } from '../core/autonomy/HeartbeatChecklistRunner.js';
import { heartbeatWake as esmWake } from '../core/autonomy/HeartbeatWake.js';
const require = createRequire(import.meta.url);
const { HeartbeatChecklistRunner: CjsRunner } = require('../core/autonomy/HeartbeatChecklistRunner.cjs');
const { heartbeatWake: cjsWake } = require('../core/autonomy/HeartbeatWake.cjs');

for (const [name, Runner, wake] of [['ESM', EsmRunner, esmWake], ['CJS production', CjsRunner, cjsWake]]) {
  test(`${name}: empty execution wake never invents a completed task`, async () => {
    wake.drainPendingEvents();
    const runner = new Runner({ brain: { reason() { assert.fail('No event exists to summarize'); } } });
    const result = await runner.runHeartbeatOnce({ reason: 'exec-event' });
    assert.equal(result.reason, 'no-execution-events');
    assert.equal(result.silent, true);
  });

  for (const status of ['observed', 'delegated', 'failed', 'awaiting_verification']) {
    test(`${name}: ${status} receipts do not become user-facing repair claims`, async () => {
      wake.drainPendingEvents();
      const runner = new Runner({
        brain: { reason() { assert.fail('Receipts must bypass model narration'); } },
        system: { ws: { broadcast() { assert.fail('Unverified completion announced'); } } },
        logger: { log() {}, error() {} }
      });
      wake.pushSystemEvent({
        type: 'steve.task.result', description: 'Analyze LogAnalyzer', status,
        response: '33% redundant operations; simulation validated a 200ms spike',
        actions: [{ cmd: 'node --version', stdout: 'v22.0.0', success: true }]
      });
      const result = await runner.runHeartbeatOnce({ reason: 'interval' });
      assert.equal(result.outcome, 'execution-recorded');
      assert.equal(result.silent, true);
      assert.equal(wake.peekPendingEvents().length, 0);
    });
  }

  test(`${name}: legacy commentary is not execution evidence`, async () => {
    const runner = new Runner({ brain: { reason() { assert.fail('Untrusted prose sent to brain'); } }, logger: { log() {} } });
    wake.pushSystemEvent('Steve completed a validated simulation of LogAnalyzer.');
    const result = await runner.runHeartbeatOnce({ reason: 'exec-event' });
    assert.equal(result.silent, true);
  });

  test(`${name}: structured receipts survive the wake interface`, async () => {
    wake.clearWakeHandler();
    await wake.requestHeartbeatNow({ source: 'SteveArbiter', details: { type: 'steve.task.result', status: 'delegated', goalId: 'g1' } });
    const receipt = JSON.parse(wake.drainPendingEvents()[0]);
    assert.equal(receipt.goalId, 'g1');
    assert.equal(receipt.source, 'SteveArbiter');
  });
}
