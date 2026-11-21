const test = require('node:test');
const assert = require('node:assert/strict');
const Hub = require('../arbiters/AGIIntegrationHub.cjs');
const Orchestrator = require('../arbiters/ASIOrchestrator.cjs');
const { AGISystemIntegration } = require('../core/AGI-Integration.cjs');
const broker = require('../core/MessageBroker.cjs');

test('activity can saturate in either implementation without measuring intelligence', () => {
  for (const [instance, field, report] of [
    [new Hub({name:'test-hub'}),'agiMetrics', h => h.getAGIMetrics().metrics],
    [new AGISystemIntegration(),'metrics', h => h.getMetrics()]
  ]) {
    instance[field].planningCycles = 10000;
    instance.updateActivityIndex();
    const metrics = report(instance);
    assert.equal(metrics.activityIndex, 10);
    assert.equal(metrics.intelligenceScore, null);
    assert.equal(metrics.intelligenceScoreStatus, 'not_measured');
  }
});
test('completed tasks do not imply optimizations, dispatch or worker updates', async t => {
  const o = new Orchestrator({name:'test-orchestrator'});
  o.systems.selfModification.arbiter = true;
  const calls = t.mock.method(broker,'sendMessage', async () => ({status:{metrics:{tasksCompleted:17}}}));
  await o.monitorASI();
  const r = o.getPerformanceReport();
  assert.equal(r.asi.monitoringCycles,1);
  assert.equal(r.performance.engineeringTasksCompleted,17);
  assert.equal(r.performance.codeOptimizations,null);
  assert.deepEqual(await o.propagateOptimizations(),{success:false,status:'not_implemented',workersUpdated:0});
  assert.deepEqual(calls.mock.calls.map(c=>c.arguments[0].type), ['status_check']);
  calls.mock.mockImplementation(async () => {throw Error('offline');});
  await o.monitorASI();
  assert.equal(o.getPerformanceReport().performance.engineeringTasksCompleted,null);
  o.metaLearner = {runOptimizationCycle:async () => ({transfers:[]})};
  assert.equal((await o.optimizeASI()).optimizations[0].status,'request_failed');
  calls.mock.mockImplementation(async () => false);
  assert.equal((await o.optimizeASI()).optimizations[0].status,'request_unconfirmed');
});
