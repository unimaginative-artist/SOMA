import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { cloudOnlyLane, comparisonPayload } from '../scripts/compare-rsi-deepseek.mjs';

const options = { tier: 'code', allowSomaFallback: false, systemPrompt: 'Fixed worker instructions', maxTokens: 6000 };
function fixture(overrides = {}) {
    let calls = 0;
    const brain = { _cloudAllowed: () => true, _validKey: () => true,
        _smart: { deepseekKey: 'not-a-real-credential', deepseekCodeModel: 'configured-code-model' },
        max: { economics: { isOverBudget: () => false } },
        _deepseek: async (...args) => { calls++; return { text: '{"patch":{}}', metadata: { backend: 'deepseek', model: args[4] } }; },
        ...overrides };
    return { brain, lane: cloudOnlyLane(brain), calls: () => calls };
}

test('comparison uses the configured DeepSeek model exactly once without changing local-first', async () => {
    const h = fixture({ localFirst: true });
    const answer = await h.lane.think('exact original request', options);
    assert.equal(answer.metadata.model, 'configured-code-model');
    assert.equal(h.brain.localFirst, true);
    await assert.rejects(h.lane.think('duplicate', options), /only one provider call/);
    assert.equal(h.calls(), 1);
});

for (const [name, overrides, message] of [
    ['cloud policy', { _cloudAllowed: () => false }, /unavailable/],
    ['credential availability', { _validKey: () => false }, /unavailable/],
    ['existing budget', { max: { economics: { isOverBudget: () => true } } }, /exhausted/],
]) test(`comparison respects ${name} before inference`, async () => {
    const h = fixture(overrides);
    await assert.rejects(h.lane.think('request', options), message);
    assert.equal(h.calls(), 0);
});

test('comparison rejects callback permission and oversized completions before inference', async () => {
    const h = fixture();
    await assert.rejects(h.lane.think('request', { ...options, allowSomaFallback: true }), /independent/);
    await assert.rejects(h.lane.think('request', { ...options, maxTokens: 6001 }), /token bound/);
    assert.equal(h.calls(), 0);
});

test('comparison never retries or falls back after a failed cloud request', async () => {
    let calls = 0;
    const h = fixture({ _deepseek: async () => { calls++; throw new Error('Provider unavailable'); },
        _ollama: () => assert.fail('local fallback'), _runFast: () => assert.fail('fast fallback') });
    await assert.rejects(h.lane.think('request', options), /Provider unavailable/);
    await assert.rejects(h.lane.think('request', options), /only one provider call/);
    assert.equal(calls, 1);
});

test('comparison records the request before inference and refuses foreign or empty responses', async () => {
    const order = [];
    const h = fixture({ _deepseek: async () => { order.push('inference'); return { text: 'proposal', metadata: { backend: 'SOMA' } }; } });
    const lane = cloudOnlyLane(h.brain, async input => { order.push('receipt'); assert.equal(input.prompt, 'original'); });
    await assert.rejects(lane.think('original', options), /no independent proposal/);
    assert.deepEqual(order, ['receipt', 'inference']);
    const empty = fixture({ _deepseek: async () => ({ text: '', metadata: { backend: 'deepseek' } }) });
    await assert.rejects(empty.lane.think('request', options), /no independent proposal/);
});

test('one review revision preserves original evidence and binds the rejected proposal', () => {
    const hash = value => crypto.createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])))).digest('hex');
    const payload = { prompt: 'original immutable evidence', kind: 'soma_improvement' };
    const previous = { state: 'proposal_generated', result: { backend: 'deepseek', text: 'rejected JSON proposal' }, payloadHash: hash(payload) };
    const revision = { comparisonId: 'deepseek-comparison-00000000-0000-0000-0000-000000000000', proposalHash: hash(previous.result), failureSummary: 'FAIL: numeric IDs disappeared' };
    const updated = comparisonPayload(payload, revision, previous);
    assert.equal(payload.prompt, 'original immutable evidence');
    assert.ok(updated.prompt.startsWith(payload.prompt));
    assert.match(updated.prompt, /numeric IDs disappeared/);
    assert.match(updated.prompt, /rejected JSON proposal/);
    assert.throws(() => comparisonPayload(payload, revision, { ...previous, revisionOf: 'earlier' }), /unchanged first proposal/);
    assert.throws(() => comparisonPayload(payload, { ...revision, proposalHash: 'tampered' }, previous), /unchanged first proposal/);
});
