import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { conversationalHistory, displayableConversationHistory, isDisplayableProactiveMessage, isPromptLeak } from '../frontend/apps/command-bridge/proactiveChatPolicy.js';
import { detectClaims } from '../server/context/ClaimVerifier.js';
import { HeartbeatChecklistRunner as EsmRunner } from '../core/autonomy/HeartbeatChecklistRunner.js';
const require = createRequire(import.meta.url);
const { HeartbeatChecklistRunner: CjsRunner } = require('../core/autonomy/HeartbeatChecklistRunner.cjs');
const AutonomousHeartbeat = require('../server/services/AutonomousHeartbeat.cjs');
const cognitiveThreadState = require('../core/CognitiveThreadState.cjs');

test('floating chat rejects prompt echoes, overload notices, and unsupported work claims', () => {
  const leaks = [
    'Voice: GOAL: "Autonomous Execution System" GoalPlanner: You are SOMA',
    'Voice rules: 1-2 sentences only. Recent verified work:',
    'My local brain is overloaded right now, so I stopped this turn instead of leaving you waiting.',
    'I completed a simulation and improved the Foo package by 300x.',
    "Reflection: Just completed a pass on `isDiscordWebLookupRequest` in `DiscordIntent.js`. Reduced redundancy and streamlined the code.",
    "Reflection: Currently testing refactors in `isDiscordWebLookupRequest` to streamline the function as per Owner's instructions. Next, I'll review the changes for efficiency gains.",
    'Reflection: Hit an interesting pattern in core/DiscordIntent.js. Streamlining `isDiscordWebLookupRequest` to reduce redundancy. Next, integrate those generic clauses directly.',
    'Reflection: Hit an interesting pattern in core/DiscordIntent.js.'
  ];
  for (const message of leaks) assert.equal(isDisplayableProactiveMessage({ message }), false, message);
  assert.equal(isPromptLeak(leaks[0]), true);
  assert.equal(isDisplayableProactiveMessage({ message: 'I found an issue.', verified: true, taskId: 'receipt-1' }), true);
  assert.equal(isDisplayableProactiveMessage({ message: 'Reflection: I wonder how the story changes.' }), true);
});

test('subjectless code work still requires an execution receipt', () => {
  const message = "Just completed a pass on `isDiscordWebLookupRequest` in `DiscordIntent.js`. Reduced redundancy and streamlined the code.";
  assert.deepEqual(detectClaims(message).filter(claim => claim.requiresReceipt).map(claim => claim.type),
    ['implicit_execution', 'implicit_code_change']);
  assert.equal(isDisplayableProactiveMessage({ message: `Reflection: ${message}` }), false);
  assert.equal(isDisplayableProactiveMessage({ message: 'Reflection: I wonder why this pattern repeats.' }), true);
});

test('shared history does not reintroduce unsupported autonomous work', () => {
  const messages = [
    { role: 'user', text: 'Did you edit the file?' },
    { role: 'soma', text: 'Reflection: Currently testing refactors in `isDiscordWebLookupRequest`.' },
    { role: 'soma', text: 'Reflection: Streamlining `isDiscordWebLookupRequest` to reduce redundancy.' },
    { role: 'soma', text: 'I have not performed that yet.' }
  ];
  assert.deepEqual(displayableConversationHistory(messages), [messages[0], messages[3]]);
});

test('unverified work narration is excluded from attention context', () => {
  const context = cognitiveThreadState.buildContextBlock({ activeThreads: [
    { focus: 'DiscordIntent.js', lastThought: 'Just completed a pass on isDiscordWebLookupRequest.', lastDelta: 'Reduced redundancy and streamlined the code.' },
    { focus: 'DiscordIntent.js', lastThought: 'Currently testing refactors in isDiscordWebLookupRequest.' },
    { focus: 'DiscordIntent.js', lastThought: 'Streamlining isDiscordWebLookupRequest to reduce redundancy.' },
    { focus: 'Look into a concrete source', lastThought: 'I wonder why this pattern repeats.' }
  ] });
  assert.doesNotMatch(context, /isDiscordWebLookupRequest|Reduced redundancy/);
  assert.match(context, /Look into a concrete source/);
});

test('floating chat sends only human and direct assistant turns back as conversation history', () => {
  const history = conversationalHistory([
    { sender: 'user', text: 'Can you inspect this?' },
    { sender: 'system', text: 'Voice rules: You are SOMA.' },
    { sender: 'system', text: 'I ran a simulation.', autonomous: true },
    { sender: 'system', text: 'A recent memory.', isMemoryNotice: true },
    { sender: 'system', text: 'I can inspect the file when you send it.' }
  ]);
  assert.deepEqual(history, [
    { role: 'user', content: 'Can you inspect this?' },
    { role: 'assistant', content: 'I can inspect the file when you send it.' }
  ]);
});

for (const [name, Runner] of [['ESM', EsmRunner], ['CJS production', CjsRunner]]) {
  test(`${name} heartbeat keeps model narration and prompt echoes off outbound channels`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-heartbeat-truth-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'HEARTBEAT.md'), '- [ ] Check Steve queue\n');
    const sent = [];
    let response = 'Steve is stalled. A simulation projects a 30% improvement.';
    const runner = new Runner({
      workspaceDir: root,
      brain: { reason: async () => ({ response }) },
      system: { ws: { broadcast: (...args) => sent.push(args) } },
      logger: { log() {}, warn() {}, error() {} }
    });
    const first = await runner.runHeartbeatOnce({ reason: 'interval' });
    assert.equal(first.outcome, 'unverified-analysis');
    assert.equal(first.silent, true);
    assert.equal(sent.length, 0);
    response = 'Voice rules: [ACTION: TRIGGER_STEVE_TICK]';
    const echoed = await runner.runHeartbeatOnce({ reason: 'interval' });
    assert.equal(echoed.outcome, 'prompt-echo-suppressed');
    assert.equal(sent.length, 0);
    const actions = await runner.executeRemediationActions('[ACTION: AUTO_CHECKPOINT: all dirty files] [ACTION: MARIONETTE_RESTART: probably stuck]');
    assert.deepEqual(actions.map(item => item.status), ['skipped', 'skipped']);
  });
}

test('autonomous heartbeat never turns a model response into a completed-work message', async () => {
  const heartbeat = new AutonomousHeartbeat({}, { logger: { log() {}, warn() {}, error() {} } });
  const result = await heartbeat._sendProactiveSummary({ source: 'GoalPlanner' }, {
    ok: true, text: 'I tested a new SQL query and got 300x improvement.'
  });
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'model_text_is_not_execution_evidence');
  heartbeat._idleCycles = 5;
  heartbeat.agenda.getNextTask = () => null;
  heartbeat.drive.boredom = 0;
  assert.equal(await heartbeat._pollForTask(), null);
});

test('a wander model response does not become a factual memory without a verified receipt', async () => {
  const remembered = [];
  const heartbeat = new AutonomousHeartbeat({ mnemonicArbiter: { remember: async (...args) => remembered.push(args) } },
    { logger: { log() {}, warn() {}, error() {} } });
  heartbeat.drive.boredom = 0.9;
  const task = await heartbeat._pollForTask();
  assert.equal(task.source, 'WanderEngine');
  await task.onComplete({ ok: true, text: 'I completed a 300x simulation on the Foo package.' });
  assert.equal(remembered.length, 0);
});
