import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DeepSeekGateway } from '../server/core/DeepSeekGateway.js';
import { reasonResearchHypothesis } from '../core/SelfEvolutionResearch.js';
import { execFileSync } from 'node:child_process';

async function fixture(t, fetchImpl) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-account-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let now = 1000000;
    const options = { statePath: path.join(root, 'state.json'), now: () => now, fetchImpl };
    return { gateway: new DeepSeekGateway(options), options, advance: ms => { now += ms; } };
}

test('balance rejection persists across gateway instances and blocks calls before budget reservation', async t => {
    let requests = 0;
    const f = await fixture(t, async () => { requests++; return new Response('Insufficient Balance', { status: 402 }); });
    await assert.rejects(f.gateway._fetchAvailable('http://mock-only', {}), /402/);
    const restarted = new DeepSeekGateway(f.options);
    await assert.rejects(restarted.complete({ apiKey: 'fake', messages: [], priority: 'human' }), { code: 'DEEPSEEK_ACCOUNT_UNAVAILABLE' });
    await assert.rejects(restarted.openStream({ apiKey: 'fake', messages: [] }), { code: 'DEEPSEEK_ACCOUNT_UNAVAILABLE' });
    await assert.rejects(restarted.fim({ apiKey: 'fake', prompt: '' }), { code: 'DEEPSEEK_ACCOUNT_UNAVAILABLE' });
    assert.equal(requests, 1);
    assert.equal(restarted.getStatus().account.available, false);
});

test('one on-demand request tests recovery; concurrent callers do not stampede and success resets backoff', async t => {
    let requests = 0, release;
    const f = await fixture(t, async () => { requests++; await new Promise(resolve => { release = resolve; }); return new Response('{}'); });
    f.gateway.noteAccountUnavailable();
    f.advance(3600001);
    const pending = f.gateway._fetchAvailable('http://mock-only', {});
    await assert.rejects(new DeepSeekGateway(f.options)._fetchAvailable('http://mock-only', {}), { code: 'DEEPSEEK_ACCOUNT_UNAVAILABLE' });
    release(); await pending;
    assert.equal(requests, 1);
    assert.equal(f.gateway.getStatus().account.failures, 0);
    assert.equal(f.gateway.getStatus().account.retryAt, 0);
});

test('continued rejection backs off longer; a transient recovery failure gets a short bounded retry', async t => {
    const f = await fixture(t, async () => new Response('Insufficient Balance', { status: 402 }));
    f.gateway.noteAccountUnavailable();
    f.advance(3600000);
    await assert.rejects(f.gateway._fetchAvailable('http://mock-only', {}), /402/);
    assert.equal(f.gateway._loadState().account.retryAt - f.options.now(), 7200000);
    f.advance(7200000);
    f.gateway.fetchImpl = async () => { throw new Error('network offline'); };
    await assert.rejects(f.gateway._fetchAvailable('http://mock-only', {}), /network offline/);
    assert.equal(f.gateway._loadState().account.retryAt - f.options.now(), 60000);
    assert.equal(f.gateway._loadState().account.probeUntil, 0);
});

test('rate limiting does not masquerade as an empty credit balance', async t => {
    const f = await fixture(t, async () => new Response('quota exceeded', { status: 429 }));
    await assert.rejects(f.gateway._fetchAvailable('http://mock-only', {}), /429/);
    assert.equal(f.gateway.getStatus().account.failures, 0);
});

test('research immediately falls back locally when the credit circuit is open', async t => {
    const f = await fixture(t, async () => assert.fail('No remote request is allowed during account cooldown'));
    f.gateway.noteAccountUnavailable('operator_reported_no_credit');
    const result = await reasonResearchHypothesis('fixed source and test evidence', { gateway: f.gateway,
        localFetch: async () => ({ ok: true, json: async () => ({ model: 'local-test', message: { content: '{}' }, done_reason: 'stop' }) }) });
    assert.equal(result.provider, 'local_ollama');
    assert.equal(result.model, 'local-test');
});

test('a crashed recovery lease expires instead of permanently disabling the provider', async t => {
    const f = await fixture(t, async () => new Response('{}'));
    f.gateway.noteAccountUnavailable();
    f.advance(3600000);
    const state = f.gateway._loadState();
    state.account.probeUntil = f.options.now() + 120000;
    f.gateway._saveState(state);
    const restarted = new DeepSeekGateway(f.options);
    await assert.rejects(restarted._fetchAvailable('http://mock-only', {}), { code: 'DEEPSEEK_ACCOUNT_UNAVAILABLE' });
    f.advance(120001);
    await restarted._fetchAvailable('http://mock-only', {});
    assert.equal(restarted.getStatus().account.available, true);
});

test('full gateway rejection releases its reservation and subsequent research takes the local path', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-full-wire-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const gatewayUrl = new URL('../server/core/DeepSeekGateway.js', import.meta.url).href;
    const researchUrl = new URL('../core/SelfEvolutionResearch.js', import.meta.url).href;
    const ledgerUrl = new URL('../server/core/CostLedger.js', import.meta.url).href;
    const source = `
        let calls = 0;
        globalThis.fetch = async () => { calls++; return new Response('Insufficient Balance', { status: 402 }); };
        const { default: gateway } = await import(${JSON.stringify(gatewayUrl)});
        let failed = false;
        try { await gateway.complete({ apiKey: 'fake', messages: [{ role: 'user', content: 'test' }], maxTokens: 10, priority: 'human' }); }
        catch (error) { failed = error.status === 402; }
        const { reasonResearchHypothesis } = await import(${JSON.stringify(researchUrl)});
        const result = await reasonResearchHypothesis('source and fixed evaluator', { gateway,
            localFetch: async () => ({ ok: true, json: async () => ({ model: 'local-test', message: { content: '{}' } }) }) });
        const { default: ledger } = await import(${JSON.stringify(ledgerUrl)});
        console.log(JSON.stringify({ calls, failed, provider: result.provider, billedCalls: ledger.getDailyReport().calls }));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', source], { cwd: root, encoding: 'utf8',
        env: { ...process.env, DEEPSEEK_API_KEY: 'fake', SOMA_DAILY_BUDGET_USD: '10' }, windowsHide: true });
    assert.deepEqual(JSON.parse(output.trim()), { calls: 1, failed: true, provider: 'local_ollama', billedCalls: 0 });
});
