import fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { threadId } from 'node:worker_threads';
import resourceLocks from './training/GpuTrainingLock.cjs';

export const LARGE_MODEL_LEASE_PATH = resourceLocks.RESOURCE_LEASE_PATH;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const leaseContext = new AsyncLocalStorage();

export function registerModelResourceChild(pid) {
    return resourceLocks.registerResourceChild(leaseContext.getStore()?.token, pid);
}

export function withLargeModelLeaseAccess(lease, operation) {
    if (!lease?.token) throw new TypeError('A valid resource lease is required');
    return leaseContext.run({ token: lease.token }, operation);
}

export async function readLargeModelLease() {
    try { return JSON.parse(await fs.readFile(LARGE_MODEL_LEASE_PATH, 'utf8')); } catch { return null; }
}

// Read-only availability for interactive callers that cannot wait minutes.
// Never expose the owner, PID or authorization token to a public conversation.
export async function standardModelResourceAvailability() {
    const lease = await readLargeModelLease();
    const owned = lease?.token && !lease.ownerFinished && !lease.ownerThreadExited && leaseContext.getStore()?.token === lease.token;
    const status = resourceLocks.gpuTrainingLock.getStatus();
    const held = status.locked && !owned;
    const reason = status.kind === 'training' ? 'training_resource_busy'
        : status.kind === 'inference' ? 'inference_resource_busy' : 'large_model_resource_busy';
    return { available: !held, reason: held ? reason : null };
}

export async function acquireLargeModelLease({ owner = 'soma', kind = 'large_model', ttlMs = 10 * 60_000 } = {}) {
    const lock = new resourceLocks.GpuTrainingLock();
    if (!lock.acquire(owner, { kind, ttlMs })) {
        throw Object.assign(new Error('Model resources are leased by another operation'), { code: 'MODEL_RESOURCE_BUSY' });
    }
    return lock.lease;
}

export async function releaseLargeModelLease(lease) {
    return new resourceLocks.GpuTrainingLock().release(lease);
}

export async function releaseIdleStandardModelLease({ isIdle } = {}) {
    if (typeof isIdle !== 'function' || isIdle() !== true) return false;
    const lease = await readLargeModelLease();
    if (lease?.kind !== 'inference' || lease.pid !== process.pid || lease.threadId !== threadId) return false;
    // Recheck after the async read. Age alone never authorizes reclamation.
    if (isIdle() !== true) return false;
    return releaseLargeModelLease(lease);
}

export async function waitForStandardModelResources({ timeoutMs = 5 * 60_000, signal = null } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (signal?.aborted) throw signal.reason || new Error('Model-resource wait aborted');
        if ((await standardModelResourceAvailability()).available) return;
        await delay(500);
    }
    throw new Error('Timed out waiting for the large-model resource lease');
}

export async function withStandardModelResources(operation, { signal = null, timeoutMs = 30_000 } = {}) {
    const budgetMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000;
    const deadline = Date.now() + budgetMs;
    const controller = new AbortController();
    const timeoutError = Object.assign(new Error('Model resource operation deadline exceeded'), { code: 'MODEL_RESOURCE_TIMEOUT' });
    const timer = setTimeout(() => controller.abort(timeoutError), budgetMs);
    const forwardAbort = () => controller.abort(signal.reason || new Error('Model-resource wait aborted'));
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    const operationSignal = controller.signal;
    const run = async () => {
        if (operationSignal.aborted) throw operationSignal.reason;
        const result = await operation(operationSignal);
        if (operationSignal.aborted) throw operationSignal.reason;
        return result;
    };
    try {
        if (operationSignal.aborted) throw operationSignal.reason;
        const current = await readLargeModelLease();
        if (operationSignal.aborted) throw operationSignal.reason;
        if (current?.token && !current.ownerFinished && !current.ownerThreadExited && leaseContext.getStore()?.token === current.token) return await run();
        while (Date.now() < deadline) {
            if (operationSignal.aborted) throw operationSignal.reason;
            let lease;
            try { lease = await acquireLargeModelLease({ owner: 'SOMA inference', kind: 'inference', ttlMs: budgetMs }); }
            catch (error) { if (error.code !== 'MODEL_RESOURCE_BUSY') throw error; }
            if (lease) {
                try { return await withLargeModelLeaseAccess(lease, run); }
                finally { await releaseLargeModelLease(lease); }
            }
            await delay(Math.min(50, Math.max(1, deadline - Date.now())));
        }
        throw Object.assign(new Error('Timed out waiting for model resources'), { code: 'MODEL_RESOURCE_BUSY' });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
    }
}
