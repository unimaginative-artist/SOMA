import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { SemanticMemoryIndex } from './SemanticMemoryIndex.js';

function releaseSummary(release) {
  if (!release) return null;
  return { release_id: release.release_id, status: release.status, encoder_id: release.encoder_id, created_at: release.created_at };
}

/** Observes legacy recall without delivering semantic candidates or constraints. */
export class MnemonicShadowRetrieval {
  constructor({ indexDbPath, index = null, timeoutMs = 250, minimumIntervalMs = 1000 } = {}) {
    this.index = index || new SemanticMemoryIndex({ dbPath: indexDbPath, readOnly: true });
    this.useWorker = index == null;
    this.worker = null;
    this.workerRequest = null;
    this.workerFailed = false;
    this.workerEvidence = null;
    this.timeoutMs = Math.max(1, Math.min(1000, Number(timeoutMs) || 250));
    this.minimumIntervalMs = Math.max(0, Number(minimumIntervalMs) || 0);
    this.initialized = false;
    this.closed = false;
    this.pending = null;
    this.lastStartedAt = null;
    this.lastComparison = null;
    this.metrics = { started: 0, completed: 0, failed: 0, timedOut: 0, skippedBusy: 0, skippedThrottle: 0 };
  }

  initialize() {
    this.index.initialize();
    this.snapshot = {
      encoderId: this.index.encoderId,
      dimensions: this.index.dimensions,
      counts: this.index.counts(),
      release: releaseSummary(this.index.latestRelease()),
      activeRelease: releaseSummary(this.index.releaseById(Number(this.index.getMeta('active_release_id')?.value || 0)))
    };
    this.initialized = true;
    if (this.useWorker) this.index.close();
    return this;
  }

  async _search(query, limit) {
    if (!this.useWorker) return this.index.search(query, { limit, dense: false });
    if (this.workerFailed) throw new Error('Shadow worker unavailable');
    if (!this.worker) {
      this.worker = new Worker(new URL('./MnemonicShadowWorker.js', import.meta.url), {
        workerData: { indexDbPath: this.index.dbPath }
      });
      this.worker.on('message', payload => {
        const request = this.workerRequest;
        this.workerRequest = null;
        this.worker?.unref();
        if (!request) return;
        if (payload.ok) {
          this.workerEvidence = payload.evidence;
          request.resolve(payload.rows);
        }
        else request.reject(new Error('Shadow lookup failed'));
      });
      const unavailable = () => {
        this.workerFailed = true;
        this.workerRequest?.reject(new Error('Shadow worker unavailable'));
        this.workerRequest = null;
        this.worker?.unref();
      };
      this.worker.on('error', unavailable);
      this.worker.on('exit', unavailable);
    }
    return new Promise((resolve, reject) => {
      this.workerRequest = { resolve, reject };
      this.worker.ref();
      this.worker.postMessage({ query, limit });
    });
  }

  isAuthoritative() { return false; }

  async search() {
    throw new Error('Shadow-only memory cannot supply candidates to reasoning tools');
  }

  observe(query, topK, baseline = []) {
    if (!this.initialized || this.closed) return;
    if (this.pending) { this.metrics.skippedBusy++; return; }
    if (this.lastStartedAt != null && Date.now() - this.lastStartedAt < this.minimumIntervalMs) {
      this.metrics.skippedThrottle++;
      return;
    }
    if (typeof query !== 'string' || !query.trim() || query.length > 2000) return;
    const limit = Math.max(1, Math.min(20, Number.isInteger(topK) ? topK : 5));
    const baselineIds = new Set(baseline.map(row => row.memoryId || row.id).filter(Boolean));
    const job = { startedAt: Date.now(), timedOut: false, handle: null, timer: null };
    this.pending = job;
    this.lastStartedAt = job.startedAt;
    this.metrics.started++;
    const timedOut = () => {
      if (job.timedOut || this.closed) return;
      job.timedOut = true;
      this.metrics.timedOut++;
      this.lastComparison = { status: 'timeout', at: Date.now(), baselineCount: baseline.length };
    };
    // Deferred until after foreground recall. A deadline is observational, not
    // cancellation: an unsettled comparison retains its slot to prevent pileup.
    job.handle = setImmediate(() => {
      if (this.closed) return;
      job.timer = setTimeout(timedOut, this.timeoutMs);
      job.timer.unref?.();
      Promise.resolve().then(() => this._search(query, limit)).then(rows => {
        if (this.closed) return;
        const latencyMs = Date.now() - job.startedAt;
        if (latencyMs >= this.timeoutMs) timedOut();
        if (job.timedOut) return;
        const candidateIds = new Set(rows.map(row => row.memoryId || row.id).filter(Boolean));
        this.metrics.completed++;
        this.lastComparison = {
          status: 'compared', at: Date.now(), latencyMs,
          baselineCount: baseline.length, candidateCount: rows.length,
          overlapCount: [...candidateIds].filter(id => baselineIds.has(id)).length
        };
      }).catch(() => {
        if (this.closed || job.timedOut) return;
        this.metrics.failed++;
        this.lastComparison = { status: 'retrieval_failed', at: Date.now(), baselineCount: baseline.length };
      }).finally(() => {
        clearTimeout(job.timer);
        if (this.pending === job) this.pending = null;
        if (this.closed) this.index.close();
      });
    });
    job.handle.unref?.();
  }

  status() {
    return {
      ...this.snapshot, initialized: this.initialized && !this.closed,
      mode: 'shadow', authoritative: false, readOnly: true, dense: false,
      workerIsolated: this.useWorker,
      workerEvidence: this.workerEvidence,
      countsAreStartupSnapshot: true,
      comparison: { ...this.metrics, inFlight: this.pending != null, last: this.lastComparison }
    };
  }

  close() {
    this.closed = true;
    this.initialized = false;
    if (this.pending?.handle && !this.pending.timer) {
      clearImmediate(this.pending.handle);
      this.pending = null;
    }
    clearTimeout(this.pending?.timer);
    this.workerRequest?.reject(new Error('Shadow closed'));
    this.workerRequest = null;
    if (this.worker) this.worker.terminate().catch(() => {});
    if (!this.pending) this.index.close();
  }
}

export function attachMnemonicShadow(system, mnemonic, {
  indexDbPath = path.resolve('SOMA/memory-semantic.sqlite'),
  enabled = !/^(?:false|0|off|no)$/i.test(process.env.SOMA_MEMORY_SHADOW_ENABLED || ''),
  logger = console
} = {}) {
  if (!enabled || mnemonic.degraded || typeof mnemonic.setMemoryShadow !== 'function') return null;
  const shadow = new MnemonicShadowRetrieval({ indexDbPath });
  try {
    shadow.initialize();
    mnemonic.setMemoryShadow(shadow);
    // This deliberately exposes only status, not V2's write/promotion/behavior APIs.
    system.memorySubstrateV2 = shadow;
    return shadow;
  } catch (error) {
    shadow.close();
    logger.warn?.('[Memory] Semantic shadow unavailable; legacy recall preserved:', error.message);
    return null;
  }
}
