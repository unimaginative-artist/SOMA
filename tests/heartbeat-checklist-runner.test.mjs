// ════════════════════════════════════════════════════════════════════════════
// tests/heartbeat-checklist-runner.test.mjs
// Verification of OpenClaw-Style Proactive Heartbeat Checklist Architecture
// ════════════════════════════════════════════════════════════════════════════

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  HEARTBEAT_TOKEN,
  isHeartbeatContentEffectivelyEmpty,
  stripHeartbeatToken,
  resolveHeartbeatPrompt,
  HEARTBEAT_PROMPT,
  EXEC_EVENT_PROMPT
} from '../core/autonomy/HeartbeatTokens.js';

import {
  HeartbeatWakeEmitter,
  heartbeatWake
} from '../core/autonomy/HeartbeatWake.js';

import {
  HeartbeatChecklistRunner,
  computeTokenSimilarity
} from '../core/autonomy/HeartbeatChecklistRunner.js';

test('isHeartbeatContentEffectivelyEmpty - correctly identifies empty, comments, and tasks', () => {
  // Empty & whitespace
  assert.equal(isHeartbeatContentEffectivelyEmpty(''), true);
  assert.equal(isHeartbeatContentEffectivelyEmpty('   \n\n\t  \n'), true);

  // Markdown headers and comment lines only
  const commentsOnly = `
# SOMA Heartbeat Checklist
# Keep this file empty to skip checks
## Section 1
### Subsection
`;
  assert.equal(isHeartbeatContentEffectivelyEmpty(commentsOnly), true);

  // Non-empty actionable checklist
  const withTasks = `
# SOMA Heartbeat Checklist
- [ ] Inspect git status
- [ ] Check GPU training locks
`;
  assert.equal(isHeartbeatContentEffectivelyEmpty(withTasks), false);

  // Single plain text line
  assert.equal(isHeartbeatContentEffectivelyEmpty('Check server logs for errors'), false);

  // Edge cases
  assert.equal(isHeartbeatContentEffectivelyEmpty(null), false);
  assert.equal(isHeartbeatContentEffectivelyEmpty(undefined), false);
});

test('stripHeartbeatToken - properly strips HEARTBEAT_OK and handles suppression', () => {
  // Pure HEARTBEAT_OK -> shouldSkip = true
  const r1 = stripHeartbeatToken(HEARTBEAT_TOKEN);
  assert.equal(r1.shouldSkip, true);
  assert.equal(r1.didStrip, true);
  assert.equal(r1.text, '');

  // Markdown-wrapped **HEARTBEAT_OK**
  const r2 = stripHeartbeatToken(`**${HEARTBEAT_TOKEN}**`);
  assert.equal(r2.shouldSkip, true);
  assert.equal(r2.didStrip, true);

  // HEARTBEAT_OK with short ack under maxAckChars (default 300) -> suppressed
  const r3 = stripHeartbeatToken(`${HEARTBEAT_TOKEN} All systems running smoothly.`, { maxAckChars: 300 });
  assert.equal(r3.shouldSkip, true);
  assert.equal(r3.didStrip, true);

  // Real alert with non-token message -> shouldSkip = false
  const alertText = 'CRITICAL: Trading engine detected 5% drawdown on paper portfolio.';
  const r4 = stripHeartbeatToken(alertText);
  assert.equal(r4.shouldSkip, false);
  assert.equal(r4.didStrip, false);
  assert.equal(r4.text, alertText);

  // HEARTBEAT_OK with long actionable report exceeding maxAckChars -> preserved
  const longReport = `${HEARTBEAT_TOKEN} ` + 'A'.repeat(350);
  const r5 = stripHeartbeatToken(longReport, { maxAckChars: 300 });
  assert.equal(r5.shouldSkip, false);
  assert.equal(r5.didStrip, true);
  assert.equal(r5.text.length, 350);

  // Meta-commentary openers ("Not HEARTBEAT_OK..." or "HEARTBEAT_OK is not...") -> cleaned cleanly
  const r6 = stripHeartbeatToken('Not HEARTBEAT_OK. One flag worth surfacing: repo drift detected.');
  assert.equal(r6.shouldSkip, false);
  assert.equal(r6.text, 'One flag worth surfacing: repo drift detected.');

  const r7 = stripHeartbeatToken('HEARTBEAT_OK is not the right reply here. The repo drift is the signal: 1164 modified files.');
  assert.equal(r7.shouldSkip, false);
  assert.equal(r7.text, 'The repo drift is the signal: 1164 modified files.');
});

test('HeartbeatWake - event queuing and immediate wake handler execution', async () => {
  const customWake = new HeartbeatWakeEmitter();
  let receivedReason = null;
  let receivedDetails = null;

  customWake.setWakeHandler(async ({ reason, details }) => {
    receivedReason = reason;
    receivedDetails = details;
    return { status: 'handled', reason };
  });

  const res = await customWake.requestHeartbeatNow({
    reason: 'exec-event',
    source: 'SteveArbiter',
    details: 'Completed repair job #42'
  });

  assert.equal(res.status, 'handled');
  assert.equal(receivedReason, 'exec-event');
  assert.equal(receivedDetails, 'Completed repair job #42');

  // Verify pending events were logged
  const pending = customWake.drainPendingEvents();
  assert.equal(pending.length, 1);
  assert.ok(pending[0].includes('Completed repair job #42'));
  assert.equal(customWake.peekPendingEvents().length, 0);
});

test('HeartbeatChecklistRunner - skips empty checklist with zero brain queries', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-hb-empty-'));
  const hbFile = 'HEARTBEAT.md';
  await fs.writeFile(path.join(tmpDir, hbFile), '# Header only\n# Another comment\n');

  let brainQueried = false;
  const mockBrain = {
    reason: async () => {
      brainQueried = true;
      return { response: HEARTBEAT_TOKEN };
    }
  };

  const runner = new HeartbeatChecklistRunner({
    workspaceDir: tmpDir,
    heartbeatFilename: hbFile,
    brain: mockBrain
  });

  const res = await runner.runHeartbeatOnce({ reason: 'interval' });
  assert.equal(res.status, 'skipped');
  assert.equal(res.reason, 'empty-heartbeat-file');
  assert.equal(brainQueried, false, 'Brain should not be queried when checklist is empty');

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('HeartbeatChecklistRunner - suppresses HEARTBEAT_OK and stays completely silent', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-hb-ok-'));
  const hbFile = 'HEARTBEAT.md';
  await fs.writeFile(path.join(tmpDir, hbFile), '- [ ] Check disk space\n');

  let dispatched = false;
  const mockBrain = {
    reason: async () => ({ response: HEARTBEAT_TOKEN })
  };

  const runner = new HeartbeatChecklistRunner({
    workspaceDir: tmpDir,
    heartbeatFilename: hbFile,
    brain: mockBrain,
    system: {
      ws: { broadcast: () => { dispatched = true; } }
    }
  });

  const res = await runner.runHeartbeatOnce({ reason: 'interval' });
  assert.equal(res.status, 'ran');
  assert.equal(res.outcome, 'ok-token');
  assert.equal(res.silent, true);
  assert.equal(dispatched, false, 'No message should be dispatched when model returns HEARTBEAT_OK');

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('HeartbeatChecklistRunner - keeps unverified model alerts internal and deduplicates them', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-hb-alert-'));
  const hbFile = 'HEARTBEAT.md';
  await fs.writeFile(path.join(tmpDir, hbFile), '- [ ] Check trading signals\n');

  const dispatchedMessages = [];
  const alertText = 'Found 2 high-conviction breakout signals in BeeSwarm.';
  const mockBrain = {
    reason: async () => ({ response: alertText })
  };

  const runner = new HeartbeatChecklistRunner({
    workspaceDir: tmpDir,
    heartbeatFilename: hbFile,
    brain: mockBrain,
    system: {
      ws: {
        broadcast: (_type, payload) => {
          dispatchedMessages.push(payload.message);
        }
      }
    }
  });

  // A model sentence is not a verified trading signal.
  const res1 = await runner.runHeartbeatOnce({ reason: 'interval' });
  assert.equal(res1.status, 'ran');
  assert.equal(res1.outcome, 'unverified-analysis');
  assert.equal(res1.silent, true);
  assert.equal(dispatchedMessages.length, 0);

  // Run 2: Exact same alert within 24h window -> deduplicated (anti-nagging guard)
  const res2 = await runner.runHeartbeatOnce({ reason: 'interval' });
  assert.equal(res2.status, 'ran');
  assert.equal(res2.outcome, 'duplicate-suppressed');
  assert.equal(res2.silent, true);
  assert.equal(dispatchedMessages.length, 0, 'Should NOT dispatch model narration');

  // Run 3: Reworded alert on the same topic -> semantic deduplicator suppresses it!
  let run3Queried = false;
  mockBrain.reason = async () => {
    run3Queried = true;
    return { response: 'BeeSwarm scan update: 2 high-conviction breakout signals found in the market.' };
  };
  const res3 = await runner.runHeartbeatOnce({ reason: 'interval' });
  assert.equal(run3Queried, true);
  assert.equal(res3.status, 'ran');
  assert.equal(res3.outcome, 'duplicate-suppressed');
  assert.equal(res3.silent, true);
  assert.ok(res3.similarity >= 0.45);
  assert.equal(dispatchedMessages.length, 0, 'Should NOT dispatch reworded model narration');

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('HeartbeatChecklistRunner - verified exec event delivers actual receipts without model narration', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-hb-wake-'));
  const hbFile = 'HEARTBEAT.md';
  // Empty checklist file
  await fs.writeFile(path.join(tmpDir, hbFile), '# No tasks configured\n');

  const dispatchedMessages = [];
  const execSummary = 'Verified background task: Repair database indexes\nCommand: verify-indexes\nIndexes verified';
  const mockBrain = {
    reason: async () => { assert.fail('Execution receipts must not be embellished by the brain'); }
  };

  const runner = new HeartbeatChecklistRunner({
    workspaceDir: tmpDir,
    heartbeatFilename: hbFile,
    brain: mockBrain,
    system: {
      ws: {
        broadcast: (_type, payload) => {
          dispatchedMessages.push(payload.message);
        }
      }
    }
  });

  // Push an exec event to heartbeatWake
  heartbeatWake.pushSystemEvent({
    type: 'steve.task.result', taskId: 'repair-42', description: 'Repair database indexes',
    status: 'verified', verification: { passed: true },
    response: 'Imaginary 33% improvement',
    actions: [{ cmd: 'verify-indexes', stdout: 'Indexes verified', success: true }]
  });

  // Run with reason = 'exec-event'
  const res = await runner.runHeartbeatOnce({ reason: 'exec-event' });
  assert.equal(res.status, 'ran');
  assert.equal(res.outcome, 'alert-delivered');
  assert.equal(res.text, execSummary);
  assert.equal(dispatchedMessages.length, 1);
  assert.equal(dispatchedMessages[0], execSummary);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('HeartbeatChecklistRunner - model remediation tags cannot schedule phantom tasks', async () => {
  let steveTickCount = 0;
  const addedSteveTasks = [];

  const mockSteve = {
    _tick: async () => { steveTickCount++; },
    addTask: (task) => { addedSteveTasks.push(task); }
  };

  const runner = new HeartbeatChecklistRunner({
    system: { steveArbiter: mockSteve }
  });

  const brainText = "Detected worker stall and drift.\n[ACTION: TRIGGER_STEVE_TICK]\n[ACTION: DISPATCH_STEVE: Investigate memory leak in cache]\nRemaining checks look healthy.";

  const results = await runner.executeRemediationActions(brainText);
  assert.equal(results.length, 2);
  assert.equal(results[0].action, 'TRIGGER_STEVE_TICK');
  assert.equal(results[0].status, 'skipped');
  assert.equal(steveTickCount, 0);
  assert.equal(addedSteveTasks.length, 0);

  const formatted = runner.formatRemediationsInText(brainText, results);
  assert.ok(formatted.includes('Action TRIGGER_STEVE_TICK: skipped'));
  assert.ok(formatted.includes('Action DISPATCH_STEVE: skipped'));
  assert.ok(!formatted.includes('[ACTION: TRIGGER_STEVE_TICK]'));
});

test('HeartbeatChecklistRunner wakes an observed idle Steve queue without model authorization', async () => {
  let ticks = 0;
  const runner = new HeartbeatChecklistRunner({
    system: { steveArbiter: { _taskQueue: [{ id: 'queued' }], _isWorking: false, _tick: async () => { ticks++; } } },
    logger: { log() {}, warn() {}, error() {} }
  });
  await runner.gatherSystemContext();
  assert.equal(ticks, 1);
});

