// ════════════════════════════════════════════════════════════════════════════
// HeartbeatWake.cjs — CommonJS mirror of HeartbeatWake.js
// ════════════════════════════════════════════════════════════════════════════

const { EventEmitter } = require('events');

class HeartbeatWakeEmitter extends EventEmitter {
  constructor() {
    super();
    this._wakeHandler = null;
    this._pendingEvents = [];
    this._maxPendingEvents = 50;
  }

  setWakeHandler(handler) {
    this._wakeHandler = handler;
  }

  clearWakeHandler() {
    this._wakeHandler = null;
  }

  pushSystemEvent(event) {
    if (!event) return;
    const item = typeof event === 'string' ? event : JSON.stringify(event);
    this._pendingEvents.push(item);
    if (this._pendingEvents.length > this._maxPendingEvents) {
      this._pendingEvents.shift();
    }
    this.emit('event_pushed', item);
  }

  peekPendingEvents() {
    return [...this._pendingEvents];
  }

  drainPendingEvents() {
    const events = [...this._pendingEvents];
    this._pendingEvents = [];
    return events;
  }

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

// Global shared singleton
if (!global.__SOMA_HEARTBEAT_WAKE) {
  global.__SOMA_HEARTBEAT_WAKE = new HeartbeatWakeEmitter();
}
const heartbeatWake = global.__SOMA_HEARTBEAT_WAKE;

module.exports = {
  HeartbeatWakeEmitter,
  heartbeatWake
};
