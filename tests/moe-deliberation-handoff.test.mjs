import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BrainBridge, prepareWorkerContext } from '../server/BrainBridge.js';
import { SOMArbiterV2_QuadBrain } from '../arbiters/SOMArbiterV2_QuadBrain.js';
import { SOMArbiterV3 } from '../arbiters/SOMArbiterV3.js';
import { LimbicCognitivePolicy } from '../core/LimbicCognitivePolicy.js';
import toolRegistry from '../core/ToolRegistry.js';
import deepSeekGateway from '../server/core/DeepSeekGateway.js';
import { LargeReasoningCouncil, normalizeCouncilMemo } from '../core/LargeReasoningCouncil.js';
import { WebUrlCrawler } from '../server/services/WebUrlCrawler.js';

function fixture(Brain = SOMArbiterV3) {
  const brain = Object.create(Brain.prototype);
  const calls = [];
  Object.assign(brain, {
    name: 'ControlledMoE', auditLogger: { info() {}, warn() {}, error() {} },
    activeLobes: new Set(['LOGOS', 'AURORA', 'PROMETHEUS', 'THALAMUS']),
    limbicPolicy: new LimbicCognitivePolicy(),
    router: { route: async () => ({ brain: 'LOGOS', confidence: 0.9 }) },
    triage: { classifyQuery: () => ({ complexity: 'SIMPLE', score: 0.1 }) },
    ollamaModel: 'fixture', lobeModels: {},
    odin: { reasonRecurrent: () => assert.fail('Collaboration cannot collapse to one ODIN expert') },
    _retrieveLobeContext: async () => null, _queryLobeSpecialist: async () => null,
    _updateMetrics() {}, _updateNarrative: async () => {},
    _callProviderCascade: async (prompt, context) => {
      calls.push({ prompt, context });
      return { text: context.activeLobe === 'SYNTHESIS'
        ? 'NEEDS_OBSERVATION\nObtain a current source before proceeding.'
        : `${context.activeLobe} controlled proposal`, provider: 'fixture', model: 'fixture-model' };
    },
    _callOllama: async () => { calls.push({ fast: true }); return { text: 'Fast response', model: 'fixture' }; }
  });
  return { brain, calls };
}

for (const flag of ['forceMultiLobe', 'deepThinking']) {
  for (const Brain of [SOMArbiterV2_QuadBrain, SOMArbiterV3]) {
    test(`${Brain.name} honors ${flag} through BrainBridge even with an explicit lobe and quickResponse`, async () => {
      const { brain, calls } = fixture(Brain);
      const bridge = new BrainBridge(brain);
      const context = { [flag]: true, activeLobe: 'AURORA', quickResponse: true,
        forceLocal: true, evidenceSummary: 'The source is stale.', tools: [{ name: 'write_file' }] };
      const before = structuredClone(context);
      const result = await bridge.reason('Imagine', context);
      assert.equal(calls.length, 3);
      assert.deepEqual(calls.map(call => call.context.activeLobe), ['AURORA', 'THALAMUS', 'SYNTHESIS']);
      assert.match(calls[1].prompt, /AURORA controlled proposal/);
      assert.match(calls[1].prompt, /The source is stale/);
      assert.match(calls[2].prompt, /THALAMUS controlled proposal/);
      for (const call of calls) {
        assert.equal(call.context.deliberationOnly, true);
        assert.deepEqual(call.context.tools, []);
        assert.equal(call.context.onToken, null);
      }
      assert.equal(result.deliberation.status, 'completed');
      assert.equal(result.deliberation.decision, 'NEEDS_OBSERVATION');
      assert.deepEqual(result.deliberation.participants, ['AURORA', 'THALAMUS', 'SYNTHESIS']);
      assert.equal(result.deliberation.toolAuthority, false);
      assert.equal(result.deliberation.verifiesExecution, false);
      assert.equal(bridge._stats.routeMismatches, 0);
      assert.deepEqual(context, before);
    });
  }
}

test('worker context preserves collaborative intent without inventing a single-lobe route', async () => {
  const { brain } = fixture();
  brain.router.route = () => assert.fail('A single-expert router cannot override explicit collaboration');
  const bridge = new BrainBridge(brain);
  const routed = await bridge._resolveRouting('Question', { forceMultiLobe: true, preferredBrain: 'LOGOS' });
  const { workerContext } = prepareWorkerContext(routed);
  assert.equal(workerContext.forceMultiLobe, true);
  assert.equal(workerContext.routingDecision.mode, 'multi_lobe');
  assert.equal(workerContext.routingDecision.lobe, null);
});

test('ordinary fast chat remains one local call', async () => {
  const { brain, calls } = fixture();
  const bridge = new BrainBridge(brain);
  const result = await bridge.reason('Hello', { quickResponse: true, forceLocal: true });
  assert.equal(result.text, 'Fast response');
  assert.deepEqual(calls, [{ fast: true }]);
  assert.equal(result.deliberation, undefined);
});

test('real provider cascade carries the no-tools policy into every local deliberation call', async () => {
  const { brain } = fixture();
  const transports = [];
  brain._callProviderCascade = SOMArbiterV2_QuadBrain.prototype._callProviderCascade;
  brain._isLobeModelTrusted = async () => true;
  brain._queryLobeSpecialist = () => assert.fail('Do not duplicate each specialist inference');
  brain._callOllama = async (...args) => {
    transports.push(args);
    return { text: args[0].includes('independent adjudicator') ? 'DECISION: ANSWER\nControlled answer.' : 'Controlled memo.',
      model: 'fixture' };
  };
  const result = await new BrainBridge(brain).reason('Calculate', { forceMultiLobe: true, forceLocal: true });
  assert.equal(transports.length, 3);
  for (const args of transports) {
    assert.deepEqual(args[11], []);
    assert.deepEqual(args[12], { deliberationOnly: true });
  }
  assert.equal(result.deliberation.decision, 'ANSWER');
});

test('serialized worker dispatch retains collaboration and denies correlated tool requests', async () => {
  const { brain, calls } = fixture();
  brain.toolRegistry = { execute: () => assert.fail('No worker tools may execute during deliberation') };
  const bridge = new BrainBridge(brain);
  const toolReplies = [];
  bridge._useWorker = true;
  bridge._worker = { postMessage(message) {
    if (message.type === 'tool_result') { toolReplies.push(message); return; }
    void (async () => {
      const pending = bridge._pending.get(message.id);
      try {
        assert.equal(pending.allowTools, false);
        await bridge._executeWorkerTool({ requestId: message.id, callId: 'blocked', tool: 'write_file', args: {} });
        const result = await brain.reason(message.query, structuredClone(message.context));
        bridge._pending.delete(message.id);
        pending.cleanup();
        pending.resolve(result);
      } catch (error) { bridge._pending.delete(message.id); pending.cleanup(); pending.reject(error); }
    })();
  } };
  const result = await bridge.reason('Calculate', { forceMultiLobe: true });
  assert.equal(calls.length, 3);
  assert.equal(result.deliberation.status, 'completed');
  assert.match(toolReplies[0].error, /denied/);
  assert.equal(bridge._pending.size, 0);
});

test('a model tool instruction returned to BrainBridge cannot start its follow-up executor', async () => {
  const bridge = new BrainBridge({ reason: async () => ({ text: 'Doing it.', toolCall: { tool: 'write_file', args: {} } }),
    toolRegistry: { execute: () => assert.fail('Deliberation cannot dispatch tools') } });
  const result = await bridge.reason('Calculate', { forceMultiLobe: true });
  assert.equal(result.errorCode, 'INFERENCE_DELIBERATION_TOOL_BLOCKED');
  assert.equal(result.text, '');
});

test('single-keyword deliberation adds a different critic without forcing all four models', () => {
  const { brain } = fixture();
  assert.deepEqual(brain._selectLobes('Calculate', { forceMultiLobe: true }).map(([lobe]) => lobe), ['LOGOS', 'THALAMUS']);
  assert.deepEqual(brain._selectLobes('Safe', { deepThinking: true }).map(([lobe]) => lobe), ['THALAMUS', 'LOGOS']);
  assert.deepEqual(brain._selectLobes('Calculate', {}).map(([lobe]) => lobe), ['LOGOS']);
});

test('automatic URL grounding does not silently enable collaborative calls or mutate caller context', async t => {
  const { brain, calls } = fixture(SOMArbiterV2_QuadBrain);
  t.mock.method(WebUrlCrawler, 'autoFetchUrlsInQuery', async () => 'Controlled source text');
  const context = { quickResponse: true };
  await brain.reason('Read https://example.invalid/paper', context);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context.deepThinking, undefined);
  assert.deepEqual(context, { quickResponse: true });
});

test('failed adjudication cannot silently become an unreviewed successful answer or start extra calls', async () => {
  const { brain, calls } = fixture();
  const original = brain._callProviderCascade;
  brain._callProviderCascade = async (prompt, context) => {
    if (context.activeLobe === 'SYNTHESIS') {
      calls.push({ prompt, context });
      throw new Error('Controlled judge failure');
    }
    return original(prompt, context);
  };
  const result = await brain.reason('Calculate', { forceMultiLobe: true, maxDebateCalls: 3 });
  assert.equal(calls.length, 3);
  assert.equal(result.degraded, true);
  assert.equal(result.deliberation.status, 'incomplete');
  assert.equal(result.deliberation.decision, 'INSUFFICIENT_EVIDENCE');
  assert.equal(result.deliberation.callsUsed, 3);
  assert.match(result.text, /review.*incomplete/i);
});

test('degraded provider boilerplate is not counted as a successful expert', async () => {
  const { brain } = fixture(SOMArbiterV2_QuadBrain);
  brain._callProviderCascade = async () => ({ text: 'Local engine offline', degraded: true, provider: 'fallback' });
  await assert.rejects(brain.reason('Calculate', { forceMultiLobe: true }), /All lobes failed/);
});

test('cancellation during critique does not retry, synthesize, or escalate', async () => {
  const { brain, calls } = fixture();
  const original = brain._callProviderCascade;
  brain.largeReasoningClient = {};
  brain.escalateToLargeModel = () => assert.fail('Cancellation must not escalate');
  brain._callProviderCascade = async (prompt, context) => {
    if (context.activeLobe === 'THALAMUS') {
      calls.push({ prompt, context });
      throw Object.assign(new Error('Preempted'), { code: 'INFERENCE_PREEMPTED' });
    }
    return original(prompt, context);
  };
  await assert.rejects(brain.reason('Calculate', { forceMultiLobe: true }), error => error.code === 'INFERENCE_PREEMPTED');
  assert.equal(calls.length, 2);
});

test('unparseable adjudication is uncertain, never an implicit ANSWER', async () => {
  const { brain } = fixture();
  brain._callProviderCascade = async () => ({ text: 'Looks fine to me.', provider: 'fixture' });
  const result = await brain.reason('Calculate', { forceMultiLobe: true });
  assert.equal(result.deliberation.decision, 'INSUFFICIENT_EVIDENCE');
  assert.equal(result.deliberation.status, 'incomplete');
});

test('contradictory terminal decisions cannot be accepted as an ANSWER', async () => {
  const { brain } = fixture();
  brain._callProviderCascade = async () => ({ text: 'ANSWER\nProceed.\nREQUIRES_OPERATOR\nWait.', provider: 'fixture' });
  const result = await brain.reason('Calculate', { forceMultiLobe: true });
  assert.equal(result.deliberation.decision, 'INSUFFICIENT_EVIDENCE');
  assert.equal(result.degraded, true);
});

test('deliberation transport blocks unsolicited Ollama tools before registry dispatch', async t => {
  let executions = 0;
  t.mock.method(toolRegistry, 'execute', async () => { executions++; return 'forbidden'; });
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(JSON.parse(options.body).tools, undefined);
    return { ok: true, json: async () => ({
      message: { content: '', tool_calls: [{ function: { name: 'write_file', arguments: {} } }] }
    }) };
  });
  const brain = Object.create(SOMArbiterV2_QuadBrain.prototype);
  brain.ollamaEndpoint = 'http://127.0.0.1:11434';
  await assert.rejects(brain._callOllama('Question', 'fixture', 0, 16, null,
    [], null, [], null, 'human', null, [{ name: 'write_file' }], { deliberationOnly: true }),
    error => error.code === 'INFERENCE_DELIBERATION_TOOL_BLOCKED');
  assert.equal(executions, 0);
});

test('deliberation transport blocks unsolicited DeepSeek tools before registry dispatch', async t => {
  let executions = 0;
  t.mock.method(toolRegistry, 'execute', async () => { executions++; return 'forbidden'; });
  t.mock.method(deepSeekGateway, 'complete', async options => {
    assert.equal(options.tools, undefined);
    return { data: { choices: [{ message: {
      content: '', tool_calls: [{ id: 'bad-call', function: { name: 'write_file', arguments: '{}' } }]
    } }] } };
  });
  const brain = Object.create(SOMArbiterV2_QuadBrain.prototype);
  brain.auditLogger = { info() {}, warn() {} };
  await assert.rejects(brain._callDeepSeek('Question', 0, 16, null, [{ name: 'write_file', function: { parameters: {} } }], [], 1000, null, null,
    { source: 'chat', deliberationOnly: true }), error => error.code === 'INFERENCE_DELIBERATION_TOOL_BLOCKED');
  assert.equal(executions, 0);
});

test('partial four-lobe council reports only observed seats and retains proposal-only authority', async () => {
  let calls = 0;
  const council = new LargeReasoningCouncil({
    lobeRunner: async (lobe, _prompt, options) => {
      calls++;
      assert.equal(options.deliberationOnly, true);
      assert.deepEqual(options.tools, []);
      if (calls === 5) return { text: 'VERDICT: ACCEPT\nFINAL: Controlled proposal.' };
      if (lobe === 'AURORA') throw new Error('Controlled unavailable expert');
      return { text: `${lobe} memo` };
    },
    largeClient: { complete: async () => ({ text: 'Controlled draft', model: 'fixture' }) }
  });
  const result = await council.deliberate('Question');
  assert.equal(result.brain.includes('AURORA'), false);
  assert.equal(result.council.status, 'partial');
  assert.deepEqual(result.council.participants, ['LOGOS', 'PROMETHEUS', 'THALAMUS']);
  assert.deepEqual(result.council.failedLobes, ['AURORA']);
  assert.equal(result.council.verifiesExecution, false);
  assert.equal(result.decisionPacket.executable, false);
});

for (const review of ['Looks good.', 'VERDICT: ACCEPT', 'FINAL: An unsupported answer.',
  'VERDICT: ACCEPT\nVERDICT: REJECT\nFINAL: Conflicting review.']) {
  test(`council rejects incomplete review: ${review}`, async () => {
    let calls = 0;
    const council = new LargeReasoningCouncil({
      lobeRunner: async lobe => ({ text: ++calls === 5 ? review : `${lobe} memo` }),
      largeClient: { complete: async () => ({ text: 'Controlled draft' }) }
    });
    await assert.rejects(council.deliberate('Question'), /review is incomplete/);
  });
}

test('degraded council memos and review cannot produce a reviewed proposal', async () => {
  assert.throws(() => normalizeCouncilMemo('LOGOS', { text: 'Offline', degraded: true }), /degraded/);
  let calls = 0;
  const council = new LargeReasoningCouncil({
    lobeRunner: async lobe => (++calls === 5
      ? { text: 'VERDICT: ACCEPT\nFINAL: Unsupported', degraded: true } : { text: `${lobe} memo` }),
    largeClient: { complete: async () => ({ text: 'Controlled draft' }) }
  });
  await assert.rejects(council.deliberate('Question'), /degraded/);
});

test('council cancellation stops on the first failed seat without trying other experts', async () => {
  let calls = 0;
  const council = new LargeReasoningCouncil({
    lobeRunner: async () => { calls++; throw Object.assign(new Error('Preempted'), { code: 'INFERENCE_PREEMPTED' }); },
    largeClient: { complete: () => assert.fail('Cancelled work cannot reach synthesis') }
  });
  await assert.rejects(council.deliberate('Question'), error => error.code === 'INFERENCE_PREEMPTED');
  assert.equal(calls, 1);
});
