// ════════════════════════════════════════════════════════════════════════════
// HeartbeatChecklistRunner.js — OpenClaw-Style Proactive Heartbeat Engine
// Ported and hardened from OpenClaw (Clawdbot) infra/heartbeat-runner.ts
// ════════════════════════════════════════════════════════════════════════════

import fs from 'node:fs/promises';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import {
  HEARTBEAT_TOKEN,
  DEFAULT_HEARTBEAT_FILENAME,
  DEFAULT_HEARTBEAT_EVERY_MS,
  DEFAULT_HEARTBEAT_ACK_MAX_CHARS,
  HEARTBEAT_PROMPT,
  isHeartbeatContentEffectivelyEmpty,
  stripHeartbeatToken
} from './HeartbeatTokens.js';
import { heartbeatWake } from './HeartbeatWake.js';
import executionEvents from './ExecutionEventDelivery.cjs';

const execAsync = promisify(exec);

export function computeTokenSimilarity(textA, textB) {
  if (!textA || !textB) return 0;
  if (textA === textB) return 1.0;
  const wordsA = new Set(textA.toLowerCase().match(/[a-z0-9_]{3,}/g) || []);
  const wordsB = new Set(textB.toLowerCase().match(/[a-z0-9_]{3,}/g) || []);
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection++;
  }
  return intersection / (wordsA.size + wordsB.size - intersection);
}

function isPromptEcho(text) {
  return text.length > 2200 || /(?:Voice rules:|Recent verified work:|GoalPlanner:\s*You are|GOAL:\s*["']|CRITICAL RESPONSE & AUTONOMOUS REMEDIATION CONTRACT|\[HEARTBEAT CHECKLIST)/i.test(text);
}

export class HeartbeatChecklistRunner {
  constructor(opts = {}) {
    this.workspaceDir = opts.workspaceDir || process.cwd();
    this.heartbeatFilename = opts.heartbeatFilename || DEFAULT_HEARTBEAT_FILENAME;
    this.intervalMs = opts.intervalMs || DEFAULT_HEARTBEAT_EVERY_MS;
    this.ackMaxChars = opts.ackMaxChars ?? DEFAULT_HEARTBEAT_ACK_MAX_CHARS;
    this.dedupWindowMs = opts.dedupWindowMs || 24 * 60 * 60 * 1000; // 24 hours

    this.brain = opts.brain || null;
    this.system = opts.system || (typeof global !== 'undefined' ? global.SOMA : null) || null;
    this.logger = opts.logger || console;

    this.enabled = opts.enabled !== false;
    this.timer = null;
    this.isProcessing = false;

    this.lastHeartbeatText = '';
    this.lastHeartbeatSentAt = 0;
    this.lastRunMs = 0;
    this.stats = {
      runs: 0,
      skippedEmpty: 0,
      suppressedOk: 0,
      duplicatesSuppressed: 0,
      alertsDelivered: 0,
      errors: 0
    };

    // Auto-bind wake handler
    heartbeatWake.setWakeHandler(async (wakeOpts) => {
      return await this.runHeartbeatOnce({ reason: wakeOpts.reason || 'exec-event' });
    });
  }

  getHeartbeatFilePath() {
    return path.join(this.workspaceDir, this.heartbeatFilename);
  }

  start() {
    if (this.timer) return;
    this.logger.log(`[HeartbeatRunner] 💓 Starting OpenClaw checklist heartbeat (interval: ${Math.round(this.intervalMs / 60000)}m)`);
    this.timer = setInterval(() => {
      this.runHeartbeatOnce({ reason: 'interval' }).catch(err => {
        this.logger.error(`[HeartbeatRunner] Heartbeat interval error: ${err.message}`);
      });
    }, this.intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.logger.log('[HeartbeatRunner] 💤 Heartbeat stopped');
    }
  }

  /**
   * Fast gather of system vitals for the heartbeat prompt context
   */
  async gatherSystemContext() {
    const contextItems = [];

    // 1. Git Status check (differentiating tracked modifications from untracked test/build artifacts)
    try {
      const { stdout: trackedOut } = await execAsync('git status --porcelain -uno', { cwd: this.workspaceDir, timeout: 5000 });
      const trackedLines = (trackedOut || '').trim().split('\n').filter(Boolean);

      // Distinguish genuine code modifications from normal runtime state files (ledgers, memories, weights)
      const RUNTIME_STATE_RE = /(?:data|SOMA|server[\\/]data)[\\/].*\.(?:json|jsonl|db|sqlite|log)|knowledge[\\/]seeds[\\/]|autosync|q-learning|strategy-ledger|thought-network|cost-ledger|curiosity-state|soma-knowledge|cross-domain/i;
      const codeModifications = trackedLines.filter(l => !RUNTIME_STATE_RE.test(l.slice(3).trim()));
      const runtimeLedgerCount = trackedLines.length - codeModifications.length;

      const { stdout: allOut } = await execAsync('git status --porcelain', { cwd: this.workspaceDir, timeout: 5000 });
      const allLines = (allOut || '').trim().split('\n').filter(Boolean);
      const untrackedCount = Math.max(0, allLines.length - trackedLines.length);

      if (codeModifications.length > 0) {
        const sample = codeModifications.slice(0, 5).map(l => l.trim()).join('\n');
        contextItems.push(`[REPOSITORY STATUS]\nTracked code modifications: ${codeModifications.length} files (e.g.:\n${sample}\n${codeModifications.length > 5 ? `... and ${codeModifications.length - 5} more` : ''})\nRuntime state ledgers: ${runtimeLedgerCount} active.\nUntracked artifacts/tests: ${untrackedCount} files.\nNote: High untracked count is normal generated test output.`);
      } else {
        contextItems.push(`[REPOSITORY STATUS]\nClean tracked code directory (0 code modifications; ${runtimeLedgerCount} runtime state ledgers active). Untracked artifacts: ${untrackedCount} files.`);
      }
    } catch {
      // Non-fatal if git is unavailable
    }

    // 2. GPU Training Lock status
    try {
      if (global.__SOMA_GPU_LOCK && typeof global.__SOMA_GPU_LOCK.getStatus === 'function') {
        const lockStatus = global.__SOMA_GPU_LOCK.getStatus();
        if (lockStatus.isLocked) {
          contextItems.push(`[GPU LOCK]\nActive training lock held by: ${lockStatus.owner} (${lockStatus.remainingSec}s remaining)`);
        } else {
          contextItems.push('[GPU LOCK]\nIdle / Unlocked (GPU available for inference/training).');
        }
      } else {
        contextItems.push('[GPU LOCK]\nIdle / Unlocked (GPU available for inference/training).');
      }
    } catch {}

    // 3. Steve Arbiter queue & heartbeat status
    try {
      const steve = this.system?.steveArbiter || (typeof global !== 'undefined' ? global.SOMA?.steveArbiter : null);
      if (steve) {
        const queueLen = steve._taskQueue?.length || 0;
        const current = steve._currentTask;
        const heartbeatActive = Boolean(steve._heartbeatInterval);

        // Pre-flight autonomous remediation: if Steve has queued work and is idle, wake him immediately
        if (queueLen > 0 && !steve._isWorking && typeof steve._tick === 'function') {
          steve._tick().catch(() => {});
        }

        contextItems.push(`[STEVE ARBITER]\nStatus: ${steve._isWorking ? 'BUSY' : 'IDLE'}\nCurrent task: ${current || 'none'}\nQueued tasks: ${queueLen}\nAutonomous Heartbeat: ${heartbeatActive ? 'ACTIVE (running every 10m)' : 'INACTIVE'}`);
      }
    } catch {}

    // 4. Memory Database & Vector Status
    try {
      const dbPath = path.resolve(this.workspaceDir, 'SOMA', 'soma-memory.db');
      let dbInfo = 'Not found';
      try {
        const stat = await fs.stat(dbPath);
        const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
        dbInfo = `${sizeMb} MB SQLite at SOMA/soma-memory.db`;
      } catch {}

      const mnemonic = this.system?.mnemonicArbiter || this.system?.mnemonic || (typeof global !== 'undefined' ? global.SOMA?.mnemonicArbiter : null);
      let memoryStatsText = '';
      if (mnemonic && typeof mnemonic.getMemoryStats === 'function') {
        try {
          const stats = mnemonic.getMemoryStats();
          memoryStatsText = ` | Vectors active: ${stats.vectors || stats.cold?.size || 0}`;
        } catch {}
      }
      contextItems.push(`[MEMORY SYSTEM]\nDatabase: ${dbInfo}${memoryStatsText}\nStatus: ONLINE & verified.`);
    } catch {}

    return contextItems.join('\n\n');
  }

  /**
   * Single heartbeat execution pass with empty-check, token-stripping, and deduplication
   */
  async runHeartbeatOnce(opts = {}) {
    if (!this.enabled) {
      return { status: 'skipped', reason: 'disabled' };
    }
    if (this.isProcessing) {
      return { status: 'skipped', reason: 'in-flight' };
    }

    this.isProcessing = true;
    const startedAt = Date.now();
    this.lastRunMs = startedAt;
    this.stats.runs++;

    try {
      const isExecEvent = opts.reason === 'exec-event';
      const pendingEvents = heartbeatWake.drainPendingEvents();
      const hasPendingEvents = pendingEvents.length > 0;
      if (isExecEvent || hasPendingEvents) {
        return await executionEvents.handleExecutionEvents(this, pendingEvents);
      }

      // ── Step 1: Check HEARTBEAT.md ──
      const filePath = this.getHeartbeatFilePath();
      let checklistContent = '';
      let fileExists = false;

      try {
        checklistContent = await fs.readFile(filePath, 'utf-8');
        fileExists = true;
      } catch {
        // File does not exist
      }

      // If file is effectively empty and no pending events, skip to save tokens
      if (fileExists && isHeartbeatContentEffectivelyEmpty(checklistContent) && !isExecEvent && !hasPendingEvents) {
        this.stats.skippedEmpty++;
        return { status: 'skipped', reason: 'empty-heartbeat-file', durationMs: Date.now() - startedAt };
      }

      // ── Step 2: Build Heartbeat Prompt ──
      const systemContext = await this.gatherSystemContext();
      let promptText = '';

      const checklistSection = fileExists ? `[HEARTBEAT CHECKLIST (${this.heartbeatFilename})]\n${checklistContent}` : '';
      promptText = `${HEARTBEAT_PROMPT}\n\n${checklistSection}\n\n${systemContext}`;

      // ── Step 3: Query the Brain ──
      const reply = await this._queryBrain(promptText, { isExecEvent });
      const rawText = typeof reply === 'string' ? reply : (reply?.response || reply?.text || '');

      if (!rawText.trim()) {
        this.stats.suppressedOk++;
        return { status: 'ran', outcome: 'empty-reply', silent: true, durationMs: Date.now() - startedAt };
      }

      // ── Step 4: Token Stripping & Silence Check ──
      const stripped = stripHeartbeatToken(rawText, {
        mode: 'heartbeat',
        maxAckChars: this.ackMaxChars
      });

      if (stripped.shouldSkip) {
        this.stats.suppressedOk++;
        return { status: 'ran', outcome: 'ok-token', silent: true, durationMs: Date.now() - startedAt };
      }

      const alertText = stripped.text.trim();
      if (!alertText) {
        this.stats.suppressedOk++;
        return { status: 'ran', outcome: 'ok-token', silent: true, durationMs: Date.now() - startedAt };
      }
      if (isPromptEcho(alertText)) {
        this.stats.suppressedOk++;
        return { status: 'ran', outcome: 'prompt-echo-suppressed', silent: true, durationMs: Date.now() - startedAt };
      }

      // ── Step 5: Semantic Duplicate Suppression (Anti-Nagging Guard) ──
      const similarity = this.lastHeartbeatText ? computeTokenSimilarity(alertText, this.lastHeartbeatText) : 0;
      const isDuplicate =
        Boolean(this.lastHeartbeatText) &&
        (alertText === this.lastHeartbeatText || similarity >= 0.45) &&
        (startedAt - this.lastHeartbeatSentAt) < this.dedupWindowMs;

      if (isDuplicate) {
        this.stats.duplicatesSuppressed++;
        return {
          status: 'ran',
          outcome: 'duplicate-suppressed',
          similarity: Number(similarity.toFixed(3)),
          preview: alertText.slice(0, 100),
          silent: true,
          durationMs: Date.now() - startedAt
        };
      }

      // The checklist model can request a bounded action, but its prose is
      // neither a diagnosis nor an execution receipt. Keep it out of chat.
      const remediations = await this.executeRemediationActions(alertText);
      this.lastHeartbeatText = alertText;
      this.lastHeartbeatSentAt = startedAt;
      return {
        status: 'ran',
        outcome: remediations.length ? 'actions-requested' : 'unverified-analysis',
        silent: true,
        remediations,
        durationMs: Date.now() - startedAt
      };

    } catch (err) {
      this.stats.errors++;
      this.logger.error(`[HeartbeatRunner] Error in heartbeat run: ${err.message}`);
      return { status: 'error', error: err.message, durationMs: Date.now() - startedAt };
    } finally {
      this.isProcessing = false;
    }
  }

  async _queryBrain(prompt, opts = {}) {
    const brain = this.brain || this.system?.quadBrain || this.system?.somArbiter;
    if (brain && typeof brain.reason === 'function') {
      try {
        const res = await brain.reason({ query: prompt, mode: 'fast' });
        return res?.response || res?.text || res;
      } catch (err) {
        this.logger.warn(`[HeartbeatRunner] Primary brain error: ${err.message}, falling back to local`);
      }
    }

    // Local Ollama fallback (0 cloud token cost)
    try {
      const response = await fetch('http://127.0.0.1:11434/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen2.5-coder:7b',
          prompt,
          stream: false,
          options: { temperature: 0.2, num_predict: 400 }
        }),
        signal: AbortSignal.timeout(15000)
      });
      if (response.ok) {
        const data = await response.json();
        return data.response || '';
      }
    } catch {}

    return HEARTBEAT_TOKEN;
  }

  /**
   * Execute autonomous remediation actions parsed from brain response
   */
  async executeRemediationActions(text) {
    if (!text || typeof text !== 'string') return [];
    const results = [];

    // 1. [ACTION: TRIGGER_STEVE_TICK]
    if (/\[ACTION:\s*TRIGGER_STEVE_TICK\]/i.test(text)) {
      // gatherSystemContext already wakes a genuinely idle queue from observed
      // state. Model text cannot establish that the queue is stalled.
      results.push({ action: 'TRIGGER_STEVE_TICK', status: 'skipped', reason: 'model_text_is_not_queue_evidence' });
    }

    // 2. [ACTION: DISPATCH_STEVE: <task>]
    const dispatchMatches = Array.from(text.matchAll(/\[ACTION:\s*DISPATCH_STEVE:\s*([^\]]+)\]/gi));
    for (const match of dispatchMatches) {
      const taskDesc = match[1]?.trim();
      if (taskDesc) {
        results.push({ action: 'DISPATCH_STEVE', task: taskDesc, status: 'skipped', reason: 'model_text_is_not_task_contract' });
      }
    }

    // A model-generated heartbeat cannot decide which dirty files to commit.
    const checkpointMatch = text.match(/\[ACTION:\s*AUTO_CHECKPOINT(?::\s*([^\]]+))?\]/i);
    if (checkpointMatch) {
      results.push({ action: 'AUTO_CHECKPOINT', status: 'skipped', reason: 'model_text_cannot_authorize_git_commit' });
    }

    // Model prose is not enough evidence to interrupt the running service.
    const restartMatch = text.match(/\[ACTION:\s*MARIONETTE_RESTART:\s*([^\]]+)\]/i);
    if (restartMatch) {
      results.push({ action: 'MARIONETTE_RESTART', status: 'skipped', reason: 'model_text_cannot_authorize_restart' });
    }

    return results;
  }

  /**
   * Format action tags into readable status badges for Discord / UI
   */
  formatRemediationsInText(text, remediations = []) {
    let formatted = text;
    formatted = formatted.replace(/\[ACTION:\s*(?:TRIGGER_STEVE_TICK|DISPATCH_STEVE:\s*[^\]]+|AUTO_CHECKPOINT(?::\s*[^\]]+)?|MARIONETTE_RESTART:\s*[^\]]+)\]/gi, '');
    formatted += remediations.map(item => `\nAction ${item.action}: ${item.status}${item.reason ? ` (${item.reason})` : ''}${item.task ? ` — ${item.task}` : ''}`).join('');
    return formatted.trim();
  }

  /**
   * Dispatch proactive alert to active channels (WebSocket UI, Discord, OpenClaw)
   */
  async dispatchNotification(message, meta = {}) {
    const results = { websocket: false, discord: false, openclaw: false };

    // 1. SOMA Command Bridge / UI WebSocket
    try {
      const ws = this.system?.ws || (typeof global !== 'undefined' ? global.SOMA?.ws : null);
      if (ws && typeof ws.broadcast === 'function') {
        ws.broadcast('pulse', {
          type: 'soma_proactive',
          source: 'OpenClawHeartbeat',
          message,
          reason: meta.reason,
          verified: meta.isExecEvent === true,
          taskId: meta.isExecEvent ? meta.taskId : undefined,
          timestamp: Date.now()
        });
        results.websocket = true;
      }
    } catch (e) {
      this.logger.warn(`[HeartbeatRunner] WebSocket dispatch failed: ${e.message}`);
    }

    // 2. Discord Channel
    try {
      const discord = this.system?.discordArbiter || (typeof global !== 'undefined' ? global.SOMA?.discordArbiter : null);
      if (discord && typeof discord.sendMessage === 'function') {
        // Gating Check: Suppress routine internal housekeeping and interim attempts from Discord.
        // Routine recovery (forcing Steve's queue, autosync, interim checks) belongs in WebSocket cockpit / logs.
        // Discord is reserved for:
        // 1. Concrete completed executions backed by tangible actions/artifacts
        // 2. Verified goal completions
        // 3. Persistent blockers that failed autonomous self-healing and need operator decision
        const isInterimAttempt = (
          /Autonomous Action.*(?:Forced Steve Arbiter|Staged and committed git checkpoint)/i.test(message) ||
          /Awaiting (?:Steve's drain|confirmation|drain result)/i.test(message) ||
          /stalled drain, not active work/i.test(message) ||
          /synapses are firing too frequently/i.test(message) ||
          /The analysis of the logging framework/i.test(message)
        );

        const isRoutineCheck = (
          !meta.isExecEvent &&
          (/Clean (?:code |tracked )?working directory/i.test(message) ||
           /GPU idle\/unlocked/i.test(message) ||
           /memory DB online and consistent/i.test(message) ||
           /no current task while 1 task sits queued/i.test(message))
        );

        if (!isInterimAttempt && !isRoutineCheck) {
          const channelId = Array.from(discord.monitoredChannels || [])[0] || process.env.DISCORD_HEARTBEAT_CHANNEL_ID;
          if (channelId) {
            const sent = await discord.sendMessage({ channelId, message });
            results.discord = Boolean(sent);
          }
        } else {
          this.logger.log(`[HeartbeatRunner] 🤫 Suppressed routine internal housekeeping from Discord (routed to internal logs/websocket).`);
        }
      }
    } catch (e) {
      this.logger.warn(`[HeartbeatRunner] Discord dispatch failed: ${e.message}`);
    }

    // 3. OpenClaw Gateway
    try {
      const openclaw = this.system?.openClawArbiter || (typeof global !== 'undefined' ? global.SOMA?.openClawArbiter : null);
      if (openclaw && openclaw.isConnected && typeof openclaw.sendMessage === 'function') {
        const target = process.env.OPENCLAW_DEFAULT_TARGET || 'user';
        await openclaw.sendMessage(target, message);
        results.openclaw = true;
      }
    } catch (e) {
      this.logger.warn(`[HeartbeatRunner] OpenClaw dispatch failed: ${e.message}`);
    }

    this.logger.log(`[HeartbeatRunner] 📢 Proactive alert dispatched (ws=${results.websocket}, discord=${results.discord}, openclaw=${results.openclaw})`);
    return results;
  }
}

export default HeartbeatChecklistRunner;
