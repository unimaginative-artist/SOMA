import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sourcePath = process.argv[2] || process.env.MAX_ROUTING_TEST_SOURCE || new URL('../data/maintenance/provider-routing-machine-b/Brain.js', import.meta.url);
const module = new vm.SourceTextModule(fs.readFileSync(sourcePath, 'utf8'), {
    initializeImportMeta(meta) { meta.url = new URL('./worker-fixture/Brain.js', import.meta.url).href; },
});
await module.link(async specifier => {
    const exports = specifier === 'node-fetch' ? { default: () => assert.fail('No real inference requests in tests') }
        : specifier === './EconomicsEngine.js' ? { EconomicsEngine: class {} }
        : await import(specifier);
    return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    });
});
await module.evaluate();
const { Brain } = module.namespace;

function brainFixture() {
    const brain = new Brain({ clusterRole: 'standalone' }, { localFirst: false,
        deepseekKey: 'fake-worker-key-123456', ollamaModelFast: 'local-fast' });
    brain._ready = true;
    brain._fast.ready = true;
    brain._fast.backend = 'ollama';
    brain._smart.backend = 'deepseek';
    brain._smart.ollamaCodeModel = 'local-code';
    brain._smart.ollamaModel = 'local-smart';
    brain._ollama = async model => ({ text: 'local', metadata: { backend: 'ollama', model } });
    brain._checkOllama = async () => null;
    brain._deepseek = () => assert.fail('Background work reached cloud');
    return brain;
}

test('Machine B background code, smart tasks, and fast heartbeats cannot call cloud', async () => {
    const brain = brainFixture();
    assert.equal(brain._cloudAllowed(), false);
    assert.equal(brain._cloudAllowed('heartbeat'), false);
    for (const tier of ['fast', 'smart', 'code']) {
        const result = await brain.think('debug code', { tier, allowSomaFallback: false });
        assert.equal(result.metadata.backend, 'ollama');
    }
});

test('Machine B local failure cannot escalate background or fast foreground work to cloud', async () => {
    const brain = brainFixture();
    brain._ollama = async () => { throw new Error('local offline'); };
    brain._fast.ready = false;
    for (const origin of ['background', 'interactive']) {
        assert.equal((await brain.think('heartbeat', { tier: 'fast', origin })).metadata.backend, 'none');
    }
});

test('Machine B independent code proposals preserve their no-SOMA-callback failure contract', async () => {
    const brain = brainFixture();
    brain.max.soma = { available: true, think: () => assert.fail('Independent proposal called SOMA') };
    brain._ollama = async () => { throw new Error('local offline'); };
    await assert.rejects(brain.think('debug code', { tier: 'code', allowSomaFallback: false }), /independent|local|unavailable/i);
});

test('Machine B interactive cloud eligibility still respects worker permissions and budgets', async t => {
    const brain = brainFixture();
    assert.equal(brain._cloudAllowed('interactive'), true);
    brain._deepseek = async () => ({ text: 'cloud', metadata: { backend: 'deepseek' } });
    assert.equal((await brain.think('debug code', { tier: 'code', origin: 'interactive', allowSomaFallback: false })).metadata.backend, 'deepseek');
    brain.max.economics = { isOverBudget: () => true };
    assert.equal(brain._cloudAllowed('interactive'), false);
    brain.max.economics = null;
    brain.max.clusterRole = 'worker';
    const saved = process.env.MAX_WORKER_ALLOW_CLOUD;
    t.after(() => { if (saved === undefined) delete process.env.MAX_WORKER_ALLOW_CLOUD; else process.env.MAX_WORKER_ALLOW_CLOUD = saved; });
    process.env.MAX_WORKER_ALLOW_CLOUD = 'false';
    assert.equal(brain._cloudAllowed('interactive'), false);
    assert.equal(brain.getStatus().routingPolicy.background, 'local_only');
});
