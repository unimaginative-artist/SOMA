import test from 'node:test';
import assert from 'node:assert/strict';
import { SomaAgenticExecutor, agenticNumCtx } from '../core/SomaAgenticExecutor.js';

// _callDirectAPI with forceLocal goes straight to Ollama /api/generate. A stubbed
// fetch records the request body; nothing leaves the process.
async function callWithStub(reply, env = {}) {
    const saved = { fetch: globalThis.fetch, ctx: process.env.SOMA_AGENTIC_NUM_CTX, ds: process.env.DEEPSEEK_API_KEY };
    const bodies = [];
    const warnings = [];
    const savedWarn = console.warn;
    globalThis.fetch = async (url, init) => {
        bodies.push({ url: String(url), body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => reply };
    };
    console.warn = (...args) => warnings.push(args.join(' '));
    delete process.env.DEEPSEEK_API_KEY;
    if ('SOMA_AGENTIC_NUM_CTX' in env) process.env.SOMA_AGENTIC_NUM_CTX = env.SOMA_AGENTIC_NUM_CTX;
    else delete process.env.SOMA_AGENTIC_NUM_CTX;
    try {
        const executor = new SomaAgenticExecutor();
        const result = await executor._callDirectAPI('SYSTEM', 'TASK', true, { action: 'inspection' });
        return { result, bodies, warnings };
    } finally {
        globalThis.fetch = saved.fetch;
        console.warn = savedWarn;
        if (saved.ctx === undefined) delete process.env.SOMA_AGENTIC_NUM_CTX; else process.env.SOMA_AGENTIC_NUM_CTX = saved.ctx;
        if (saved.ds !== undefined) process.env.DEEPSEEK_API_KEY = saved.ds;
    }
}

test('local agentic calls send num_ctx (default 8192) so Ollama does not cut the prompt head', async () => {
    const { result, bodies } = await callWithStub({ response: '{"tool":"list_files","args":{}}', prompt_eval_count: 900, eval_count: 20 });
    const generate = bodies.find(b => b.url.endsWith('/api/generate'));
    assert.ok(generate, 'an /api/generate request was made');
    assert.equal(generate.body.options.num_ctx, 8192);
    assert.equal(generate.body.options.num_predict, 512);
    assert.equal(result.provider, 'ollama');
    assert.deepEqual(result.usage, { prompt_tokens: 900, completion_tokens: 20 });
});

test('SOMA_AGENTIC_NUM_CTX overrides the window, clamped to a sane range', async () => {
    const { bodies } = await callWithStub({ response: 'x' }, { SOMA_AGENTIC_NUM_CTX: '16384' });
    assert.equal(bodies.find(b => b.url.endsWith('/api/generate')).body.options.num_ctx, 16384);
    assert.equal(agenticNumCtx({ SOMA_AGENTIC_NUM_CTX: '100' }), 2048);
    assert.equal(agenticNumCtx({ SOMA_AGENTIC_NUM_CTX: 'abc' }), 8192);
    assert.equal(agenticNumCtx({}), 8192);
});

test('a prompt that filled the window is reported as probably truncated', async () => {
    const { warnings } = await callWithStub({ response: 'x', prompt_eval_count: 8192 - 512 });
    assert.ok(warnings.some(w => /probably truncated/.test(w)), warnings.join('\n'));
});
