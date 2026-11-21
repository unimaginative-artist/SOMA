import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { GpuTrainingLock } from '../core/training/GpuTrainingLock.js';
import { LARGE_MODEL_LEASE_PATH, acquireLargeModelLease, releaseLargeModelLease, releaseIdleStandardModelLease, withStandardModelResources } from '../core/LargeModelResourceGate.js';
import { inspectRestartResources, isTrainingCommand, withRestartBarrier, releaseRestartBarrier, guardedSupervisorRestart, completeSupervisorRestart } from '../core/RuntimeQuiescence.js';
import { SelfRepairDeployment } from '../core/SelfRepairDeployment.js';
import { deploymentGate } from '../scripts/deploy-agency-repairs.mjs';
import { OllamaAutoTrainer } from '../core/OllamaAutoTrainer.js';
import { ModelResourceGovernor } from '../core/ModelResourceGovernor.js';

const require = createRequire(import.meta.url);
test.beforeEach(async () => { await fs.mkdir(path.dirname(LARGE_MODEL_LEASE_PATH), { recursive: true }); });
test.afterEach(async () => { await fs.unlink(LARGE_MODEL_LEASE_PATH).catch(() => {}); });
const noProcesses = async () => [];
const python = code => execFileSync('python', ['-c', `import sys;sys.path.insert(0,'scripts');${code}`], { encoding: 'utf8', windowsHide: true });

test('ESM and CommonJS share one lock implementation', () => {
    assert.equal(GpuTrainingLock, require('../core/training/GpuTrainingLock.cjs').GpuTrainingLock);
});

test('a live training owner never expires merely because its timestamp is old', async () => {
    const lock = new GpuTrainingLock();
    assert.equal(lock.acquire('training'), true);
    const lease = { ...lock.lease, time: 1, acquiredAt: 1, expiresAt: 2 };
    await fs.writeFile(lock.lockPath, JSON.stringify(lease));
    assert.equal(lock.isLocked(), true);
    assert.equal(new GpuTrainingLock().acquire('competitor'), false);
    assert.equal(lock.release(), true);
});

test('non-owner cannot release a lease; dead-owner recovery is independent of age', async () => {
    const owner = new GpuTrainingLock();
    owner.acquire('owner');
    assert.equal(new GpuTrainingLock().release(), false);
    assert.equal(owner.release({ ...owner.lease, token: 'forged' }), false);
    owner.release();
    await fs.writeFile(owner.lockPath, JSON.stringify({ pid: 2147483647, token: 'dead', time: Date.now() }));
    const next = new GpuTrainingLock();
    assert.equal(next.acquire('new owner'), true);
    next.release();
});

test('malformed or ownerless lease fails closed without deleting evidence', async () => {
    for (const content of ['{', '{}', 'null']) {
        await fs.writeFile(LARGE_MODEL_LEASE_PATH, content);
        assert.equal(new GpuTrainingLock().acquire('not authorized'), false);
        assert.equal(await fs.readFile(LARGE_MODEL_LEASE_PATH, 'utf8'), content);
    }
});

test('an unresolved reclamation guard is not reported as an idle resource', async () => {
    const guard = `${LARGE_MODEL_LEASE_PATH}.reclaim`;
    await fs.mkdir(guard);
    try {
        assert.equal(new GpuTrainingLock().getStatus().locked, true);
        assert.equal((await inspectRestartResources({ inspectProcesses: noProcesses })).safe, false);
    } finally { await fs.rmdir(guard); }
});

test('legacy live training files remain respected during migration', async () => {
    const file = path.join(process.env.SOMA_RESOURCE_ROOT, '.soma/gpu_training.lock');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ pid: process.pid, time: 1 }));
    try { assert.equal(new GpuTrainingLock().acquire('new path'), false); }
    finally { await fs.unlink(file); }
});

test('standard inference waits for ownership and cancellation starts no operation', async () => {
    const lease = await acquireLargeModelLease({ kind: 'training' });
    let ran = false;
    const controller = new AbortController();
    const waiting = withStandardModelResources(() => { ran = true; }, { signal: controller.signal, timeoutMs: 1000 });
    controller.abort(new Error('cancelled fixture'));
    await assert.rejects(waiting, /cancelled fixture/);
    assert.equal(ran, false);
    assert.equal(await releaseLargeModelLease(lease), true);
    await assert.rejects(withStandardModelResources(async () => { throw new Error('provider failed'); }), /provider failed/);
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('trainer uses the same lease, permits its own evaluation, and always clears job state', async () => {
    const trainer = new OllamaAutoTrainer({ enabled: false });
    trainer._appendJobEvent = async () => {};
    const result = await trainer._withTrainingLock('fixture', async () => {
        assert.equal(new GpuTrainingLock().acquire('competing training'), false);
        return withStandardModelResources(async () => 'evaluated under owned lease');
    });
    assert.equal(result, 'evaluated under owned lease');
    assert.equal(trainer.currentJob, null);
    assert.equal(new GpuTrainingLock().isLocked(), false);
    trainer._appendJobEvent = async () => { throw new Error('ledger unavailable'); };
    await assert.rejects(trainer._withTrainingLock('fixture', async () => assert.fail()), /ledger unavailable/);
    assert.equal(trainer.currentJob, null);
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('an admitted provider gets a deadline signal even without caller cancellation', async () => {
    let providerStopped = false;
    await assert.rejects(withStandardModelResources(signal => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { providerStopped = true; reject(signal.reason); }, { once: true });
    }), { timeoutMs: 30 }), /deadline exceeded/);
    assert.equal(providerStopped, true);
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('a provider ignoring cancellation retains ownership until it actually settles', async () => {
    let finish;
    let started;
    const admitted = new Promise(resolve => { started = resolve; });
    const operation = withStandardModelResources(() => new Promise(resolve => {
        finish = resolve;
        started();
    }), { timeoutMs: 20 });
    await admitted;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(new GpuTrainingLock().acquire('cannot overlap cancelled work'), false);
    const rejected = assert.rejects(operation, /deadline exceeded/);
    finish('stopped');
    await rejected;
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('idle reconciliation cannot revoke training, another thread, or active inference', async () => {
    for (const kind of ['training', 'large_model', 'restart']) {
        const lease = await acquireLargeModelLease({ kind });
        assert.equal(await releaseIdleStandardModelLease({ isIdle: () => true }), false);
        assert.equal(new GpuTrainingLock().isLocked(), true);
        await releaseLargeModelLease(lease);
    }
    const lease = await acquireLargeModelLease({ kind: 'inference' });
    assert.equal(await releaseIdleStandardModelLease({ isIdle: () => false }), false);
    let checks = 0;
    assert.equal(await releaseIdleStandardModelLease({ isIdle: () => ++checks === 1 }), false);
    await fs.writeFile(LARGE_MODEL_LEASE_PATH, JSON.stringify({ ...lease, threadId: 999 }));
    assert.equal(await releaseIdleStandardModelLease({ isIdle: () => true }), false);
    await fs.writeFile(LARGE_MODEL_LEASE_PATH, JSON.stringify(lease));
    assert.equal(await releaseIdleStandardModelLease({ isIdle: () => true }), true);
});

test('Python respects the Node lease without importing GPU libraries', () => {
    const lock = new GpuTrainingLock(); lock.acquire('Node fixture');
    try {
        const output = python("\nfrom model_resource_lease import ModelResourceLease\ntry:\n with ModelResourceLease(): print('WRONG')\nexcept RuntimeError: print('BUSY')\nprint('torch' in sys.modules)\n");
        assert.match(output, /BUSY/); assert.match(output, /False/);
    } finally { lock.release(); }
});

test('Python ownership can be read by Node and releases on Python exceptions', () => {
    const output = python("\nfrom model_resource_lease import ModelResourceLease\nimport subprocess,json,os\ntry:\n with ModelResourceLease(kind='training'):\n  out=subprocess.check_output(['node','--input-type=module','-e',\"import {GpuTrainingLock} from './core/training/GpuTrainingLock.js';console.log(new GpuTrainingLock().acquire('competitor'));\"],text=True)\n  print(out.strip())\n  raise ValueError('fixture')\nexcept ValueError: pass\nprint(os.path.exists(os.environ['SOMA_LARGE_MODEL_LEASE_PATH']))\n");
    assert.match(output, /false/); assert.match(output, /False/);
});

test('exiting worker releases only its own thread lease', async () => {
    const locks = require('../core/training/GpuTrainingLock.cjs');
    const moduleUrl = new URL('../core/training/GpuTrainingLock.cjs', import.meta.url).href;
    const worker = new Worker(`const {parentPort}=require('node:worker_threads');
      import(${JSON.stringify(moduleUrl)}).then(({default: locks}) => {
        parentPort.postMessage(locks.gpuTrainingLock.acquire('worker fixture'));
        setInterval(() => {}, 1000);
      });`, { eval: true });
    const id = worker.threadId;
    try {
        const acquired = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
        assert.equal(acquired, true);
        assert.equal(new GpuTrainingLock().acquire('main competitor'), false);
    } finally { await worker.terminate(); }
    assert.equal(locks.releaseExitedWorkerLease(id + 999), false);
    assert.equal(locks.releaseExitedWorkerLease(id), true);
    const main = new GpuTrainingLock(); main.acquire('main fixture');
    assert.equal(locks.releaseExitedWorkerLease(id), false);
    main.release();
});

test('surviving training child keeps a dead parent lease blocked', async () => {
    await fs.writeFile(LARGE_MODEL_LEASE_PATH, JSON.stringify({ pid: 2147483647,
        childPids: [process.pid], token: 'orphan fixture', kind: 'training' }));
    assert.equal(new GpuTrainingLock().acquire('unsafe reclaim'), false);
});

test('expired timestamps cannot revoke a surviving training child after its parent finishes', async () => {
    await fs.writeFile(LARGE_MODEL_LEASE_PATH, JSON.stringify({ pid: 2147483647,
        childPids: [process.pid], ownerFinished: true, token: 'expired orphan fixture',
        kind: 'training', time: 1, acquiredAt: 1, expiresAt: 2 }));
    assert.equal(new GpuTrainingLock().isLocked(), true);
    assert.equal(new GpuTrainingLock().acquire('unsafe expired-child reclaim'), false);
});

test('resource inventory failure releases the lease in both heavy-model paths', async () => {
    const governor = new ModelResourceGovernor();
    governor._inventory = async () => { throw new Error('inventory unavailable'); };
    governor._stop = async () => {};
    governor._restoreOptionalGpuServices = async () => {};
    for (const run of ['withLargeModel', 'withExclusiveCouncil']) {
        await assert.rejects(governor[run](async () => assert.fail('No model may run')), /inventory unavailable/);
        assert.equal(new GpuTrainingLock().isLocked(), false);
    }
});

test('restart inspection blocks training, unknown process state, and pending conversation delivery', async () => {
    assert.equal((await inspectRestartResources({ inspectProcesses: noProcesses })).safe, true);
    assert.equal((await inspectRestartResources({ inspectProcesses: async () => ['fixture'] })).safe, false);
    assert.equal((await inspectRestartResources({ inspectProcesses: async () => { throw new Error('denied'); } })).safe, false);
    assert.equal((await inspectRestartResources({ system: { discordArbiter: { conversationJobs: { pending: () => [{}] } } }, inspectProcesses: noProcesses })).safe, false);
    assert.equal(isTrainingCommand('python.exe "C:\\SOMA\\scripts\\train_style_lora.py" --max_train_steps 800'), true);
    assert.equal(isTrainingCommand('python.exe unrelated.py'), false);
});

test('automatic deployment never contacts supervisor when resource inspection is blocked', async () => {
    const deployment = new SelfRepairDeployment({ system: {}, governance: {},
        inspectResources: async () => ({ safe: false, reasons: ['training_process_active'] }),
        fetchImpl: () => assert.fail('No restart or ping permitted') });
    await assert.rejects(deployment.request({}), /training_process_active/);
    assert.equal(deployment.pendingShutdown, false);
});

test('operator deployment rejects unknown, stale, busy, or future-dated resource snapshots', () => {
    const healthy = { asi: { kernel: { busy: false }, selfEvolution: { active: [] } },
        executor: { success: true, executing: false }, discord: { conversationJobs: { pending: 0 } } };
    assert.equal(deploymentGate(healthy), false);
    for (const resources of [{ version: 1, safe: false, checkedAt: Date.now() },
        { version: 1, safe: true, checkedAt: Date.now() - 20000 },
        { version: 1, safe: true, checkedAt: Date.now() + 20000 }]) {
        assert.equal(deploymentGate({ ...healthy, resources }), false);
    }
    assert.equal(deploymentGate({ ...healthy, resources: { version: 1, safe: true, checkedAt: Date.now() } }), true);
});

const inspectIdle = options => inspectRestartResources({ ...options, inspectProcesses: noProcesses });

test('restart admission barrier prevents new model work and releases on operation failure', async () => {
    await assert.rejects(withRestartBarrier(async () => {
        assert.equal(new GpuTrainingLock().acquire('late training'), false);
        throw new Error('restart transport failed');
    }, { inspectResources: inspectIdle }), /restart transport failed/);
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('a changed resource snapshot after barrier acquisition aborts restart and releases ownership', async () => {
    let inspections = 0;
    await assert.rejects(withRestartBarrier(() => assert.fail('No restart permitted'), {
        inspectResources: async () => ({ safe: ++inspections === 1, reasons: ['new pending conversation'] })
    }), /admission changed/);
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('acknowledged automatic restart retains its admission barrier until cleanup', async () => {
    const result = await withRestartBarrier(async () => 'acknowledged', { inspectResources: inspectIdle, retain: true });
    try {
        assert.equal(result.value, 'acknowledged');
        assert.equal(new GpuTrainingLock().acquire('late inference'), false);
    } finally { releaseRestartBarrier(result.lease); }
    assert.equal(new GpuTrainingLock().isLocked(), false);
});

test('operator restart wrapper releases rejected requests and guards accepted requests', async () => {
    await assert.rejects(guardedSupervisorRestart('fixture', {}, { inspectResources: inspectIdle,
        fetchImpl: async () => ({ ok: false, status: 503 }) }), /HTTP 503/);
    assert.equal(new GpuTrainingLock().isLocked(), false);
    await guardedSupervisorRestart('fixture', {}, { inspectResources: inspectIdle,
        fetchImpl: async () => { assert.equal(new GpuTrainingLock().acquire('late training'), false); return { ok: true }; } });
    const lease = JSON.parse(await fs.readFile(LARGE_MODEL_LEASE_PATH, 'utf8'));
    releaseRestartBarrier(lease);
});

test('sequential operator restarts release the earlier barrier only after replacement readiness', async () => {
    for (const target of ['max', 'soma']) {
        const response = await guardedSupervisorRestart(target, {}, { inspectResources: inspectIdle,
            fetchImpl: async () => ({ ok: true }) });
        assert.equal(new GpuTrainingLock().acquire('late model work'), false);
        assert.equal(completeSupervisorRestart(response), true);
        assert.equal(new GpuTrainingLock().isLocked(), false);
    }
});
