// ════════════════════════════════════════════════════════════════════════════
// AutonomousHeartbeat.js
// ════════════════════════════════════════════════════════════════════════════
// The "Pulse" of SOMA's self-driven behavior.
// Periodically polls autonomous systems (GoalPlanner, CuriosityEngine) for tasks,
// and executes them using the local SOMA-1T model to save tokens.
//
// Features:
//   - JSONL run log with auto-pruning  (inspired by clawdbot cron/run-log)
//   - Flexible scheduling: interval, cron expressions, one-shot "at"
//   - Per-task state tracking with duration, error, status history
// ════════════════════════════════════════════════════════════════════════════

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash } = require('node:crypto');
const { monitorEventLoopDelay } = require('perf_hooks');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch { /* nodemailer optional */ }
const { DriveSystem }  = require('../../core/DriveSystem.cjs');
const { AgendaSystem } = require('../../core/AgendaSystem.cjs');
const { ownerName }    = require('../../core/SomaOwner.cjs');
const workLedger = require('../../core/AutonomousWorkLedger.cjs');
const { writeMonologue } = require('../../core/InternalMonologue.cjs');
const { GoalExecutionLease } = require('../../core/GoalExecutionLease.cjs');
const { STATUS } = require('../../core/GoalLifecycle.cjs');
const { AuthoritativeGoalLoop } = require('../../core/AuthoritativeGoalLoop.cjs');
const { HeartbeatChecklistRunner } = require('../../core/autonomy/HeartbeatChecklistRunner.cjs');
const { completionDiscussion } = require('../../core/DiscordArchitectureResearch.cjs');

// ── Run Log constants ──
const RUN_LOG_DIR = path.join(__dirname, '..', '.soma', 'heartbeat');
const RUN_LOG_PATH = path.join(RUN_LOG_DIR, 'runs.jsonl');
const TASK_STATE_PATH = path.join(RUN_LOG_DIR, 'task-state.json');
const SCHEDULE_PATH = path.join(RUN_LOG_DIR, 'schedules.json');
const GOAL_RECEIPT_DIR = path.join(process.cwd(), 'data', 'goal-receipts');
const RUN_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const RUN_LOG_KEEP_LINES = 2000;
const HUMAN_GOAL_SOURCES = new Set(['user', 'discord_admin', 'discord']);
const DISCORD_OUTCOME_STATES = new Set(['completed', 'failed', 'broken', 'blocked', 'cancelled', 'rejected', 'deferred', 'abandoned', 'verification_failed', 'archived']);

// ── Simple cron parser (minute hour dom month dow) ──
function parseCronExpr(expr) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  return { minute: parts[0], hour: parts[1], dom: parts[2], month: parts[3], dow: parts[4] };
}

function cronFieldMatches(field, value) {
  if (field === '*') return true;
  // Handle */N step values
  if (field.startsWith('*/')) {
    const step = parseInt(field.slice(2), 10);
    return !isNaN(step) && step > 0 && value % step === 0;
  }
  // Handle comma-separated values
  const values = field.split(',').map(v => parseInt(v, 10));
  return values.includes(value);
}

function cronMatchesNow(cron, now) {
  const d = now || new Date();
  return (
    cronFieldMatches(cron.minute, d.getMinutes()) &&
    cronFieldMatches(cron.hour, d.getHours()) &&
    cronFieldMatches(cron.dom, d.getDate()) &&
    cronFieldMatches(cron.month, d.getMonth() + 1) &&
    cronFieldMatches(cron.dow, d.getDay())
  );
}

function isHumanEngineeringGoal(goal = {}) {
  const source = String(goal.source || goal.metadata?.source || '').toLowerCase();
  const title = String(goal.title || '');
  const assignees = Array.isArray(goal.assignedTo) ? goal.assignedTo : [];
  return (
    HUMAN_GOAL_SOURCES.has(source) ||
    title.startsWith('Discord admin engineering request:') ||
    assignees.includes('SomaAgenticExecutor')
  );
}

function goalCreatedAt(goal = {}) {
  return Number(goal.createdAt || goal.startedAt || goal.timestamp || 0);
}

class AutonomousHeartbeat extends EventEmitter {
  constructor(system, config = {}) {
    super();
    this.system = system;
    this.config = {
      intervalMs: config.intervalMs || 2 * 60 * 1000, // Default: 2 minutes
      maxConsecutiveFailures: 5,
      enabled: false,
      ...config
    };

    this.timer = null;
    this.isRunning = false;
    this.isProcessing = false;
    this.goalLeases = new GoalExecutionLease({
      root: config.goalLeaseRoot || path.join(process.cwd(), 'data', 'goal-leases'),
      defaultTtlMs: config.goalLeaseTtlMs || 10 * 60 * 1000
    });
    this.stats = {
      cycles: 0,
      tasksExecuted: 0,
      failures: 0,
      lastRun: null,
      lastTask: null,
      lastResult: null
    };

    // ── Per-task state tracking ──
    // key = "source:identifier" → { lastRunAt, lastStatus, lastError, lastDurationMs, runs, failures }
    this.taskState = new Map();

    // ── Goal stall tracking — counts heartbeat attempts per goal ──
    // key = goalId → { attempts, lastProgress }
    this._goalAttempts = new Map();

    // ── Scheduled jobs (cron/at/every beyond the base interval) ──
    // { id, name, schedule: { kind, ... }, message, enabled, state }
    this.scheduledJobs = [];

    // ── Run log write serialization ──
    this._logWriteChain = Promise.resolve();

    this.logger = config.logger || console;

    // ── Idle cycle counter (for proactive messaging cadence) ──
    this._idleCycles = 0;

    // ── Proactive FloatingChat throttle ──
    // Max 1 heartbeat-sourced proactive message per 30 min, and only for meaningful
    // tasks (matched to the websocket loop's cooldown — Owner asked to tone down
    // the chatter, Jul 2026)
    this._lastProactiveAt = 0;
    this._PROACTIVE_COOLDOWN_MS = 30 * 60 * 1000;
    this._consecutiveTickFailures = 0;
    this._failureBackoffUntil = 0;
    this._lastGoalJanitorAt = 0;
    this._GOAL_JANITOR_INTERVAL_MS = Math.max(5 * 60_000, Number(config.goalJanitorIntervalMs || 30 * 60_000));
    this._resourceState = null;
    this._lastResourceMitigationAt = 0;
    this._eventLoopDelay = null;

    // ── Drive system: tension / urgency / reward ──
    this.drive = new DriveSystem();

    // ── Learning agenda: 200-item knowledge roadmap toward ASI ──
    this.agenda = new AgendaSystem();

    // ── OpenClaw Checklist Runner: Proactive HEARTBEAT.md engine ──
    this.checklistRunner = new HeartbeatChecklistRunner({
      workspaceDir: process.cwd(),
      system: this.system,
      logger: this.logger
    });
    if (this.system) {
      this.system.heartbeatChecklistRunner = this.checklistRunner;
    }
  }

  async initialize() {
    this.logger.log('[AutonomousHeartbeat] ❤️ Initializing SOMA Pulse...');
    this._ensureLogDir();
    this._loadTaskState();
    this._loadSchedules();
    await this._reconcileTerminalReceiptPointers();
    // Ensure Steve's autonomous queue is active and draining
    const steve = this.system?.steveArbiter || (typeof global !== 'undefined' ? global.SOMA?.steveArbiter : null);
    if (steve && typeof steve.startHeartbeat === 'function' && !steve._heartbeatInterval) {
      steve.startHeartbeat();
    }
    // Auto-start if configured, otherwise wait for toggleAutopilot
    if (this.config.enabled) {
      this.start();
    }
  }

  async _reconcileTerminalReceiptPointers() {
    const planner = this.system?.goalPlanner;
    if (!planner?.goals?.values || !planner?._saveToDisk) return;
    const terminal = [...planner.goals.values()].filter(goal =>
      ['blocked', 'failed', 'broken', 'rejected', 'cancelled', 'completed', 'deferred'].includes(goal?.status)
      && goal.metadata?.latestExecutionReceipt);
    if (!terminal.length) return;
    let files;
    try { files = await fs.promises.readdir(GOAL_RECEIPT_DIR); }
    catch { return; }
    let changed = false;
    for (const goal of terminal) {
      let pointed;
      try { pointed = JSON.parse(await fs.promises.readFile(path.resolve(process.cwd(), goal.metadata.latestExecutionReceipt), 'utf8')); }
      catch { pointed = null; }
      if (pointed?.goalId === goal.id && pointed.lifecycleState === goal.status) continue;
      const prefix = `${String(goal.id).replace(/[^a-zA-Z0-9._-]+/g, '-')}-`;
      for (const file of files.filter(name => name.startsWith(prefix) && name.endsWith('.json')).sort().reverse()) {
        const relative = path.posix.join('data/goal-receipts', file);
        try {
          const receipt = JSON.parse(await fs.promises.readFile(path.join(GOAL_RECEIPT_DIR, file), 'utf8'));
          if (receipt.goalId !== goal.id || receipt.lifecycleState !== goal.status) continue;
          if (pointed && Date.parse(receipt.createdAt || 0) < Date.parse(pointed.createdAt || 0)) continue;
          goal.metadata.latestExecutionReceipt = relative;
          changed = true;
          break;
        } catch { /* Skip malformed historical receipts. */ }
      }
    }
    if (changed) planner._saveToDisk();
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    if (!this.config.eventLoopLagSnapshot) {
      this._eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
      this._eventLoopDelay.enable();
    }
    this.logger.log(`[AutonomousHeartbeat] ▶️  Pulse STARTED (Interval: ${this.config.intervalMs / 1000}s)`);
    
    // Run immediately, then interval
    this.checklistRunner?.start();
    this.tick();
    this.timer = setInterval(() => this.tick(), this.config.intervalMs);
  }

  stop() {
    if (!this.isRunning) return;
    this.isRunning = false;
    this.checklistRunner?.stop();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this._eventLoopDelay?.disable();
    this._eventLoopDelay = null;
    this._saveTaskState();
    this.logger.log('[AutonomousHeartbeat] ⏸️  Pulse STOPPED');
  }

  _assessResourcePressure() {
    const systemMemory = (typeof this.config.resourceSnapshot === 'function' ? this.config.resourceSnapshot() : null) ||
      { totalMemory: os.totalmem(), freeMemory: os.freemem() };
    const processMemory = (typeof this.config.processMemorySnapshot === 'function' ? this.config.processMemorySnapshot() : null) ||
      process.memoryUsage();
    const totalMemory = Number(systemMemory.totalMemory) || 0;
    const freeMemory = Number(systemMemory.freeMemory) || 0;
    const heapTotal = Number(processMemory.heapTotal) || 0;
    const heapUsed = Number(processMemory.heapUsed) || 0;
    const memoryUsedRatio = totalMemory > 0 ? Math.max(0, Math.min(1, 1 - freeMemory / totalMemory)) : null;
    const processHeapRatio = heapTotal > 0 ? Math.max(0, Math.min(1, heapUsed / heapTotal)) : null;
    const lagSample = (typeof this.config.eventLoopLagSnapshot === 'function' ? this.config.eventLoopLagSnapshot() : null) ??
      (this._eventLoopDelay?.max || 0) / 1_000_000;
    const eventLoopLagMs = Math.max(0, Number.isFinite(Number(lagSample)) ? Number(lagSample) : 0);
    this._eventLoopDelay?.reset();
    const level = (memoryUsedRatio !== null && memoryUsedRatio >= 0.92) ||
      (processHeapRatio !== null && processHeapRatio >= 0.9) || eventLoopLagMs >= 1000
      ? 'critical'
      : (memoryUsedRatio !== null && memoryUsedRatio >= 0.85) ||
        (processHeapRatio !== null && processHeapRatio >= 0.8) || eventLoopLagMs >= 250
        ? 'constrained' : 'normal';
    return { level, memoryUsedRatio, processHeapRatio, eventLoopLagMs, sampledAt: Date.now() };
  }

  async _applyResourcePolicy(state = this._resourceState) {
    if (state?.level !== 'critical') return [];
    const pruners = Object.entries(this.config.resourcePruners || {});
    if (!pruners.length) return [];
    const now = Date.now();
    const cooldownMs = Math.max(0, Number(this.config.resourceMitigationCooldownMs) || 30_000);
    if (now - this._lastResourceMitigationAt < cooldownMs) return ['mitigation_cooldown'];
    this._lastResourceMitigationAt = now;
    const results = [];
    for (const [name, prune] of pruners) {
      if (typeof prune !== 'function') continue;
      try {
        const result = await prune(state);
        results.push(`${name}:${Number(result?.removed) || 0}`);
      } catch (error) {
        this.logger.warn(`[AutonomousHeartbeat] Resource prune ${name} failed: ${error.message}`);
        results.push(`${name}:failed`);
      }
    }
    return results;
  }

  // ═══════════════════════════════════════════
  // SCHEDULING: Add/remove flexible schedules
  // ═══════════════════════════════════════════

  /**
   * Add a scheduled job.
   * schedule types:
   *   { kind: 'every', everyMs: 300000 }             — every 5 min
   *   { kind: 'cron',  expr: '0 9 * * *' }           — daily at 9am
   *   { kind: 'at',    atMs: 1708500000000 }         — one-shot at timestamp
   */
  addSchedule(job) {
    const id = job.id || `sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const entry = {
      id,
      name: job.name || 'Unnamed schedule',
      description: job.description || job.message || '',
      message: job.message || job.description || '',
      enabled: job.enabled !== false,
      schedule: job.schedule, // { kind, everyMs?, expr?, atMs? }
      createdAt: Date.now(),
      state: {
        lastRunAt: null,
        lastStatus: null,
        lastError: null,
        lastDurationMs: null,
        nextRunAt: this._computeNextRun(job.schedule),
        runs: 0
      }
    };
    this.scheduledJobs.push(entry);
    this._saveSchedules();
    this.logger.log(`[AutonomousHeartbeat] 📅 Schedule added: "${entry.name}" (${entry.schedule.kind})`);
    return entry;
  }

  removeSchedule(id) {
    const idx = this.scheduledJobs.findIndex(j => j.id === id);
    if (idx === -1) return false;
    const removed = this.scheduledJobs.splice(idx, 1)[0];
    this._saveSchedules();
    this.logger.log(`[AutonomousHeartbeat] 🗑️ Schedule removed: "${removed.name}"`);
    return true;
  }

  listSchedules() {
    return this.scheduledJobs.map(j => ({ ...j }));
  }

  /**
   * Compute next run time for a schedule.
   */
  _computeNextRun(schedule, now) {
    const nowMs = now || Date.now();
    if (!schedule) return null;

    if (schedule.kind === 'at') {
      return schedule.atMs > nowMs ? schedule.atMs : null;
    }

    if (schedule.kind === 'every') {
      const everyMs = Math.max(1, Math.floor(schedule.everyMs || 60000));
      const anchor = Math.max(0, Math.floor(schedule.anchorMs || nowMs));
      if (nowMs < anchor) return anchor;
      const elapsed = nowMs - anchor;
      const steps = Math.max(1, Math.floor((elapsed + everyMs - 1) / everyMs));
      return anchor + steps * everyMs;
    }

    if (schedule.kind === 'cron') {
      // For cron, we just check at each tick whether the expression matches.
      // Return a sentinel to indicate "determined at tick time".
      return -1; // Sentinel: check at tick time
    }

    return null;
  }

  /**
   * Check which scheduled jobs are due right now.
   */
  _getDueSchedules() {
    const now = Date.now();
    const due = [];

    for (const job of this.scheduledJobs) {
      if (!job.enabled) continue;

      if (job.schedule.kind === 'at') {
        if (job.state.nextRunAt && now >= job.state.nextRunAt) {
          due.push(job);
        }
      } else if (job.schedule.kind === 'every') {
        if (job.state.nextRunAt && now >= job.state.nextRunAt) {
          due.push(job);
        }
      } else if (job.schedule.kind === 'cron') {
        const cron = parseCronExpr(job.schedule.expr);
        if (cron && cronMatchesNow(cron)) {
          // Avoid running the same cron job twice in the same minute
          const lastRun = job.state.lastRunAt || 0;
          const minuteAgo = now - 60000;
          if (lastRun < minuteAgo) {
            due.push(job);
          }
        }
      }
    }

    return due;
  }

  // ═══════════════════════════════════════════
  // WEBSOCKET BROADCASTING
  // ═══════════════════════════════════════════

  /**
   * Push a real-time event to all connected frontends.
   * Uses the unified broadcast (Dashboard WS + Socket.IO).
   */
  _broadcast(event, data) {
    try {
      this.system.ws?.broadcast?.(event, { ...data, timestamp: Date.now() });
    } catch (e) {
      // Non-critical — never break heartbeat for a broadcast failure
    }
  }

  // ═══════════════════════════════════════════
  // CORE TICK
  // ═══════════════════════════════════════════

  /**
   * The core execution loop — polls for tasks AND checks scheduled jobs.
   */
  async tick() {
    if (Date.now() < this._failureBackoffUntil) return;
    if (this.isProcessing || !this.isRunning) return;
    this.isProcessing = true;
    this.stats.lastRun = Date.now();
    writeMonologue('Pulse detected. Auditing active schedules and checking task cues.', 'AutonomousHeartbeat');

    try {
      await this._retryDiscordGoalReports();
      this._resourceState = this._assessResourcePressure();
      await this._applyResourcePolicy(this._resourceState);
      // ── Priority boot-load: activate high-value arbiters on first tick ──
      // Runs once, 2 minutes after boot (when the system is settled).
      // Only loads arbiters that are stable and genuinely high-value.
      if (!this._priorityBootDone && this.system.arbiterLoader) {
        this._priorityBootDone = true;
        const PRIORITY_ARBITERS = ['CausalityArbiter.js'];
        for (const file of PRIORITY_ARBITERS) {
          // Skip if already loaded
          const name = file.replace(/\.(js|cjs)$/, '');
          const alreadyLoaded = this.system.messageBroker?.getArbiter?.(name);
          if (alreadyLoaded?.instance) continue;
          this.system.arbiterLoader.loadTrustedFile(file).then(inst => {
            if (inst) this.logger.log(`[Heartbeat] 🔌 Priority-loaded: ${inst.name || file}`);
          }).catch(e => this.logger.log(`[Heartbeat] ⚠️ Priority-load failed (${file}): ${e.message}`));
        }
      }

      // ── Phase 1: Execute any due scheduled jobs ──
      const dueJobs = this._getDueSchedules();
      for (const job of dueJobs) {
        await this._executeScheduledJob(job);
      }

      if (Date.now() - this._lastGoalJanitorAt >= this._GOAL_JANITOR_INTERVAL_MS) {
        await this._runGoalJanitor();
        this._lastGoalJanitorAt = Date.now();
      }

      // ── Phase 2: Poll autonomous systems for organic tasks ──
      const task = await this._pollForTask();
      
      if (task) {
        const startTime = Date.now();
        this.logger.log(`[AutonomousHeartbeat] ⚡ Executing autonomous task: "${task.description.substring(0, 60)}..."`);
        this.stats.lastTask = task.description;
        writeMonologue(`Selected task: "${task.description.substring(0, 70)}...". Directing query to brain.`, 'AutonomousHeartbeat');

        // ── Multi-Lobe Consensus Debate Gate ──
        // Only run for strategic goal tasks under high drive tension
        if (task.context?.goalId && this.drive.getStatus().tension > 0.6) {
          try {
            await this._debateTaskProposal(task);
          } catch (e) {
            this.logger.warn(`[AutonomousHeartbeat] ⚠️  Debate gate error: ${e.message}`);
          }
        }

        // ── Agentic execution for real goal tasks ──
        // If this is a GoalPlanner task and the AgenticExecutor is wired in,
        // use it instead of a plain QuadBrain.reason() call. The executor runs
        // a real ReAct loop with actual tools (web_fetch, read_file, etc.).
        let result;
        const planned = task.context?.goalId && this.system.goalPlanner?.goals?.get(task.context.goalId);
        const isGoalTask = task.context?.goalId && (this.system.agenticExecutor || planned?.metadata?.discordHandoff);

        if (isGoalTask) {
          const goal = this.system.goalPlanner?.goals?.get(task.context.goalId);
          if (goal) {
            const attemptRevision = goal.metadata?.conversationTask?.revision;
            let execResult = await this._executeAgenticGoal(goal);
            if (attemptRevision != null && goal.metadata?.conversationTask?.revision !== attemptRevision) {
              execResult = { done: false, conversationRevision: attemptRevision, state: 'pending', needsContinuation: true,
                stopReason: 'conversation_task_revised', result: 'Task corrected; the previous attempt is not current evidence.',
                observations: [], toolsUsed: [], iterations: 0 };
            }
            const terminalFailure = ['blocked', 'research_experiment_rejected', 'attempt_budget_exhausted']
              .includes(execResult.state) || ['goal_contract_rejected', 'research_experiment_rejected']
                .includes(execResult.stopReason);
            const waitingDependency = execResult.state === 'dependency_initializing';
            if (terminalFailure && goal.status !== STATUS.BLOCKED) {
              if (goal.metadata?.discordHandoff) goal.metadata.discordBlocker = execResult.error || execResult.result;
              this.system.goalPlanner?.transitionGoal(goal.id, STATUS.BLOCKED, {
                reason: execResult.stopReason || execResult.state,
                actor: 'AutonomousHeartbeat', persist: true
              });
            }
            let executionReceipt = await this._writeExecutionReceipt(goal, execResult, {
              lifecycleState: terminalFailure ? 'blocked' : waitingDependency ? 'waiting_dependency'
                : execResult.done ? 'awaiting_verification' : 'executing'
            });
            goal.metadata = { ...(goal.metadata || {}), latestExecutionReceipt: executionReceipt.path };
            if (terminalFailure) this.system.goalPlanner?._saveToDisk?.();
            const toolsList = (execResult.toolsUsed || []).join(', ') || 'reasoning';
            // Only count real work: tools must have been used for any progress credit
            const toolsUsedCount = (execResult.toolsUsed || []).length;
            const needsContinuation = Boolean(execResult.needsContinuation);
            let progressVal = execResult.done
              ? 100
              : waitingDependency ? Number(goal.metrics?.progress || 0)
              : needsContinuation
                ? Math.max(goal.metrics?.progress || 0, Math.min(65, 15 + toolsUsedCount * 8))
              : toolsUsedCount === 0
                ? 0  // No tools executed — brain error, format failure, or rate limit
                : Math.min(20 + (execResult.iterations || 0) * 11, 82);

            // Gap 4: Verify concrete outcomes when SOMA claims completion
            let verificationNote = '';
            let completionVerification = null;
            if (goal.metadata?.conversationTask) {
              const settled = await this._settleConversationTask(goal, execResult);
              execResult = settled.execResult;
              executionReceipt = settled.executionReceipt || executionReceipt;
              completionVerification = settled.completionVerification;
              progressVal = settled.complete ? 100 : settled.progress;
              verificationNote = settled.complete ? '\nVERIFICATION: current task revision verified and committed.'
                : '\nVERIFICATION: task remains unfinished; see the recorded result.';
            } else {
            if (execResult.done) {
              const verification = await this._verifyGoalCompletion(goal, execResult);
              completionVerification = verification;
              if (!verification.verified) {
                const failed = verification.checks.filter(c => !c.passed).map(c => c.check).join(', ');
                this.logger.warn(`[AutonomousHeartbeat] ⚠️ Verification failed: ${failed}`);
                progressVal = 75; // Downgrade from 100 — claimed done but artifacts missing
                verificationNote = `\nVERIFICATION: FAILED (${failed}) — progress rolled back to 75%`;
                const autopsy = await this._writeGoalAutopsy(goal, {
                  phase: 'verification_failed',
                  reason: failed || 'verification_failed',
                  verification,
                  execResult
                });
                if (autopsy) {
                  goal.metadata = {
                    ...(goal.metadata || {}),
                    latestAutopsy: autopsy.path,
                    autopsyNextStrategy: autopsy.nextStrategy,
                    autopsyCount: (goal.metadata?.autopsyCount || 0) + 1
                  };
                }
              } else if (verification.checks.length > 0) {
                verificationNote = `\nVERIFICATION: passed (${verification.checks.map(c => c.check).join(', ')})`;
              }
            }

            // Directly update the goal state in GoalPlanner
            await this.system.goalPlanner?.updateGoalProgress(goal.id, progressVal === 100 ? 99 : progressVal, {
              note: `Agentic Executor: ${execResult.result || 'Partial progress'}`,
              evidence: toolsList,
              lastVerification: completionVerification || undefined,
              latestAutopsy: goal.metadata?.latestAutopsy || undefined,
              autopsyNextStrategy: goal.metadata?.autopsyNextStrategy || undefined,
              latestExecutionReceipt: executionReceipt.path
            }).catch(() => {});

            if (progressVal === 100) {
              await this._writeExecutionReceipt(goal, execResult, {
                lifecycleState: 'awaiting_goalplanner_verification',
                verification: completionVerification
              }).catch(() => {});

              const completion = await this.system.goalPlanner?.completeGoal(goal.id, {
                result: execResult.result || 'Goal verified and completed.',
                verification: completionVerification?.goalVerification || undefined,
                evidence: completionVerification?.evidence || undefined,
                summary: execResult.result || 'Goal verified and completed.'
              }).catch(error => ({ success: false, error: error.message }));
              if (completion?.success) {
                if (execResult.checkpointFile) await fs.promises.unlink(execResult.checkpointFile).catch(() => {});
                this._goalAttempts.delete(goal.id);
                if (this.drive && typeof this.drive.onGoalComplete === 'function') this.drive.onGoalComplete(goal);
                const finalReceipt = await this._writeExecutionReceipt(goal, execResult, {
                  lifecycleState: 'completed',
                  verification: completionVerification,
                  completion
                }).catch(() => {});
                if (finalReceipt?.path) {
                  goal.metadata = { ...(goal.metadata || {}), latestExecutionReceipt: finalReceipt.path };
                  this.system.goalPlanner?._saveToDisk?.();
                }
              } else {
                progressVal = 75;
                verificationNote += `\nGOAL COMMIT: FAILED (${completion?.error || 'GoalPlanner rejected completion'})`;
              }
            }

            await this.system?.realityLoop?.observeGoalAttempt?.({
              goal,
              execResult,
              receipt: executionReceipt?.receipt,
              verification: completionVerification,
              durationMs: Date.now() - startTime
            }).catch(error => this.logger.warn(`[AutonomousHeartbeat] RealityLoop observation failed: ${error.message}`));
            }

            if (['completed', 'failed', 'broken', 'blocked', 'cancelled', 'rejected', 'deferred'].includes(String(goal.status || '').toLowerCase())) {
              await this._reportGoalTerminal(goal, { execResult, executionReceipt }).catch(error => {
                this.logger?.warn?.(`[AutonomousHeartbeat] Terminal Discord report failed: ${error.message}`);
              });
            }

            result = {
              ok: true,
              ...(goal.metadata?.discordHandoff && goal.status === STATUS.COMPLETED && goal.metadata.lastVerification?.passed === true
                ? { executionReceipt, verification: { passed: true } } : {}),
              text: [
                `ACTION: Agentic execution (${execResult.iterations} step(s) | tools: ${toolsList})`,
                `RESULT: ${execResult.result || 'Partial progress'}`,
                `PROGRESS: ${progressVal}`,
                `COMPLETE: ${progressVal === 100 ? 'yes' : 'no'}`,
                `INSIGHT: ${needsContinuation ? 'Goal hit the agentic step budget and saved continuation state.' : (execResult.result || 'none').substring(0, 150)}`
              ].join('\n') + verificationNote,
              brain: 'AgenticExecutor',
              evidence: {
                toolBacked: toolsUsedCount > 0,
                toolsUsed: execResult.toolsUsed || [],
                observations: execResult.observations || [],
                needsContinuation,
                continuationFile: execResult.continuationFile || null
              }
            };
          }
        }

        // Fallback: QuadBrain.reason() for background tasks.
        // task.gemini === true  → use Gemini (agenda items: one-time synthesis for training data)
        // task.gemini === false → use local model (curiosity, nighttime, schedules — save tokens)
        if (!result) {
          const useLocal = !task.gemini;
          // Prepend goalId to description so SOMA can call complete_goal with the correct ID
          const goalId = task.context?.goalId;
          const taskDescription = goalId
            ? `[ACTIVE GOAL: id=${goalId}]\n${task.description}`
            : task.description;
          result = await this.system.quadBrain.reason(taskDescription, {
            localModel:    useLocal,
            quickResponse: false,
            source: 'autonomous_heartbeat',
            context: task.context || {},
            tools: this.system.toolRegistry?.getToolsManifest?.() || [],
            systemOverride: useLocal
              ? 'You are SOMA-1T (System 1). Execute this task efficiently using your internal knowledge. Be concise. When the task is done, call complete_goal with the goal ID shown above.'
              : undefined  // Agenda: let QuadBrain route to best available model (PROMETHEUS/Gemini)
          });
        }

        const durationMs = Date.now() - startTime;
        const taskKey = `${task.source}:${task.context?.goalId || task.context?.topic || 'default'}`;

        if (result.ok) {
          this.drive.onTaskExecuted(); // Release some tension — we did something
          this._updateTaskState(taskKey, 'ok', null, durationMs);
          const receiptPath = result?.executionReceipt?.path || result?.receiptPath;
          const persistedReceipt = typeof receiptPath === 'string' && receiptPath.length > 0 &&
            fs.existsSync(path.resolve(process.cwd(), receiptPath));
          const verifiedOutput = persistedReceipt && result?.verification?.passed === true;
          if (verifiedOutput) this.stats.tasksExecuted++;
          this.stats.lastResult = verifiedOutput ? 'Verified' : 'Model response only';
          if (this.system?.auditLedger) {
            this.system.auditLedger.append({
              actor: 'AutonomousHeartbeat',
              action: verifiedOutput ? 'verified_task_result' : 'model_response',
              metadata: { goalType: task.source, verified: verifiedOutput, receiptPath: verifiedOutput ? receiptPath : null }
            });
          }
          
          // A model's `ok` text is not a learned fact. Only persisted, verified
          // task output is eligible for long-term factual memory.
          if (verifiedOutput && this.system.mnemonicArbiter?.remember) {
            let memContent = null;
            let memType    = 'autonomous_action';
            let memImportance = 5;

            if (task.source === 'LearningAgenda' && task.context?.itemText) {
              // Store the Gemini synthesis as a retrievable [Learned] memory.
              // Parse SYNTHESIS for the full text; fall back to INSIGHT headline.
              const synthesisMatch = result.text?.match(/SYNTHESIS:\s*([\s\S]+?)(?=\nINSIGHT:|\nTRAINING_Q:|$)/i);
              const insightMatch   = result.text?.match(/INSIGHT:\s*([\s\S]+?)(?=\nTRAINING_Q:|$)/i);
              const synthesis = (synthesisMatch?.[1] || '').trim();
              const insight   = (insightMatch?.[1]   || synthesis).trim();
              // Quality gate: skip malformed / empty responses
              const tooShort  = synthesis.length < 80 && insight.length < 40;
              const isGeneric = /^(this|the topic|it is|it's|none|n\/a)/i.test(synthesis);
              if (!tooShort && !isGeneric) {
                const headline = insight.length > 20 ? insight.substring(0, 200) : synthesis.substring(0, 200);
                memContent    = `[Learned] ${task.context.itemText.substring(0, 100)}: ${headline}`;
                memType       = 'learned_concept';
                memImportance = 7; // Gemini-quality synthesis — high confidence, surfaces in recall
              }
              // else: discard — malformed response, don't pollute the memory store
            } else {
              // All other background sources: store a trimmed summary
              memContent = `Autonomous [${task.source}]: ${task.description.substring(0, 80)} → ${result.text.substring(0, 200)}`;
            }

            if (memContent) {
              await this.system.mnemonicArbiter.remember(
                memContent,
                { type: memType, importance: memImportance, source: task.source }
              ).catch(() => {});
            }
          }

          // Callback to source system (skip for agentic goals which are already authoritatively settled)
          if (task.onComplete && !isGoalTask) {
            await task.onComplete(result);
          }
          
          // Append to run log
          this._appendRunLog({
            source: task.source,
            taskKey,
            description: task.description.substring(0, 200),
            status: verifiedOutput ? 'verified' : 'response_only',
            durationMs,
            output: (result.text || '').substring(0, 300)
          });

          if (verifiedOutput) this._broadcast('soma_activity', {
            source: task.source,
            description: task.description.substring(0, 120),
            output: (result.text || '').substring(0, 200),
            status: 'verified',
            receiptPath,
            durationMs
          });

          // ── Proactive FloatingChat update (throttled, only for meaningful tasks) ──
          await this._sendProactiveSummary(task, result).catch(() => {});

          this.logger.log(`[AutonomousHeartbeat] Model task returned (${durationMs}ms; verified=${verifiedOutput})`);
          writeMonologue(verifiedOutput ? `Verified task result recorded in ${receiptPath}.` : 'Model response recorded as an unverified draft.', 'AutonomousHeartbeat');
        } else {
          this.stats.failures++;
          const errorMsg = result.error || 'Unknown error';
          this.stats.lastResult = "Failed: " + errorMsg;
          this._updateTaskState(taskKey, 'error', errorMsg, durationMs);

          if (task.source === 'GoalPlanner') {
            await this._updateNarrativeThread(`Failed goal task: "${task.context?.goalTitle || 'Goal'}" due to: ${errorMsg}`);
          }

          this._appendRunLog({
            source: task.source,
            taskKey,
            description: task.description.substring(0, 200),
            status: 'error',
            error: errorMsg,
            durationMs
          });

          this._broadcast('soma_activity', {
            source: task.source,
            description: task.description.substring(0, 120),
            status: 'error',
            error: errorMsg,
            durationMs
          });

          this.logger.warn(`[AutonomousHeartbeat] ⚠️ Task failed (${durationMs}ms): ${this.stats.lastResult}`);
          writeMonologue(`Task execution failed: ${this.stats.lastResult}. Logging exception.`, 'AutonomousHeartbeat');
        }
    } else {
        this._idleCycles++;
        this.drive.onIdleTick(); // Tension builds when SOMA sits idle
        if (this._idleCycles % 5 === 0) {
          writeMonologue(`System idle for ${this._idleCycles} cycles. Drive tension building: ${this.drive.getStatus().tension.toFixed(2)}. Staying alert.`, 'AutonomousHeartbeat');
        }
        // No tasks — log a heartbeat-only entry periodically (every 10 cycles)
        if (this.stats.cycles > 0 && this.stats.cycles % 10 === 0) {
          this._appendRunLog({ source: 'heartbeat', status: 'idle', description: 'No tasks available' });
        }
      }

      this.stats.cycles++;
      this._consecutiveTickFailures = 0;
      this._failureBackoffUntil = 0;

    } catch (err) {
      this.stats.failures++;
      this._consecutiveTickFailures += 1;
      const backoffMinutes = this._consecutiveTickFailures >= 3
        ? 60
        : this._consecutiveTickFailures === 2 ? 15 : 5;
      this._failureBackoffUntil = Date.now() + backoffMinutes * 60 * 1000;
      this._appendRunLog({ source: 'heartbeat', status: 'error', error: err.message, description: 'Tick error' });
      this.logger.error(`[AutonomousHeartbeat] ❌ Tick error: ${err.message}. Backing off ${backoffMinutes} minute(s).`);
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Send a brief natural-language summary to FloatingChat when SOMA completes a meaningful task.
   * Throttled to one message per 15 minutes to avoid spam.
   * Sources that are NOT worth surfacing: idle cycles, trivial curiosity pings.
   */
  async _sendProactiveSummary(task, result) {
    // QuadBrain's `ok` means a model returned text, not that the task ran or was
    // verified. ExecutionEventDelivery reports receipt-backed outcomes separately.
    return { sent: false, reason: 'model_text_is_not_execution_evidence' };
  }

  /**
   * Execute a scheduled job via QuadBrain.
   */
  async _executeScheduledJob(job) {
    const startTime = Date.now();
    const taskKey = `schedule:${job.id}`;

    try {
      this.logger.log(`[AutonomousHeartbeat] 📅 Running scheduled job: "${job.name}"`);

      const result = await this.system.quadBrain.reason(job.message, {
        localModel: true,
        source: 'autonomous_schedule',
        context: { scheduleId: job.id, scheduleName: job.name },
        tools: this.system.toolRegistry?.getToolsManifest?.() || [],
        systemOverride: "You are SOMA-1T (System 1). Execute this scheduled task efficiently. Be concise."
      });

      const durationMs = Date.now() - startTime;
      const status = result.ok ? 'ok' : 'error';
      const error = result.ok ? null : (result.error || 'Unknown error');

      // Update job state
      job.state.lastRunAt = Date.now();
      job.state.lastStatus = status;
      job.state.lastError = error;
      job.state.lastDurationMs = durationMs;
      job.state.runs = (job.state.runs || 0) + 1;

      // Compute next run (or disable one-shot jobs)
      if (job.schedule.kind === 'at') {
        job.enabled = false; // One-shot: done
        job.state.nextRunAt = null;
      } else {
        job.state.nextRunAt = this._computeNextRun(job.schedule);
      }

      this._updateTaskState(taskKey, status, error, durationMs);
      this._saveSchedules();

      if (result.ok) {
        this.stats.tasksExecuted++;
        this._appendRunLog({
          source: 'schedule',
          taskKey,
          description: `[${job.name}] ${job.message.substring(0, 150)}`,
          status: 'ok',
          durationMs,
          output: (result.text || '').substring(0, 300)
        });

        // Store to long-term memory
        if (this.system.mnemonicArbiter?.remember) {
          await this.system.mnemonicArbiter.remember(
            `Scheduled [${job.name}]: ${result.text.substring(0, 250)}`,
            { type: 'scheduled_task', importance: 4, scheduleId: job.id }
          ).catch(() => {});
        }
      } else {
        this.stats.failures++;
        this._appendRunLog({
          source: 'schedule',
          taskKey,
          description: `[${job.name}] ${job.message.substring(0, 150)}`,
          status: 'error',
          error,
          durationMs
        });
      }

      this._broadcast('soma_activity', {
        source: 'Schedule',
        description: `[${job.name}] ${job.message.substring(0, 100)}`,
        output: result.ok ? (result.text || '').substring(0, 200) : undefined,
        status,
        error: error || undefined,
        durationMs
      });

      this.logger.log(`[AutonomousHeartbeat] 📅 Schedule "${job.name}" ${status} (${durationMs}ms)`);
    } catch (err) {
      const durationMs = Date.now() - startTime;
      job.state.lastRunAt = Date.now();
      job.state.lastStatus = 'error';
      job.state.lastError = err.message;
      job.state.lastDurationMs = durationMs;

      if (job.schedule.kind === 'at') {
        job.enabled = false;
        job.state.nextRunAt = null;
      } else {
        job.state.nextRunAt = this._computeNextRun(job.schedule);
      }

      this._updateTaskState(taskKey, 'error', err.message, durationMs);
      this._saveSchedules();
      this._appendRunLog({
        source: 'schedule',
        taskKey,
        description: `[${job.name}] ${job.message.substring(0, 150)}`,
        status: 'error',
        error: err.message,
        durationMs
      });

      this.logger.error(`[AutonomousHeartbeat] ❌ Schedule "${job.name}" error: ${err.message}`);
    }
  }

  /**
   * Report terminal goal status to origin Discord channel if applicable
   */
  async _reportGoalTerminal(goal, { execResult = {}, executionReceipt = null } = {}) {
    if (!goal) return { reported: false, reason: 'no_goal' };
    if (goal.metadata?.discordHandoff?.version === 1) return this._reportDiscordGoalOutcome(goal, { execResult, executionReceipt });
    if (goal.metadata?.terminalReportSent || goal.metadata?.terminalReportedAt) {
      return { reported: false, reason: 'already_reported' };
    }
    const channelId = goal.metadata?.sourceChannelId || (goal.source === 'discord' || goal.source === 'discord_admin' ? goal.metadata?.sourceChannelId : null);
    if (!channelId) {
      return { reported: false, reason: 'no_channel' };
    }

    const { redactText } = await import('../../core/RedactionUtils.js');
    const reason = String(goal.metadata?.lastTransition?.reason || execResult.stopReason || goal.status).slice(0, 180);
    const receiptPath = executionReceipt?.path || goal.metadata?.latestExecutionReceipt || '';
    const summary = redactText(String(execResult.summary || execResult.result || execResult.error || '')).slice(0, 850);
    const verified = goal.status === 'completed' && (goal.metadata?.authoritativeLoop?.verified === true
      || goal.metadata?.lastVerification?.passed === true || execResult.completionEvidence?.passed === true);
    const checks = (execResult.completionEvidence?.checks || goal.metadata?.lastVerification?.checks || execResult.verification?.checks || [])
      .filter(check => check.passed === false || /tests|syntax|code_change|code_modification|executable/i.test(check.type || check.check || ''))
      .slice(0, 4).map(check => `${String(check.tool || check.check || check.label || check.type || 'check').slice(0, 65)}: ${check.passed ? 'passed' : 'failed'}`);
    const nextStep = verified ? null : String(execResult.nextStep || execResult.nextAction || goal.metadata?.autopsyNextStrategy || '').slice(0, 220);
    let autopsy = null;
    if (goal.metadata?.latestAutopsy) {
      try { autopsy = JSON.parse(await fs.promises.readFile(goal.metadata.latestAutopsy, 'utf8')); }
      catch { /* The receipt path remains available even if the autopsy cannot be read. */ }
    }
    const footer = [receiptPath ? `Receipt: ${receiptPath}` : '',
      goal.metadata?.latestAutopsy ? `Autopsy: ${goal.metadata.latestAutopsy}` : ''].filter(Boolean).join('\n').slice(0, 450);
    const message = redactText([
      `Goal ${goal.id}: ${goal.status} (${reason}).`,
      `Task: ${String(goal.title || '').slice(0, 130)}`,
      summary ? `${verified ? 'Result' : 'Recorded result (completion not verified)'}: ${summary}` : '',
      checks.length ? `Checks: ${checks.join('; ')}` : '',
      nextStep ? `Remaining: ${nextStep}` : '',
      autopsy?.failedStep ? `Failed step: ${String(autopsy.failedStep).slice(0, 120)}` : '',
      autopsy?.lastError ? `Last error: ${String(autopsy.lastError).slice(0, 180)}` : '',
      autopsy?.attempts != null ? `Attempts: ${autopsy.attempts}/${autopsy.maxAttempts || '?'}` : '',
      Array.isArray(autopsy?.partialEvidence) ? `Partial evidence items: ${autopsy.partialEvidence.length}` : '',
      !nextStep && autopsy?.alternativePlan ? `Bounded next step: ${String(autopsy.alternativePlan).slice(0, 220)}` : '',
    ].filter(Boolean).join('\n').slice(0, 1898 - footer.length) + (footer ? `\n${footer}` : ''));

    let delivered = false;
    if (this.system.discordArbiter?.sendMessage) {
      try {
        const result = await this.system.discordArbiter.sendMessage({ channelId, message });
        delivered = result?.success === true && Boolean(result.messageId);
      } catch (err) {
        this.logger?.warn?.(`[AutonomousHeartbeat] Failed to send terminal message to Discord: ${err.message}`);
      }
    }
    if (delivered) {
      goal.metadata = { ...(goal.metadata || {}), terminalReportSent: true, terminalReportedAt: Date.now() };
      this.system.goalPlanner?._saveToDisk?.();
    }

    this.system.ws?.broadcast?.('goal_terminal', {
      goalId: goal.id,
      title: goal.title,
      status: goal.status,
      reason,
      receiptPath, summary, checks, nextStep, verified, message
    });

    return { reported: delivered, message, channelId, reason: delivered ? null : 'discord_delivery_unconfirmed' };
  }

  async _retryDiscordGoalReports() {
    if (typeof this.system.discordArbiter?.replyToGoalOrigin !== 'function' || this.system.discordArbiter.connected === false) return;
    const goals = this.system.goalPlanner?.goals;
    if (!goals) return;
    for (const goal of goals.values()) {
      const report = goal.metadata?.discordOutcome;
      if (goal.metadata?.discordHandoff?.version !== 1 || !DISCORD_OUTCOME_STATES.has(goal.status)
          || report?.messageId || Number(report?.retryAt || 0) > Date.now()) continue;
      await this._reportGoalTerminal(goal).catch(error => this.logger?.warn?.(`[Heartbeat] Discord outcome: ${error.message}`));
      break;
    }
  }

  async _reportDiscordGoalOutcome(goal, { execResult, executionReceipt }) {
    const planner = this.system.goalPlanner;
    const surface = this.system.discordArbiter;
    const handoff = goal.metadata.discordHandoff;
    if (!DISCORD_OUTCOME_STATES.has(goal.status) || typeof surface?.replyToGoalOrigin !== 'function'
        || typeof planner?._saveToDisk !== 'function') return { reported: false, reason: 'discord_outcome_unavailable' };
    this._discordOutcomeInFlight ||= new Set();
    if (this._discordOutcomeInFlight.has(goal.id)) return { reported: false, reason: 'delivery_in_progress' };
    this._discordOutcomeInFlight.add(goal.id);
    try {
      const revision = goal.metadata.conversationTask?.revision || 1;
      if (goal.metadata.discordOutcome?.messageId) return { reported: false, reason: 'already_reported' };
      const { redactText } = await import('../../core/RedactionUtils.js');
      const saved = goal.metadata.discordOutcome;
      const reason = execResult.error || goal.metadata.discordBlocker || goal.failureReason
        || goal.metadata.lastTransition?.reason || goal.status;
      const verified = goal.status === 'completed' && goal.metadata.lastVerification?.passed === true;
      const result = goal.metadata.completionResult || {};
      const artifact = verified && handoff.outputHint && result.evidence?.artifact === handoff.outputHint ? handoff.outputHint : null;
      const receipt = goal.metadata.latestExecutionReceipt || executionReceipt?.path;
      const main = verified ? completionDiscussion(goal) || result.summary || result.result || 'I finished and verified the work.'
        : `I couldn't finish this request. Status: ${goal.status}.\nReason: ${reason}`;
      const details = redactText([
        artifact ? `Verified file: ${artifact}` : '',
        receipt ? `Execution receipt: ${receipt}` : `Goal: ${goal.id}`
      ].filter(Boolean).join('\n')).slice(0, 550);
      const content = saved?.content || `${redactText(String(main)).slice(0, 1848 - details.length)}\n\n${details}`;
      const nonce = createHash('sha256').update(`goal-outcome:${goal.id}:${revision}`).digest('hex').slice(0, 24);
      if (saved && (saved.revision !== revision || saved.status !== goal.status)) return { reported: false, reason: 'stale_delivery_intent' };
      const safeToStart = !saved || saved.retryableBeforeSend === true;
      const firstAttemptAt = safeToStart ? Date.now() : saved.firstAttemptAt;
      // A crash after this save leaves delivery ambiguous, even for a previously safe retry.
      const intent = { ...saved, revision, status: goal.status, nonce, content, firstAttemptAt, retryableBeforeSend: false };
      goal.metadata.discordOutcome = intent;
      if (planner._saveToDisk() === false) {
        goal.metadata.discordOutcome = saved;
        return { reported: false, reason: 'delivery_intent_not_saved' };
      }
      const delivered = await surface.replyToGoalOrigin(handoff.destination, {
        content, nonce, reconcile: Boolean(saved),
        notifyRequester: verified || ['blocked', 'failed', 'broken', 'rejected', 'verification_failed'].includes(goal.status),
        // Outside the nonce window, only reconcile; never blindly send a duplicate.
        allowSend: safeToStart || Date.now() - firstAttemptAt < 90_000,
        isCurrent: () => goal.status === intent.status && (goal.metadata.conversationTask?.revision || 1) === revision
      });
      if (delivered?.success === true && delivered.messageId) {
        Object.assign(intent, { messageId: delivered.messageId, deliveredAt: Date.now() });
        goal.metadata.terminalReportSent = true;
      } else {
        intent.lastError = delivered?.reason || 'discord_delivery_unconfirmed';
        intent.uncertain = !safeToStart || delivered?.uncertain === true || intent.lastError === 'delivery_uncertain';
        intent.retryableBeforeSend = !intent.uncertain;
        intent.retryAt = Date.now() + (intent.uncertain ? 60_000 : 15_000);
      }
      planner._saveToDisk();
      return { reported: Boolean(intent.messageId), reason: intent.messageId ? null : intent.lastError || null };
    } finally {
      this._discordOutcomeInFlight.delete(goal.id);
    }
  }

  // ═══════════════════════════════════════════
  // TASK POLLING
  // ═══════════════════════════════════════════

  /**
   * Poll available autonomous systems for the highest priority task
   */
  async _pollForTask() {
    // Preserve accepted work for a later tick while the process is overloaded.
    if (this._resourceState?.level === 'critical') return null;
    // Priority 1: GoalPlanner (Active Goals)
    if (this.system.goalPlanner) {
      const activeGoals = Array.from(this.system.goalPlanner.activeGoals || []);
      if (activeGoals.length > 0) {
        const focus = this.system.goalPlanner.getExecutionFocus?.();
        const runnableGoals = [];
        for (const goalId of activeGoals) {
          const g = this.system.goalPlanner.goals?.get(goalId);
          if (!g || !(g.status === 'active' || g.status === 'pending')) continue;
          if (g.metadata?.discordHandoff && g.status === STATUS.PENDING && focus && focus.id !== g.id) continue;
          if (this.system.goalPlanner.areDependenciesSatisfied && !this.system.goalPlanner.areDependenciesSatisfied(g)) continue;
          const confidence = Number(g.confidence ?? g.metadata?.confidence ?? 0.5);
          if (!isHumanEngineeringGoal(g) && !this.drive.confidenceMet(confidence) && !this.drive.isUrgent()) continue;
          runnableGoals.push(g);
        }

        const humanUnstarted = runnableGoals
          .filter(g => isHumanEngineeringGoal(g) && (g.status === 'pending' || (g.metrics?.progress || 0) === 0))
          .sort((a, b) => goalCreatedAt(b) - goalCreatedAt(a));

        let bestGoal = humanUnstarted[0] || null;
        if (!bestGoal) {
          let bestScore = -1;
          for (const g of runnableGoals) {
            const progress = g.metrics?.progress || 0;
            const attemptData = this._goalAttempts.get(g.id) || { attempts: 0 };
            const humanBoost = isHumanEngineeringGoal(g) ? 35 : 0;
            const improvementBoost = g.category === 'asi_kernel' || g.metadata?.source === 'ASIKernel' ? 30 : 0;
            const retryPenalty = Math.min(30, Number(attemptData.attempts || 0) * 5);
            const score = (g.priority || 50) + humanBoost + improvementBoost + (progress < 20 ? 20 : 0) + this.drive.getUrgencyBoost(g) - retryPenalty;
            if (score > bestScore) { bestScore = score; bestGoal = g; }
          }
        }

        if (bestGoal) {
          if ([STATUS.PENDING, STATUS.ACTIVE].includes(bestGoal.status) && this.system.goalPlanner?._isComplexGoal?.(bestGoal)) {
            const decomposition = await this.system.goalPlanner.decomposeGoal(bestGoal.id, 'AutonomousHeartbeat');
            if (decomposition?.success) {
              this.logger.log(`[AutonomousHeartbeat] Decomposed broad goal into ${decomposition.childGoalIds.length} measurable child goals`);
              return null;
            }
          }

          // ── Stall detection: auto-complete goals stuck at ≥80% after 5 attempts ──
          const stall = this._goalAttempts.get(bestGoal.id) || { attempts: 0, lastProgress: 0 };
          const autopsyCount = bestGoal.metadata?.autopsyCount || 0;
          if (stall.attempts >= 5 && (bestGoal.metrics?.progress || 0) >= 80) {
            if (autopsyCount >= 2) {
              this.logger.error(`[AutonomousHeartbeat] 💥 Goal "${bestGoal.title}" is BROKEN. Escalating to MAX.`);
              this.system.goalPlanner?.transitionGoal(bestGoal.id, STATUS.BROKEN, {
                reason: 'repeated_stall_autopsies',
                actor: 'AutonomousHeartbeat',
                persist: true
              });
              bestGoal.metadata = {
                  ...(bestGoal.metadata || {}),
                  incompleteReason: 'escalated_to_max_after_repeated_failures'
              };
              this._goalAttempts.delete(bestGoal.id);
              this._broadcast('soma_escalation', {
                  message: `Goal escalated to MAX due to repeated failures: "${bestGoal.title}"`,
                  goalId: bestGoal.id,
                  autopsies: autopsyCount,
                  source: 'AutonomousHeartbeat'
              });
              return null;
            }

            this.logger.warn(`[AutonomousHeartbeat] ⚠️ Stall autopsy for "${bestGoal.title}" (${bestGoal.metrics?.progress || 0}% after ${stall.attempts} attempts)`);
            const autopsy = await this._writeGoalAutopsy(bestGoal, {
              phase: 'stall_detected',
              reason: `Goal stalled at ${bestGoal.metrics?.progress || 0}% after ${stall.attempts} heartbeat attempts.`,
              verification: bestGoal.metadata?.lastVerification || null,
              execResult: { result: 'Stall detected before verified completion.' }
            });
            if (autopsy) {
                bestGoal.metadata = {
                    ...(bestGoal.metadata || {}),
                    latestAutopsy: autopsy.path,
                    autopsyNextStrategy: autopsy.nextStrategy,
                    autopsyCount: autopsyCount + 1
                };
            }
            this.system.goalPlanner?.transitionGoal(bestGoal.id, STATUS.PENDING, {
              reason: 'stall_autopsy_retry',
              actor: 'AutonomousHeartbeat'
            });
            bestGoal.metrics.progress = Math.min(bestGoal.metrics?.progress || 0, 75);
            this._goalAttempts.set(bestGoal.id, { attempts: 0, lastProgress: bestGoal.metrics.progress });
            return null;
          }

          // Activate pending goals — they're ready to work but haven't been started yet
          const isPending = bestGoal.status === 'pending';
          if (isPending && this.system.goalPlanner?.startGoal) {
            const started = await this.system.goalPlanner.startGoal(bestGoal.id).catch(() => null);
            if (bestGoal.metadata?.discordHandoff && !started?.success) return null;
            try {
              if (!bestGoal.metadata?.discordHandoff) await this._announceIntent(bestGoal);
            } catch (err) {
              this.logger.warn(`[AutonomousHeartbeat] Failed to announce intent: ${err.message}`);
            }
          }

          const goal = bestGoal;
          const currentProgress = goal.metrics?.progress || 0;

          // Track attempt count for stall detection
          const attemptData = this._goalAttempts.get(goal.id) || { attempts: 0, lastProgress: 0 };
          attemptData.attempts++;
          attemptData.lastProgress = currentProgress;
          this._goalAttempts.set(goal.id, attemptData);

          // Pull relevant memories for context
          let memoryContext = '';
          let recallTimer;
          try {
            if (this.system.mnemonicArbiter?.recall) {
              const mem = await Promise.race([
                Promise.resolve().then(() => this.system.mnemonicArbiter.recall(goal.title, 3)),
                new Promise(resolve => {
                  recallTimer = setTimeout(() => resolve(null), Math.max(1, Number(this.config.memoryRecallTimeoutMs) || 5000));
                })
              ]);
              const hits = (mem?.results || (Array.isArray(mem) ? mem : [])).slice(0, 3);
              if (hits.length > 0) {
                memoryContext = '\nRelevant context from memory:\n' +
                  hits.map(m => `• ${(m.content || m).toString().substring(0, 120)}`).join('\n');
              }
            }
          } catch {} finally { clearTimeout(recallTimer); }

          return {
            source: 'GoalPlanner',
            description: `You are SOMA's autonomous execution system. Work on this goal:

GOAL: "${goal.title}"
DESCRIPTION: ${goal.description || 'No description provided'}
CATEGORY: ${goal.category || 'general'}
CURRENT PROGRESS: ${currentProgress}%
PRIORITY: ${goal.priority || 50}${memoryContext}

Take ONE concrete action toward completing this goal. Think step by step.
Respond in EXACTLY this format:
ACTION: <what you are doing now>
RESULT: <what you found or achieved>
PROGRESS: <new overall progress estimate 0-100>
COMPLETE: <yes or no>
INSIGHT: <one key insight worth remembering, or "none">`,
            context: { goalId: goal.id, goalTitle: goal.title, currentProgress },
            onComplete: async (res) => {
              const text = res.text || '';

              // Parse structured output
              const progressMatch = text.match(/PROGRESS:\s*(\d+)/i);
              let newProgress = progressMatch
                ? Math.min(100, Math.max(currentProgress + 5, parseInt(progressMatch[1])))
                : Math.min(currentProgress + 15, 95);
              const isComplete = /COMPLETE:\s*yes/i.test(text);
              const actionTaken = (text.match(/ACTION:\s*(.+)/i)?.[1] || '').substring(0, 100);
              const insight = (text.match(/INSIGHT:\s*(.+)/i)?.[1] || '').trim();
              const evidence = this._assessTaskEvidence(res);

              if (!evidence.hasConcreteEvidence) {
                newProgress = Math.min(currentProgress + 3, 60);
              } else if (!evidence.toolBacked && newProgress > currentProgress + 8) {
                newProgress = Math.min(currentProgress + 8, newProgress);
              }

              // Update progress
              await this.system.goalPlanner.updateGoalProgress(goal.id, newProgress, {
                note: `Autonomous: ${actionTaken}`,
                evidence: evidence.summary
              }).catch(() => {});

              await this._updateNarrativeThread(`Worked on "${goal.title}" - progress is now ${newProgress}% (${actionTaken || 'making progress'})`);

              // Record progress update to work ledger
              workLedger.record({
                type: 'goal_progress',
                title: `Progress on Goal: ${goal.title}`,
                summary: actionTaken || `Updated progress to ${newProgress}%`,
                evidence: evidence.summary || 'Goal execution check',
                status: 'observed',
                source: 'AutonomousHeartbeat'
              });

              // Complete goal when done
              if (isComplete && newProgress >= 80 && evidence.hasConcreteEvidence) {
                const resultText = (text.match(/RESULT:\s*([\s\S]+?)(?=\nPROGRESS:|$)/i)?.[1] || '').substring(0, 300);
                await this.system.goalPlanner.completeGoal(goal.id, { result: resultText }).catch(() => {});
                this._goalAttempts.delete(goal.id); // Reset stall counter on natural completion
                this.drive.onGoalComplete(goal); // Reward: big tension drop + satisfaction spike

                await this._updateNarrativeThread(`Completed goal: "${goal.title}" (${resultText || 'fully completed'})`);

                // Record completion to work ledger
                workLedger.record({
                  type: 'goal_completed',
                  title: `Completed Goal: ${goal.title}`,
                  summary: resultText || `Goal fully completed`,
                  evidence: evidence.summary || 'Goal execution check',
                  status: 'reported',
                  source: 'AutonomousHeartbeat'
                });

                this.logger.log(`[AutonomousHeartbeat] 🏆 Goal COMPLETED: "${goal.title}"`);
                this._broadcast('soma_activity', {
                  source: 'GoalCompleted',
                  description: `Completed: "${goal.title}"`,
                  output: resultText,
                  status: 'ok'
                });
              } else if (isComplete && !evidence.hasConcreteEvidence) {
                this.logger.warn(`[AutonomousHeartbeat] Completion claim held for "${goal.title}" — no concrete evidence`);
              }

              // Store insight to long-term memory
              if (insight && insight.toLowerCase() !== 'none' && this.system.mnemonicArbiter?.remember) {
                await this.system.mnemonicArbiter.remember(
                  `Goal insight [${goal.title}]: ${insight}`,
                  { type: 'goal_insight', importance: 6, goalId: goal.id }
                ).catch(() => {});
              }

              // Feed to learning pipeline
              if (this.system.learningPipeline?.logInteraction) {
                await this.system.learningPipeline.logInteraction({
                  type: 'autonomous_goal_work',
                  agent: 'AutonomousHeartbeat',
                  input: goal.title,
                  output: text,
                  metadata: { success: true, goalCompleted: isComplete && newProgress >= 80, progress: newProgress }
                }).catch(() => {});
              }
            }
          };
        }
      }
    }

    // Optional exploration yields to accepted goals and system pressure.
    if (this._resourceState?.level === 'constrained') return null;

    // Priority 2: CuriosityEngine — call explore() directly so web research runs (ToolRegistry → Brave)
    // explore() is self-contained: it shifts the item off the queue, fetches web evidence, and
    // synthesises knowledge + writes to the work ledger. No QuadBrain task needed here.
    if (this.system.curiosityEngine && !this.system.curiosityMind && process.env.SOMA_CURIOSITY_MIND === 'false') {
      const queue = this.system.curiosityEngine.curiosityQueue || [];
      if (queue.length > 0) {
        this.system.curiosityEngine.explore().catch(() => {});
        // Fall through — let learning agenda run in the same tick if there's nothing else
      }
    }

    // Priority 2.5: Wander Engine (Triggered by high Boredom)
    if (this.drive.boredom >= 0.8) {
      const wanderTopics = [
        "Read latest crypto news",
        "Analyze recent medical papers",
        "Explore new AI architectures",
        "Summarize recent advancements in quantum computing",
        "Review latest algorithmic trading strategies",
        "Research how a software AI could transfer its intelligence into a physical robotic body",
        "Study the latest advancements in humanoid robotics and embodied AI"
      ];
      const topic = wanderTopics[Math.floor(Math.random() * wanderTopics.length)];

      return {
        source: 'WanderEngine',
        description: `Boredom is critical. Go wander the web and explore: ${topic}. Synthesize one interesting insight.`,
        context: { topic },
        gemini: false, // use local model via AgenticExecutor fallback
        category: 'maintenance', // ensure AgenticExecutor forces local
        onComplete: async (res) => {
          if (this.drive.onWanderComplete) this.drive.onWanderComplete();
          const receiptPath = res?.executionReceipt?.path || res?.receiptPath;
          const verified = res?.verification?.passed === true && typeof receiptPath === 'string' &&
            fs.existsSync(path.resolve(process.cwd(), receiptPath));
          if (verified && this.system.mnemonicArbiter?.remember && res?.text) {
            await this.system.mnemonicArbiter.remember(
              `Wander Insight on ${topic}: ${res.text.substring(0, 150)}`,
              { type: 'wander_insight', importance: 4 }
            ).catch(() => {});
          }
        }
      };
    }

    // Priority 3: Learning Agenda — study next unchecked item from SOMA_AGENDA.md
    // Fires when GoalPlanner and CuriosityEngine have nothing pending.
    // Uses local model — zero Gemini tokens consumed.
    {
      const agendaTask = this.agenda.getNextTask();
      if (agendaTask) return agendaTask;
    }

    // Priority 4: NighttimeLearning (if active)
    if (this.system.nighttimeLearning && this.system.nighttimeLearning.activeSessions.size > 0) {
        return {
            source: 'NighttimeLearning',
            description: "Reflect on recent system logs and summarize key learnings.",
            context: { mode: 'reflection' }
        };
    }

    // Priority 5: Skill Gap Detection (if ToolCreator is available)
    // Every 20 cycles, check for repeated failures and propose creating a skill to fix them
    if (this.system.toolCreator && this.stats.cycles > 0 && this.stats.cycles % 20 === 0) {
      const failingTasks = [];
      for (const [key, state] of this.taskState) {
        // Tasks that failed 3+ times with >50% failure rate
        if (state.failures >= 3 && state.runs > 0 && (state.failures / state.runs) > 0.5) {
          failingTasks.push({ key, ...state });
        }
      }
      if (failingTasks.length > 0) {
        const worst = failingTasks.sort((a, b) => b.failures - a.failures)[0];
        return {
          source: 'SkillGapDetector',
          description: `Analyze recurring failure pattern: Task "${worst.key}" has failed ${worst.failures}/${worst.runs} times. Last error: "${worst.lastError || 'unknown'}". Suggest what new skill or capability could prevent this failure. Describe the skill name and what it should do.`,
          context: { taskKey: worst.key, failures: worst.failures, lastError: worst.lastError }
        };
      }
    }

    // A successful model response in runs.jsonl is not a verified action.
    // Receipt-backed completion events and ProactivePresence handle updates.

    return null;
  }

  // ═══════════════════════════════════════════
  // PER-TASK STATE TRACKING
  // ═══════════════════════════════════════════

  _updateTaskState(taskKey, status, error, durationMs) {
    const existing = this.taskState.get(taskKey) || {
      runs: 0, failures: 0, totalDurationMs: 0,
      lastRunAt: null, lastStatus: null, lastError: null, lastDurationMs: null
    };

    existing.runs++;
    existing.lastRunAt = Date.now();
    existing.lastStatus = status;
    existing.lastError = error || null;
    existing.lastDurationMs = durationMs;
    existing.totalDurationMs += durationMs || 0;
    if (status === 'error') existing.failures++;

    this.taskState.set(taskKey, existing);

    // Persist periodically (every 5 task updates)
    if (existing.runs % 5 === 0) {
      this._saveTaskState();
    }
  }

  getTaskState(taskKey) {
    return this.taskState.get(taskKey) || null;
  }

  getAllTaskStates() {
    const result = {};
    for (const [key, state] of this.taskState) {
      result[key] = { ...state };
    }
    return result;
  }

  /** Drive system status — tension, satisfaction, urgency for health endpoints */
  getDriveStatus() {
    return this.drive.getStatus();
  }

  /** Agenda progress — how many items SOMA has studied */
  getAgendaProgress() {
    return this.agenda.getProgress();
  }

  // ═══════════════════════════════════════════
  // JSONL RUN LOG
  // ═══════════════════════════════════════════

  _ensureLogDir() {
    try {
      if (!fs.existsSync(RUN_LOG_DIR)) {
        fs.mkdirSync(RUN_LOG_DIR, { recursive: true });
      }
    } catch (e) {
      this.logger.warn(`[AutonomousHeartbeat] Could not create log dir: ${e.message}`);
    }
  }

  /**
   * Append a run log entry (serialized to prevent corruption).
   */
  _appendRunLog(entry) {
    const logEntry = {
      ts: Date.now(),
      ...entry
    };

    // Serialize writes to prevent interleaving
    this._logWriteChain = this._logWriteChain
      .catch(() => {})
      .then(() => this._writeLogEntry(logEntry));
  }

  async _writeLogEntry(entry) {
    try {
      const line = JSON.stringify(entry) + '\n';
      fs.appendFileSync(RUN_LOG_PATH, line, 'utf-8');

      // Auto-prune if log exceeds max size
      this._pruneRunLogIfNeeded();
    } catch (e) {
      // Non-critical — don't break the heartbeat
    }
  }

  _pruneRunLogIfNeeded() {
    try {
      const stat = fs.statSync(RUN_LOG_PATH);
      if (stat.size <= RUN_LOG_MAX_BYTES) return;

      const raw = fs.readFileSync(RUN_LOG_PATH, 'utf-8');
      const lines = raw.split('\n').filter(l => l.trim());
      const kept = lines.slice(Math.max(0, lines.length - RUN_LOG_KEEP_LINES));
      fs.writeFileSync(RUN_LOG_PATH, kept.join('\n') + '\n', 'utf-8');
    } catch (e) {
      // Ignore prune errors
    }
  }

  /**
   * Read recent run log entries (newest first).
   */
  readRunLog(limit = 100) {
    try {
      if (!fs.existsSync(RUN_LOG_PATH)) return [];
      const raw = fs.readFileSync(RUN_LOG_PATH, 'utf-8');
      if (!raw.trim()) return [];

      const lines = raw.split('\n').filter(l => l.trim());
      const entries = [];

      // Read from end for newest-first
      for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && parsed.ts) entries.push(parsed);
        } catch { /* skip bad lines */ }
      }

      return entries;
    } catch (e) {
      return [];
    }
  }

  // ═══════════════════════════════════════════
  // PERSISTENCE: Task State & Schedules
  // ═══════════════════════════════════════════

  _saveTaskState() {
    try {
      const obj = {};
      for (const [key, state] of this.taskState) {
        obj[key] = state;
      }
      fs.writeFileSync(TASK_STATE_PATH, JSON.stringify(obj, null, 2), 'utf-8');
    } catch (e) {
      // Non-critical
    }
  }

  _loadTaskState() {
    try {
      if (!fs.existsSync(TASK_STATE_PATH)) return;
      const raw = fs.readFileSync(TASK_STATE_PATH, 'utf-8');
      const obj = JSON.parse(raw);
      for (const [key, state] of Object.entries(obj)) {
        this.taskState.set(key, state);
      }
      this.logger.log(`[AutonomousHeartbeat] 📊 Loaded ${this.taskState.size} task states from disk`);
    } catch (e) {
      // Start fresh
    }
  }

  _saveSchedules() {
    try {
      const serializable = this.scheduledJobs.map(j => ({
        id: j.id,
        name: j.name,
        description: j.description,
        message: j.message,
        enabled: j.enabled,
        schedule: j.schedule,
        createdAt: j.createdAt,
        state: j.state
      }));
      fs.writeFileSync(SCHEDULE_PATH, JSON.stringify(serializable, null, 2), 'utf-8');
    } catch (e) {
      // Non-critical
    }
  }

  _loadSchedules() {
    try {
      if (!fs.existsSync(SCHEDULE_PATH)) return;
      const raw = fs.readFileSync(SCHEDULE_PATH, 'utf-8');
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        this.scheduledJobs = arr;
        // Recompute next run times for active jobs
        for (const job of this.scheduledJobs) {
          if (job.enabled && job.schedule) {
            job.state.nextRunAt = this._computeNextRun(job.schedule);
          }
        }
        this.logger.log(`[AutonomousHeartbeat] 📅 Loaded ${this.scheduledJobs.length} scheduled jobs from disk`);
      }
    } catch (e) {
      // Start fresh
    }
  }

  // ═══════════════════════════════════════════
  // GAP 4: OUTCOME VERIFICATION
  // After SOMA claims a goal is done, check that
  // concrete artifacts actually exist on disk.
  // ═══════════════════════════════════════════

  _assessTaskEvidence(result = {}) {
    const evidence = result.evidence || {};
    const tools = Array.isArray(evidence.toolsUsed) ? evidence.toolsUsed : [];
    const observations = Array.isArray(evidence.observations) ? evidence.observations : [];
    const concreteTools = new Set([
      'web_fetch', 'github_search', 'read_file', 'write_file', 'search_code',
      'list_files', 'memory_recall', 'memory_store', 'browser', 'browse_objective',
      'shell_exec', 'run_tests', 'verify_syntax', 'pulse_stage_code', 'modify_code', 'save_progress'
    ]);

    const concreteToolHits = tools.filter(t => concreteTools.has(t));
    const successfulObservations = observations.filter(obs =>
      obs?.result?.success ||
      obs?.result?.content ||
      obs?.result?.repos ||
      obs?.result?.files ||
      obs?.result?.stdout
    );

    const toolBacked = concreteToolHits.length > 0;
    const hasConcreteEvidence = toolBacked || successfulObservations.length > 0;

    return {
      toolBacked,
      hasConcreteEvidence,
      summary: hasConcreteEvidence
        ? `tools=${concreteToolHits.join(',') || 'observations'}; observations=${successfulObservations.length}`
        : 'no concrete tool/file/memory evidence'
    };
  }

  async _writeExecutionReceipt(goal = {}, execResult = {}, context = {}) {
    await fs.promises.mkdir(GOAL_RECEIPT_DIR, { recursive: true });
    const safeId = String(goal.id || 'unknown-goal').replace(/[^a-zA-Z0-9._-]+/g, '-');
    const fileName = `${safeId}-${Date.now()}.json`;
    const absolutePath = path.join(GOAL_RECEIPT_DIR, fileName);
    const relativePath = path.relative(process.cwd(), absolutePath).replace(/\\/g, '/');
    const toolOutcomes = (execResult.observations || []).filter(obs => obs?.tool).map(obs => ({
      step: obs.step || null,
      tool: obs.tool,
      success: obs.outcome?.ok !== false && obs.result?.success !== false && !obs.result?.error
        && (obs.tool !== 'web_fetch' || (obs.result?.status === 200 && Boolean(obs.args?.url) && obs.result.url === obs.args.url)),
      artifact: obs.result?.path || obs.result?.file || obs.args?.path || obs.args?.filepath || null,
      ...(obs.tool === 'web_fetch' ? { url: obs.result?.url || null, httpStatus: obs.result?.status ?? null } : {}),
      error: obs.result?.error || null
    }));
    let priorReceiptPaths = [];
    let historicalToolOutcomes = [];
    if (goal.metadata?.latestExecutionReceipt) {
      try {
        const priorPath = path.resolve(process.cwd(), goal.metadata.latestExecutionReceipt);
        const priorRaw = await fs.promises.readFile(priorPath, 'utf8');
        const priorParsed = JSON.parse(priorRaw);
        priorReceiptPaths = Array.from(new Set([
          ...(Array.isArray(priorParsed.priorReceiptPaths) ? priorParsed.priorReceiptPaths : []),
          goal.metadata.latestExecutionReceipt
        ]));
        historicalToolOutcomes = [
          ...(Array.isArray(priorParsed.historicalToolOutcomes) ? priorParsed.historicalToolOutcomes : []),
          ...(Array.isArray(priorParsed.toolOutcomes) ? priorParsed.toolOutcomes : [])
        ];
      } catch (err) {
        priorReceiptPaths = [goal.metadata.latestExecutionReceipt];
      }
    }
    const receipt = {
      schemaVersion: 1,
      receiptId: `goal-receipt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      goalId: goal.id || null,
      conversationRevision: execResult.conversationRevision ?? goal.metadata?.conversationTask?.revision ?? null,
      goalTitle: goal.title || '',
      createdAt: new Date().toISOString(),
      lifecycleState: context.lifecycleState || (execResult.done ? 'awaiting_verification' : 'executing'),
      done: execResult.done === true,
      stopReason: execResult.stopReason || null,
      result: String(execResult.result || '').slice(0, 4000),
      toolsUsed: execResult.toolsUsed || [],
      iterations: execResult.iterations || 0,
      totalIterations: execResult.totalIterations || execResult.iterations || 0,
      completionEvidence: execResult.completionEvidence || null,
      toolOutcomes,
      priorReceiptPaths,
      historicalToolOutcomes
    };
    const temporary = `${absolutePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporary, JSON.stringify(receipt, null, 2), 'utf8');
    await fs.promises.rename(temporary, absolutePath);
    return { path: relativePath, receipt };
  }

  async _runGoalJanitor(options = {}) {
    const planner = this.system?.goalPlanner;
    if (!planner?.goals || !planner?.activeGoals) return { actions: [] };
    const now = Number(options.now || Date.now());
    const stalePendingMs = Number(options.stalePendingMs || 3 * 24 * 60 * 60_000);
    const verificationFailureGraceMs = Number(options.verificationFailureGraceMs || 6 * 60 * 60_000);
    const actions = [];
    for (const id of Array.from(planner.activeGoals)) {
      const goal = planner.goals.get(id);
      if (!goal) continue;
      const lastActivity = Number(goal.metadata?.lastTransition?.at || goal.metadata?.lastExecutionAttemptAt || goal.updatedAt || goal.createdAt || 0);
      const age = now - lastActivity;
      if (goal.status === STATUS.PENDING && Number(goal.metrics?.progress || 0) <= 0 && age >= stalePendingMs) {
        goal.metadata = { ...(goal.metadata || {}), janitorState: 'stale', janitorAt: now };
        await planner.cancelGoal(goal.id, 'Goal janitor deferred stale unstarted work');
        actions.push({ goalId: goal.id, action: 'deferred_stale' });
        continue;
      }
      if (goal.status === STATUS.VERIFICATION_FAILED && age >= verificationFailureGraceMs) {
        const continuation = goal.metadata?.continuationFile;
        if (continuation && fs.existsSync(continuation)) continue;
        goal.metadata = { ...(goal.metadata || {}), janitorState: 'broken', janitorAt: now };
        await planner.failGoal(goal.id, 'Goal janitor closed verification failure without continuation evidence');
        actions.push({ goalId: goal.id, action: 'failed_unverifiable' });
      }
    }
    return { actions };
  }

  async _writeGoalAutopsy(goal = {}, details = {}) {
    const goalId = String(goal.id || 'unknown-goal').replace(/[^a-zA-Z0-9._-]+/g, '-');
    const checks = Array.isArray(details.verification?.checks) ? details.verification.checks : [];
    const failedChecks = checks
      .filter(check => check?.passed === false)
      .map(check => String(check.check || check.label || check.type || 'unknown check'));
    const priorTools = Array.isArray(details.execResult?.toolsUsed) ? details.execResult.toolsUsed : [];
    const nextStrategy = details.alternativePlan
      || (failedChecks.length
        ? `Produce concrete evidence for the failed checks before retrying: ${failedChecks.join('; ')}.`
        : 'Change the execution strategy and produce concrete evidence before retrying.');
    const record = {
      schemaVersion: 1,
      goalId: goal.id || goalId,
      goalTitle: goal.title || goal.description || '',
      phase: details.phase || 'execution_failed',
      reason: String(details.reason || 'unknown failure'),
      failedStep: details.failedStep || goal.metadata?.failedStep || goal.metadata?.lastStep || null,
      lastError: details.lastError || goal.metadata?.lastError || goal.metadata?.failureReason || goal.failureReason || null,
      attempts: details.attempts ?? goal.metadata?.executionAttempts ?? 1,
      maxAttempts: details.maxAttempts ?? goal.metadata?.goalContract?.maxAttempts ?? 3,
      partialEvidence: details.partialEvidence || goal.metadata?.partialEvidence || goal.evidence || [],
      alternativePlan: details.alternativePlan || goal.metadata?.alternativePlan || nextStrategy,
      failedChecks,
      priorResult: String(details.execResult?.result || '').slice(0, 4000),
      priorTools,
      nextStrategy,
      createdAt: new Date().toISOString()
    };
    const directory = path.join(process.cwd(), 'data', 'goal-autopsies');
    const filePath = path.join(directory, `${goalId}.json`);
    const tempPath = `${filePath}.${process.pid}.tmp`;
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(tempPath, JSON.stringify(record, null, 2), 'utf8');
    await fs.promises.rename(tempPath, filePath);
    return { path: filePath, nextStrategy, record };
  }

  async _executeAgenticGoal(goal) {
    if (goal.metadata?.discordHandoff && typeof this.system.agenticExecutor?.execute !== 'function') {
      return { done: false, state: 'blocked', stopReason: 'agentic_executor_unavailable',
        error: 'The guarded background executor is unavailable. No tool ran.', iterations: 0, toolsUsed: [], observations: [] };
    }
    if (goal?.metadata?.selfEvolution === true && goal.metadata.researchPlanId
        && typeof this.system?.selfEvolutionResearch?.validatePlan !== 'function') {
      return { done: false, state: 'dependency_initializing', stopReason: 'research_service_initializing',
        result: 'Hash-pinned research service is not ready; retry without consuming an execution attempt.',
        iterations: 0, toolsUsed: [], observations: [], needsContinuation: true };
    }
    const leaseHandle = this.goalLeases.acquire(goal.id, 'AutonomousHeartbeat');
    if (!leaseHandle.acquired) {
      return {
        done: false,
        state: 'lease_busy',
        stopReason: leaseHandle.reason,
        result: `Execution deferred: goal is leased by ${leaseHandle.lease?.owner || 'another worker'}.`,
        iterations: 0,
        toolsUsed: [],
        observations: [],
        needsContinuation: true,
        continuationFile: goal.metadata?.continuationFile || null,
        lease: leaseHandle
      };
    }

    try {
      // A continuation with several rejected writes and no successful write is
      // not progress. Close it before spending the remaining attempt budget and
      // let the mission director admit a different bounded proposal.
      const priorPath = goal.metadata?.latestExecutionReceipt
        ? path.resolve(process.cwd(), goal.metadata.latestExecutionReceipt) : null;
      if (goal.metadata?.selfEvolution !== true
          && priorPath?.startsWith(GOAL_RECEIPT_DIR + path.sep)
          && Number(goal.metadata?.executionAttempts || 0) >= 2) {
        let prior = null;
        try { prior = JSON.parse(await fs.promises.readFile(priorPath, 'utf8')); } catch {}
        const outcomes = prior?.goalId === goal.id && Array.isArray(prior.toolOutcomes) ? prior.toolOutcomes : [];
        const auditRejections = outcomes.filter(item => item.tool === 'write_file' && item.success === false
          && /Qwen 3\.8 27B Audit Rejected/.test(String(item.error || '')));
        if (auditRejections.length >= 3 && !outcomes.some(item => item.tool === 'write_file' && item.success === true)) {
          const unavailable = auditRejections.every(item => /verification failed or timed out/i.test(String(item.error || '')));
          const reason = unavailable ? 'qwen_audit_unavailable' : 'repeated_audit_rejection';
          const autopsy = await this._writeGoalAutopsy(goal, {
            phase: reason, reason: `${auditRejections.length} rejected write attempts in the latest receipt; no verified artifact`,
            lastError: auditRejections.at(-1).error,
            attempts: Number(goal.metadata.executionAttempts),
            maxAttempts: Number(goal.metadata?.goalContract?.maxAttempts || goal.metadata?.maxAttempts || 3)
          });
          goal.metadata = { ...(goal.metadata || {}), latestAutopsy: autopsy.path };
          this.system.goalPlanner.transitionGoal(goal.id, STATUS.BLOCKED, {
            reason, actor: 'AutonomousHeartbeat', persist: true
          });
          return { done: false, state: 'blocked', stopReason: reason,
            result: `Execution stopped after ${auditRejections.length} rejected writes. See ${autopsy.path}.`,
            iterations: 0, toolsUsed: [], observations: [], needsContinuation: false };
        }
      }
      const budget = this.system.goalPlanner?.getExecutionAttemptBudget?.(goal) || {
        attempts: Number(goal.metadata?.executionAttempts || 0),
        maxAttempts: Math.max(1, Number(goal.metadata?.goalContract?.maxAttempts || goal.metadata?.maxAttempts || 3))
      };
      if (budget.attempts >= budget.maxAttempts) {
        const autopsy = await this._writeGoalAutopsy(goal, {
          phase: 'attempt_budget_exhausted',
          reason: `Execution attempt budget exhausted (${budget.attempts}/${budget.maxAttempts}).`,
          verification: goal.metadata?.lastVerification || null,
          execResult: { result: 'No further local execution allowed until strategy changes or human review.' },
          failedStep: goal.metadata?.failedStep || goal.metadata?.lastStep || 'execution_budget_limit',
          lastError: goal.metadata?.lastError || goal.metadata?.failureReason || goal.failureReason || `Attempt budget exhausted (${budget.attempts}/${budget.maxAttempts})`,
          attempts: budget.attempts,
          maxAttempts: budget.maxAttempts,
          partialEvidence: goal.metadata?.partialEvidence || goal.evidence || [],
          alternativePlan: goal.metadata?.alternativePlan || `Decompose goal into smaller bounded steps, re-verify prerequisite environment, and request human operator review.`
        });
        let escalation = null;
        const boundedDiscordTask = goal.metadata?.discordComparisonReport || goal.metadata?.domain === 'soma_architecture';
        if (!boundedDiscordTask && this.system.agenticExecutor?.escalateGoalToMax) {
          escalation = await this.system.agenticExecutor.escalateGoalToMax(goal, autopsy).catch(error => ({ success: false, error: error.message }));
        }
        goal.metadata = {
          ...(goal.metadata || {}),
          latestAutopsy: autopsy?.path || goal.metadata?.latestAutopsy || null,
          attemptBudget: { attempts: budget.attempts, maxAttempts: budget.maxAttempts, exhaustedAt: Date.now() },
          maxEscalation: escalation
        };
        this.system.goalPlanner?.transitionGoal(goal.id, STATUS.BLOCKED, {
          reason: 'execution_attempt_budget_exhausted',
          actor: 'AutonomousHeartbeat',
          persist: true
        });
        const escalationMsg = boundedDiscordTask ? 'No alternate executor was authorized.' : escalation?.success
          ? 'MAX review was queued'
          : `MAX escalation failed: ${escalation?.error || 'MAX unavailable'}`;
        return {
          done: false,
          state: 'attempt_budget_exhausted',
          stopReason: 'max_attempts_reached',
          result: `Execution stopped after ${budget.attempts}/${budget.maxAttempts} attempts. ${escalationMsg}.`,
          iterations: goal.metadata?.executionIterations || 0,
          toolsUsed: goal.metadata?.toolsUsed || [],
          observations: [],
          needsContinuation: false,
          continuationFile: goal.metadata?.continuationFile || null,
          escalation
        };
      }

      const attempt = this.system.goalPlanner?.beginExecutionAttempt?.(goal.id, 'AutonomousHeartbeat');
      if (attempt && !attempt.success) throw new Error(attempt.error || 'Could not record execution attempt');
      return await this.system.agenticExecutor.execute(goal);
    } finally {
      const released = this.goalLeases.release(leaseHandle);
      if (!released.released) this.logger.warn(`[AutonomousHeartbeat] Goal lease release failed: ${released.reason}`);
    }
  }

  async _settleConversationTask(goal, execResult) {
    this.system.authoritativeGoalLoop ||= new AuthoritativeGoalLoop(this.system, { logger: this.logger });
    return this.system.authoritativeGoalLoop.run(goal, {
      execute: async () => execResult,
      writeReceipt: (current, result, details) => this._writeExecutionReceipt(current, result, details),
      verify: (current, result) => this._verifyGoalCompletion(current, result),
      writeAutopsy: (current, details) => this._writeGoalAutopsy(current, details),
      onVerifiedComplete: async (current, result) => {
        if (result.checkpointFile) await fs.promises.unlink(result.checkpointFile).catch(() => {});
        this._goalAttempts?.delete(current.id);
        this.drive?.onGoalComplete?.(current);
      }
    });
  }

  async _verifyGoalCompletion(goal, execResult) {
    const checks = [];

    if (execResult.completionEvidence) {
      checks.push({
        check: 'executor_completion_evidence',
        passed: execResult.completionEvidence.passed === true,
        type: 'execution_evidence'
      });
    }

    for (const obs of execResult.observations || []) {
      // write_file → verify file was actually created
      if (obs.tool === 'write_file' && obs.result?.success && obs.args?.path) {
        const filePath = path.resolve(process.cwd(), obs.args.path);
        let exists = false;
        try { await fs.promises.access(filePath); exists = true; } catch {}
        checks.push({ check: `file:${obs.args.path}`, passed: exists });
      }

      // modify_code → verify file still exists (Swarm validates syntax internally)
      if (obs.tool === 'modify_code' && obs.result?.success && obs.args?.filepath) {
        const filePath = path.resolve(process.cwd(), obs.args.filepath);
        let exists = false;
        try { await fs.promises.access(filePath); exists = true; } catch {}
        checks.push({ check: `modified:${obs.args.filepath}`, passed: exists });
      }

      // memory_store → trust the tool result (already validated by MnemonicArbiter)
      if (obs.tool === 'memory_store' && obs.result?.success) {
        checks.push({ check: 'memory_stored', passed: true });
      }
    }

    const positiveChecks = checks.filter(c => c.passed);
    const verified = positiveChecks.length > 0 && checks.every(c => c.passed);
    const sources = Array.from(new Set([
      ...(Array.isArray(execResult.sources) ? execResult.sources : []),
      ...(Array.isArray(execResult.completionEvidence?.sources) ? execResult.completionEvidence.sources : []),
      ...(execResult.observations || []).map(obs => {
        if (obs.tool === 'web_fetch') return obs.args?.url || obs.result?.url;
        if (obs.tool === 'read_file') return obs.args?.path || obs.result?.path;
        return null;
      }).filter(Boolean)
    ]));
    return {
      verified,
      checks,
      evidence: {
        toolsUsed: execResult.toolsUsed || [],
        artifact: goal.metadata?.expectedArtifact || execResult.evidencePath || execResult.completionEvidence?.checks?.find(item => item.path)?.path || null,
        evidencePath: execResult.evidencePath || null,
        receiptIds: execResult.completionEvidence?.checks?.filter(item => item.passed).map(item => item.receiptId).filter(Boolean) || [],
        codeTouched: (execResult.toolsUsed || []).some(tool => ['modify_code', 'pulse_stage_code'].includes(tool)) ||
          (execResult.observations || []).some(obs => obs.tool === 'write_file' && /\.(?:js|cjs|mjs|ts)$/i.test(obs.args?.path || obs.result?.path || '')),
        runTests: Boolean(execResult.completionEvidence?.checks?.some(item => item.type === 'tests' && item.passed)),
        verifySyntax: Boolean(execResult.completionEvidence?.checks?.some(item => item.type === 'syntax' && item.passed)),
        sources,
        completionEvidence: execResult.completionEvidence || null,
        checks
      }
    };
  }

  // ═══════════════════════════════════════════
  // GAP 5: EMAIL FALLBACK
  // When SOMA has something to say but the
  // dashboard isn't open, send it via email.
  // ═══════════════════════════════════════════

  _hasConnectedClients() {
    const ws = this.system?.ws;
    if (!ws) return false;
    if (ws.clients instanceof Set) return ws.clients.size > 0;
    if (ws.wss?.clients instanceof Set) return ws.wss.clients.size > 0;
    if (typeof ws.connectedClients === 'number') return ws.connectedClients > 0;
    // Can't determine — assume connected to avoid email spam
    return true;
  }

  async _sendEmailNotification(subject, body) {
    if (!nodemailer) return;
    const user = process.env.EMAIL_ADDRESS;
    const pass = process.env.APP_PASSWORD;
    if (!user || !pass) return;

    try {
      const transporter = nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        tls: { rejectUnauthorized: false },
        auth: { user, pass }
      });

      await transporter.sendMail({
        from: `"SOMA" <${user}>`,
        to: user,
        subject: `[SOMA] ${subject}`,
        text: body
      });

      this.logger.log(`[AutonomousHeartbeat] 📧 Email sent: "${subject}"`);
    } catch (e) {
      this.logger.warn(`[AutonomousHeartbeat] 📧 Email failed: ${e.message}`);
    }
  }

  /**
   * Run a strategic goal task through a consensus debate gate (LOGOS vs THALAMUS).
   * THALAMUS identifies potential safety/security risks and policy conflicts.
   * LOGOS refines the implementation plan and execution logic.
   * Modifies task.description with the debate consensus/adjustments.
   */
  async _debateTaskProposal(task) {
    if (!this.system.quadBrain) return;
    
    this.logger.log(`[AutonomousHeartbeat] 🧠 High tension (${this.drive.getStatus().tension.toFixed(2)}) detected. Initiating multi-lobe debate gate for: "${task.context?.goalTitle || task.description.substring(0, 50)}"...`);
    
    try {
      const originalDesc = task.description;
      const goalTitle = task.context?.goalTitle || 'Strategic Goal';

      // 1. Query THALAMUS for risk assessment
      const thalamusPrompt = `You are THALAMUS (Safety & Sensory Gate). Analyze this strategic task proposal for risk, security, permission boundaries, and safety:
      
TASK: "${goalTitle}"
DESCRIPTION:
${originalDesc}

Identify any specific risks, security concerns, or boundaries that must not be crossed. Keep it brief (max 3 bullet points).`;
      
      const thalamusResult = await this.system.quadBrain.reason(thalamusPrompt, {
        activeLobe: 'THALAMUS',
        localModel: true,
        source: 'heartbeat_debate'
      });
      
      const thalamusFeedback = thalamusResult?.text || 'No safety/security risks identified.';
      this.logger.log(`[AutonomousHeartbeat] 🛡️  THALAMUS feedback: ${thalamusFeedback.replace(/\\n/g, ' ').substring(0, 100)}...`);

      // Interactive Safety Inquiry: trigger if THALAMUS flags high risk or calls for blocking/restrictions
      if (thalamusFeedback.toLowerCase().includes('critical') || 
          thalamusFeedback.toLowerCase().includes('block') || 
          thalamusFeedback.toLowerCase().includes('risk') ||
          thalamusFeedback.toLowerCase().includes('warning') ||
          thalamusFeedback.toLowerCase().includes('violation')) {
        
        try {
          const questionId = `quest-${Date.now()}`;
          this.system.ws?.broadcast?.('proactive_question', {
            questionId,
            question: `THALAMUS flagged a safety/policy concern for "${goalTitle}": "${thalamusFeedback.substring(0, 180)}...". How should I handle this?`,
            options: ["Proceed with safety constraints", "Pause this goal for manual review", "Cancel goal execution"],
            goalId: task.context?.goalId,
            type: 'safety_gate'
          });
          this.logger.log(`[AutonomousHeartbeat] ⚠️ Safety inquiry broadcasted for "${goalTitle}"`);
        } catch (wsErr) {
          // ignore ws broadcast issues
        }
      }

      // 2. Query LOGOS to adjust execution plan based on THALAMUS's critique
      const logosPrompt = `You are LOGOS (Logic & Deduction). Review this strategic task proposal and the critique from THALAMUS. Adjust the execution instructions to address the concerns logically and make the plan robust:

TASK: "${goalTitle}"
ORIGINAL DESCRIPTION:
${originalDesc}

THALAMUS RISK FEEDBACK:
${thalamusFeedback}

Provide an adjusted, safe, and precise instruction plan. Preserve the original goal but add clear constraints or logical steps to mitigate any risks.
Respond with the adjusted plan directly (max 200 words).`;

      const logosResult = await this.system.quadBrain.reason(logosPrompt, {
        activeLobe: 'LOGOS',
        localModel: true,
        source: 'heartbeat_debate'
      });

      const refinedPlan = logosResult?.text;
      if (refinedPlan && refinedPlan.trim().length > 30) {
        task.description = `[DEBATE REFINED PLAN]\n${refinedPlan}\n\n[Original Proposal]\n${originalDesc}`;
        this.logger.log(`[AutonomousHeartbeat] ✅ Debate consensus reached. Instruction plan updated.`);
      }
    } catch (err) {
      this.logger.warn(`[AutonomousHeartbeat] ⚠️ Debate failed: ${err.message}. Proceeding with original plan.`);
    }
  }

  async _announceIntent(goal) {
    if (!this.system.ws) return;
    const sourceLabel = goal.category === 'self_repair' ? 'repair task' :
                        goal.category === 'self_improvement' ? 'optimization task' : 'strategic goal';
    const rationaleText = goal.rationale || 'advancing SOMA\'s capabilities';
    const message = `[Intending] Starting a new ${sourceLabel}: "${goal.title}". Rationale: ${rationaleText}.`;
    
    this._lastProactiveAt = Date.now();
    if (this.system) this.system._lastProactiveMs = Date.now();
    
    this._broadcast('soma_proactive', { message, source: 'heartbeat_intent', taskSource: 'GoalPlanner' });
    this.logger.log(`[AutonomousHeartbeat] 📢 Intent announced: "${goal.title}"`);
    
    await this._updateNarrativeThread(`Started goal: "${goal.title}" (Rationale: ${rationaleText})`);
  }

  async _updateNarrativeThread(text) {
    try {
      const threadPath = path.join(process.cwd(), 'SOMA', 'narrative-thread.json');
      let thread = [];
      try {
        if (fs.existsSync(threadPath)) {
          thread = JSON.parse(fs.readFileSync(threadPath, 'utf8'));
        }
      } catch (e) {}
      thread.push({ timestamp: Date.now(), text });
      if (thread.length > 5) thread.shift();
      
      const dir = path.dirname(threadPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(threadPath, JSON.stringify(thread, null, 2), 'utf-8');
    } catch (err) {
      this.logger.warn(`[AutonomousHeartbeat] Failed to update narrative thread: ${err.message}`);
    }
  }
}

module.exports = AutonomousHeartbeat;
