import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';

async function fixture(t) {
    const m = new MnemonicArbiter({ dbPath: ':memory:', redisUrl: null, skipEmbedder: true, lazyEmbedder: true });
    m.log = () => {};
    await m._initSQLite();
    await m._initAI();
    t.after(async () => { await m.redis?.quit?.(); m.db.close(); });
    return m;
}
test('concurrent first recalls share loading and failed weights leave cold recall available', async t => {
    const m = await fixture(t);
    await m.remember('Teal fixture preference.');
    let loads = 0;
    m._loadSemanticModels = async () => { loads++; await new Promise(r => setImmediate(r)); throw Error('no cached weights'); };
    const reads = await Promise.all([m.recall('teal'), m.recall('fixture'), m.recall('preference')]);
    assert.ok(reads.every(r => r.tier === 'cold' && r.results.length === 1));
    await m.recall('teal');
    assert.equal(loads, 1);
});
test('public scoped retrieval never initializes the private embedding models', async t => {
    const m = await fixture(t);
    let loads = 0;
    m._loadSemanticModels = async () => { loads++; };
    await m.remember('private teal reminder');
    const r = await m.recall('teal', 2, { publicScope: { source: 'twitch_public', channel: 'tester', viewerId: '123' } });
    assert.equal(loads, 0);
    assert.deepEqual(r.results, []);
});
test('warm inference error falls back to SQL and incompatible vectors cannot suppress compatible candidates', async t => {
    const m = await fixture(t);
    await m.remember('key fixture');
    m.embedder = async () => ({ data: [1, 0] });
    m.vectorStore.set('wrong-dim', { vector: [1], content: 'wrong' });
    m.vectorStore.set('valid', { vector: [1, 0], content: 'correct' });
    m.reranker = async () => { throw Error('inference unavailable'); };
    const cold = await m.recall('key');
    assert.equal(cold.results[0].content, 'key fixture');
    m.reranker = async () => 0.9;
    const warm = await m.recall('other');
    assert.equal(warm.tier, 'warm');
    assert.equal(warm.results[0].id, 'valid');
});
