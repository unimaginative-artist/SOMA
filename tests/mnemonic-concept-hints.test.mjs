import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';
import { memoryConceptHint } from '../core/MemoryConceptHints.js';

async function fixture(t) {
    const m = new MnemonicArbiter({dbPath:':memory:', redisUrl:null, skipEmbedder:true, conceptHints:true});
    m.log = () => {};
    await m._initSQLite();
    t.after(async () => { await m.redis?.quit?.(); m.db.close(); });
    return m;
}

test('on/off comparison: four differently worded requests retrieve existing SQLite memories, not new assertions', async t => {
    const m = await fixture(t);
    const cases = [
        ['Find the regression trial', 'The test passed on Monday.'],
        ['Which classroom test?', 'The quiz is about geography.'],
        ['What was retained by RSI?', 'Recursive self-improvement kept its baseline.'],
        ['AVAX divergence RSI?', 'Relative strength index crossed its threshold.']
    ];
    for (const [,content] of cases) await m.remember(content);
    await m.remember('The latest deployment succeeded.');
    for (const [query,content] of cases) {
        m.config.conceptHints = false;
        assert.equal((await m.recall(query)).results.length,0,query);
        m.config.conceptHints = true;
        const result = await m.recall(query);
        assert.deepEqual(result.results.map(r=>r.content),[content],query);
        assert.ok(result.retrievalHint.source);
    }
    assert.equal(m.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n,5);
});

test('ambiguous, out-of-domain, unrelated and conflicting contexts get no hint', () => {
    for (const query of ['RSI?', 'do it', 'clinical trial software', 'unit tests', 'RSI trading and self-repair',
        'student software test','trial subscription','latest update','RSI recursive self-improvement'])
        assert.equal(memoryConceptHint(query),null,query);
});

test('literal SQLite hits take priority; public recall never expands into private memory',async t => {
    const m = await fixture(t);
    await m.remember('Regression trial number 7.');
    await m.remember('Private test evidence.');
    const direct = await m.recall('regression trial');
    assert.equal(direct.results[0].content,'Regression trial number 7.');
    assert.equal(direct.retrievalHint,undefined);
    const scoped = await m.recall('regression trial',5,{publicScope:{source:'twitch_public',channel:'tester',viewerId:'42'}});
    assert.deepEqual(scoped.results,[]);
    assert.equal(scoped.retrievalHint,undefined);
});

test('only the candidate embedding receives the extra term; reranking keeps the original question', async t => {
    const m = await fixture(t), seen = [];
    m.vectorStore.set('receipt',{vector:[1,0],content:'Actual test receipt.'});
    m.embedder = async q => {seen.push(q);return {data:[1,0]};};
    m.reranker = async q => {seen.push(q);return 0.9;};
    const r = await m.recall('regression trial');
    assert.deepEqual(seen,['regression trial test','regression trial']);
    assert.equal(r.tier,'warm');
    assert.match(r.retrievalHint.source,/\/r\/Synonym/);
});
