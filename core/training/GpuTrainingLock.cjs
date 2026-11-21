/**
 * GpuTrainingLock.cjs
 * 
 * Shared process-owned resource lease; ESM, CommonJS, and Python use one file.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { threadId, isMainThread } = require('node:worker_threads');

const root = process.env.SOMA_RESOURCE_ROOT || process.cwd();
const RESOURCE_LEASE_PATH = path.resolve(process.env.SOMA_LARGE_MODEL_LEASE_PATH || path.join(root, 'data/large-model-lease.json'));
const LEGACY_PATHS = ['.soma/gpu_training.lock', 'server/.soma/trainer.lock'].map(file => path.resolve(root, file));

function inspectLease(file, maxStaleMs = 3600000) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const now = Date.now();
    const expired = (Number.isFinite(Number(data.expiresAt)) && now > Number(data.expiresAt))
      || (Number.isFinite(Number(data.time)) && (now - Number(data.time)) > maxStaleMs);
    // Expiry is diagnostic; it cannot revoke a live owner or surviving child.
    const alive = (!data.ownerThreadExited && !data.ownerFinished && processAlive(data.pid))
      || (data.childPids || []).some(processAlive);
    return { exists: true, held: alive, data, expired };
  } catch (error) {
    // An incomplete write, malformed lease, or denied inspection is not idle.
    return { exists: error.code !== 'ENOENT', held: error.code !== 'ENOENT', data: null, expired: false };
  }
}

function processAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return true;
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

class GpuTrainingLock {
  constructor(lockPath = RESOURCE_LEASE_PATH, maxStaleMs = 3600000) {
    this.lockPath = path.resolve(lockPath);
    this.maxStaleMs = maxStaleMs;
    this.legacyPaths = this.lockPath === RESOURCE_LEASE_PATH ? LEGACY_PATHS : [];
    this.lease = null;
  }

  _blocker(ownedLease = null) {
    return [this.lockPath, ...this.legacyPaths].map(f => inspectLease(f, this.maxStaleMs)).find(item => item.held &&
      !(ownedLease?.token && item.data?.token === ownedLease.token && item.data?.pid === process.pid));
  }

  isLocked(ownedLease = null) { return Boolean(this._blocker(ownedLease)) || fs.existsSync(`${this.lockPath}.reclaim`); }

  acquire(owner = 'autonomous_trainer', { kind = 'training', ttlMs = this.maxStaleMs } = {}) {
    if (this.isLocked()) return false;
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    const guard = `${this.lockPath}.reclaim`;
    let guarded = false;
    try {
      fs.mkdirSync(guard);
      guarded = true;
      if (this._blocker()) return false;
      const prior = inspectLease(this.lockPath);
      if (prior.exists) fs.unlinkSync(this.lockPath);
      const now = Date.now();
      const lease = { owner, kind, pid: process.pid, threadId, token: randomUUID(), time: now,
        acquiredAt: now, expiresAt: now + ttlMs };
      fs.writeFileSync(this.lockPath, JSON.stringify(lease), { flag: 'wx' });
      this.lease = lease;
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    } finally {
      if (guarded) fs.rmdirSync(guard);
    }
  }

  release(lease = this.lease) {
    const state = inspectLease(this.lockPath);
    if (!lease?.token || state.data?.token !== lease.token || Number(state.data.pid) !== process.pid) return false;
    if ((state.data.childPids || []).some(processAlive)) {
      state.data.ownerFinished = true;
      fs.writeFileSync(this.lockPath, JSON.stringify(state.data));
      return false;
    }
    fs.unlinkSync(this.lockPath);
    if (this.lease?.token === lease.token) this.lease = null;
    return true;
  }

  getStatus() {
    const state = this._blocker();
    if (!state && fs.existsSync(`${this.lockPath}.reclaim`)) return { locked: true, kind: 'unknown', owner: 'unknown', pid: null };
    return state ? { locked: true, owner: state.data?.owner || 'unknown', pid: state.data?.pid || null,
      kind: state.data?.kind || 'unknown', ageMs: Date.now() - (state.data?.acquiredAt || state.data?.time || Date.now()) }
      : { locked: false };
  }
}

const gpuTrainingLock = new GpuTrainingLock();

function registerResourceChild(token, pid) {
  const state = inspectLease(RESOURCE_LEASE_PATH);
  if (!Number.isInteger(pid) || pid <= 0 || !token || state.data?.token !== token || state.data?.pid !== process.pid) return false;
  state.data.childPids = [...new Set([...(state.data.childPids || []), pid])];
  fs.writeFileSync(RESOURCE_LEASE_PATH, JSON.stringify(state.data));
  return true;
}

function releaseExitedWorkerLease(exitedThreadId) {
  const state = inspectLease(RESOURCE_LEASE_PATH);
  if (!isMainThread || !(exitedThreadId > 0) || state.data?.pid !== process.pid || state.data?.threadId !== exitedThreadId) return false;
  state.data.ownerThreadExited = true;
  fs.writeFileSync(RESOURCE_LEASE_PATH, JSON.stringify(state.data));
  if ((state.data.childPids || []).some(processAlive)) return false;
  return new GpuTrainingLock().release(state.data);
}

module.exports = { GpuTrainingLock, gpuTrainingLock, RESOURCE_LEASE_PATH, inspectLease, registerResourceChild, releaseExitedWorkerLease };
module.exports.default = GpuTrainingLock;
