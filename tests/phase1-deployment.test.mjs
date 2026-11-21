import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PHASE1_VERSION, MEMORY_STARTUP_VERSION, phase1ReadinessFailures, assertPhase1Verification, assertLocalConversation } from '../core/Phase1DeploymentAcceptance.js';
import provingGroundContract from '../core/ProvingGroundContract.cjs';

const ready = () => ({ success: true, training: { version: PHASE1_VERSION, identitiesDistinct: true,
    trainer: { constructed: true, aliasConsistent: true, reviewerReady: true, promotionReady: true },
    distillation: { constructed: true }, modelManager: { constructed: true } } });

test('deployment accepts initialized independent roles but not just API liveness', () => {
    assert.deepEqual(phase1ReadinessFailures(ready()), []);
    assert.ok(phase1ReadinessFailures({ success: true }).length);
    for (const key of ['aliasConsistent', 'reviewerReady', 'promotionReady']) {
        const state = ready(); state.training.trainer[key] = false;
        assert.ok(phase1ReadinessFailures(state).length);
    }
    const duplicated = ready(); duplicated.training.identitiesDistinct = false;
    assert.ok(phase1ReadinessFailures(duplicated).length);
});

test('a boundary deployment requires its loaded executor marker, not an older healthy runtime', () => {
    assert.ok(phase1ReadinessFailures(ready(), { taskBoundaries: true }).includes('loaded_task_boundary_version_missing'));
    const state = { ...ready(), execution: { taskBoundaryVersion: provingGroundContract.TASK_BOUNDARY_VERSION } };
    assert.deepEqual(phase1ReadinessFailures(state, { taskBoundaries: true }), []);
    state.execution.taskBoundaryVersion = 'old';
    assert.ok(phase1ReadinessFailures(state, { taskBoundaries: true }).length);
});

test('the reload gate requires both live and operator resource evidence and holds on API timeouts', async () => {
    const { readPhase1DeploymentGate } = await import('../scripts/deploy-phase1.mjs');
    const safe = () => ({ version: 1, safe: true, reasons: [], checkedAt: Date.now() });
    const routes = { '/api/asi/status': { kernel: { busy: false }, selfEvolution: { active: [] } },
        '/api/soma/goals/executor/status': { success: true, executing: false },
        '/api/social/discord/bot/status': { conversationJobs: { pending: 0 } },
        '/api/soma/runtime/readiness': { resources: safe() } };
    const dependencies = { getApi: async route => routes[route], inspectResources: async () => safe() };
    assert.equal((await readPhase1DeploymentGate(dependencies)).idle, true);
    routes['/api/soma/runtime/readiness'].resources = { ...safe(), safe: false, reasons: ['inference_jobs_pending'] };
    assert.equal((await readPhase1DeploymentGate(dependencies)).idle, false);
    routes['/api/soma/runtime/readiness'].resources = safe();
    assert.equal((await readPhase1DeploymentGate({ ...dependencies, inspectResources: async () => ({ ...safe(), safe: false }) })).idle, false);
    const unavailable = await readPhase1DeploymentGate({ ...dependencies, getApi: async () => { throw new Error('timeout'); } });
    assert.equal(unavailable.idle, false);
    assert.ok(unavailable.resourceReasons.includes('runtime_snapshot_unavailable'));
});

test('a memory reload requires initialized lightweight memory and an open persistent store', () => {
    const state = { ...ready(), memory: { version: MEMORY_STARTUP_VERSION,
        lightweightRequested: true, embedderLoaded: false, rerankerLoaded: false, coldStorageOnline: true } };
    assert.deepEqual(phase1ReadinessFailures(state, { memoryStartup: true }), []);
    assert.ok(phase1ReadinessFailures(ready(), { memoryStartup: true }).length);
    for (const patch of [{ version: 'old' }, { lightweightRequested: false },
        { embedderLoaded: true }, { rerankerLoaded: true }, { coldStorageOnline: false }]) {
        assert.ok(phase1ReadinessFailures({ ...state, memory: { ...state.memory, ...patch } }, { memoryStartup: true }).length);
    }
});

test('deployment rejects partial test receipts, edited source, failed tests, and old versions', () => {
    const hashes = { file: 'hash' };
    const receipt = { kind: 'phase1_ownership_resources_verification', version: PHASE1_VERSION,
        truth: 'TRUE', failed: 0, passed: 2, skipped: 0, tests: 2, exitCode: 0,
        sourceUnchanged: true, sourceHashes: hashes, testFiles: ['a', 'b'] };
    assert.doesNotThrow(() => assertPhase1Verification(receipt, hashes, ['a', 'b']));
    for (const patch of [{ testFiles: ['a'] }, { failed: 1 }, { version: 'old' }, { sourceUnchanged: false },
        { sourceHashes: { file: 'edited' } }, { passed: 0 }]) {
        assert.throws(() => assertPhase1Verification({ ...receipt, ...patch }, hashes, ['a', 'b']));
    }
});

test('live conversation requires a real local reply plus actual durable endpoint evidence', () => {
    const response = { success: true, message: 'Hello Owner.', metadata: { provider: 'local' } };
    const transaction = { classification: { lane: 'inference' },
        decision: { result: { provider: 'local', endpoint: 'http://127.0.0.1:11435' } }, observed: { toolsUsed: [] } };
    assert.doesNotThrow(() => assertLocalConversation(response, transaction));
    assert.throws(() => assertLocalConversation({ ...response, metadata: { provider: 'local', degraded: true } }, transaction));
    assert.throws(() => assertLocalConversation(response, null));
    assert.throws(() => assertLocalConversation(response, { ...transaction, observed: { toolsUsed: ['write_file'] } }));
    assert.throws(() => assertLocalConversation(response, { ...transaction, decision: { result: { provider: 'local', endpoint: 'http://127.0.0.1:11434' } } }));
});

test('deployment and verification modules are safe to import without starting work', async () => {
    await import('../scripts/deploy-phase1.mjs');
    await import('../scripts/probe-phase1-live.mjs');
    const module = await import('../scripts/verify-phase1.mjs');
    assert.equal(typeof module.phase1Hashes, 'function');
});

test('a lost supervisor acknowledgement is uncertain, not a claim that no restart was issued', async () => {
    const { requestPhase1Restart } = await import('../scripts/deploy-phase1.mjs');
    const report = { restartIssued: false };
    let attempts = 0;
    const response = await requestPhase1Restart(report, { inspectResources: async () => ({ safe: true }),
        fetchImpl: async () => { attempts++; throw new Error('reply timed out'); } });
    assert.equal(response, null);
    assert.equal(report.restartIssued, null);
    assert.equal(report.restartAcknowledgement, 'UNCERTAIN');
    assert.ok(report.restartRequestAttemptedAt);
    assert.equal(attempts, 1);
});

test('a restart denied before network dispatch is not recorded as attempted', async () => {
    const { requestPhase1Restart } = await import('../scripts/deploy-phase1.mjs');
    const report = { restartIssued: false };
    await assert.rejects(requestPhase1Restart(report, { inspectResources: async () => ({ safe: false, reasons: ['training'] }),
        fetchImpl: async () => assert.fail('No network request permitted') }), /training/);
    assert.equal(report.restartIssued, false);
    assert.equal(report.restartRequestAttemptedAt, undefined);
});

test('foreground live probe may queue behind inference, but never training, unknown state, or a restart', async () => {
    const { liveProbeAdmission } = await import('../scripts/probe-phase1-live.mjs');
    const busy = { version: 1, safe: false, reasons: ['model_resources_busy', 'brain_requests_pending'] };
    assert.equal(liveProbeAdmission(busy, busy, { available: false, reason: 'inference_resource_busy' }), true);
    for (const reason of ['training_resource_busy', 'large_model_resource_busy']) {
        assert.equal(liveProbeAdmission(busy, busy, { available: false, reason }), false);
    }
    assert.equal(liveProbeAdmission(busy, { ...busy, reasons: ['training_process_active'] }, { available: true }), false);
    assert.equal(liveProbeAdmission(busy, {}, { available: true }), false);
});
