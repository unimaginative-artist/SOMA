import test from 'node:test';
import assert from 'node:assert/strict';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const AutonomousHeartbeat = require('../server/services/AutonomousHeartbeat.cjs');

test('optional memory recall cannot hold the RSI execution slot indefinitely', async () => {
    const executor = Object.create(SomaAgenticExecutor.prototype);
    executor.memory = { recall: () => new Promise(() => {}) };
    const started = Date.now();
    assert.deepEqual(await executor._recallMemories('bounded research goal', { timeoutMs: 20 }), []);
    assert.ok(Date.now() - started < 1000);
    executor.memory = { recall: async () => [{ content: 'Useful prior evidence', similarity: 0.8 }] };
    assert.deepEqual(await executor._recallMemories('bounded research goal', { timeoutMs: 20 }), ['Useful prior evidence']);
});

test('late optional memory results cannot inject constraints after timeout', async () => {
    const executor = Object.create(SomaAgenticExecutor.prototype);
    let resolveRecall, derived = 0;
    executor.memory = { recall: () => new Promise(resolve => { resolveRecall = resolve; }),
        externalRetriever: { behaviorGate: { deriveConstraints: () => { derived++; return ['late']; } } } };
    assert.deepEqual(await executor._recallMemories('bounded task', { timeoutMs: 10 }), []);
    resolveRecall({ results: [{ content: 'Late context' }] });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(derived, 0);
    assert.deepEqual(executor._activeMemoryConstraints, []);
});

test('heartbeat optional recall cannot prevent a human goal reaching the executor', async () => {
    const goal = { id: 'bounded-memory-heartbeat', title: 'Read a bounded fixture', category: 'engineering',
        status: 'active', priority: 90, createdAt: Date.now(), metadata: { source: 'user' }, metrics: { progress: 0 } };
    const heartbeat = new AutonomousHeartbeat({ goalPlanner: { goals: new Map([[goal.id, goal]]), activeGoals: new Set([goal.id]) },
        mnemonicArbiter: { recall: () => new Promise(() => {}) } }, { memoryRecallTimeoutMs: 10 });
    const started = Date.now();
    const task = await heartbeat._pollForTask();
    assert.equal(task.context.goalId, goal.id);
    assert.ok(Date.now() - started < 1000);
});
