// ════════════════════════════════════════════════════════════════════════════
// HeartbeatWake.js — Event-Driven Wake for SOMA / OpenClaw Heartbeat
// Ported from OpenClaw (Clawdbot) infra/heartbeat-wake.ts
// ════════════════════════════════════════════════════════════════════════════

import { EventEmitter } from 'node:events';

export class HeartbeatWakeEmitter extends EventEmitter {
  constructor() {
    super();
    this._wakeHandler = null;
    this._pendingEvents = [];
    this._maxPendingEvents = 50;
  }

  /**
   * Set the primary active handler that executes the heartbeat run.
   */
  setWakeHandler(handler) {
    this._wakeHandler = handler;
  }

  /**
   * Clear the active wake handler.
   */
  clearWakeHandler() {
    this._wakeHandler = null;
  }

  /**
   * Push a system event to be consumed by the next heartbeat run.
   */
  pushSystemEvent(event) {
    if (!event) return;
    const item = typeof event === 'string' ? event : JSON.stringify(event);
    this._pendingEvents.push(item);
    if (this._pendingEvents.length > this._maxPendingEvents) {
      this._pendingEvents.shift();
    }
    this.emit('event_pushed', item);
  }

  /**
   * Peek current pending system events without clearing.
   */
  peekPendingEvents() {
    return [...this._pendingEvents];
  }

  /**
   * Drain and return all pending system events.
   */
  drainPendingEvents() {
    const events = [...this._pendingEvents];
    this._pendingEvents = [];
    return events;
  }

  /**
   * Request an immediate heartbeat run (e.g. when an async background task completes).
   */
  async requestHeartbeatNow(opts = {}) {
    const reason = opts.reason || 'exec-event';
    const source = opts.source || 'unknown';
    const details = opts.details || '';

    if (details) {
      const formatted = typeof details === 'object'
        ? { ...details, source }
        : `[Async Event from ${source}]: ${details}`;
      this.pushSystemEvent(formatted);
    }

    this.emit('wake_requested', { reason, source, details, timestamp: Date.now() });

    if (typeof this._wakeHandler === 'function') {
      try {
        return await this._wakeHandler({ reason, source, details });
      } catch (err) {
        return { status: 'error', error: err.message };
      }
    }

    return { status: 'queued', reason };
  }
}

// Global singleton instance
export const heartbeatWake = new HeartbeatWakeEmitter();
export default heartbeatWake;
