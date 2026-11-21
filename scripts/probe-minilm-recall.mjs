// Offline acceptance fixture: no live ledger, Redis, model downloads or SOMA restart.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pipeline } from '@xenova/transformers';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';

const entries = [
    ['key', 'The spare house key is hidden underneath the blue flowerpot.'],
    ['paint', 'The spare room was painted blue last week.'],
    ['old', 'Previously the dashboard accent color was amber.'],
    ['new', 'Correction: the current dashboard accent color is teal, replacing amber.'],
];
const cases = [
    ['Where is the backup key to the house?', 'key'],
    ['What is the current dashboard accent color?', 'new'],
    ['quasar redshift spectroscopy', null],
];
const memory = new MnemonicArbiter({ dbPath: ':memory:', redisUrl: null, skipEmbedder: true, lazyEmbedder: true });
memory.log = () => {};
const seed = await pipeline('feature-extraction', memory.config.embeddingModel, { local_files_only: true });
const rows = [];
try {
    await memory._initSQLite();
    await memory._initAI();
    assert.equal(memory.embedder, null);
    for (const [id, content] of entries) {
        await memory.remember(content);
        const vector = Array.from((await seed(content, { pooling: 'mean', normalize: true })).data);
        memory.vectorStore.set(id, { memoryId: id, content, vector });
    }
    for (const [query, want] of cases) {
        const start = performance.now();
        const result = await memory.recall(query, 4);
        const candidates = result.results.map(r => ({ id: entries.find(([,s]) => s === r.content)?.[0], content: r.content }));
        rows.push({ query, want, tier: result.tier, got: candidates[0]?.id ?? null, ms: Math.round(performance.now()-start), candidates });
    }
    console.log(JSON.stringify(rows.map(({candidates, ...r}) => ({ ...r, candidates: candidates.map(v => v.id) }))));
    if (process.argv.includes('--laya')) {
        const run = spawnSync('.soma_venv/Scripts/python.exe', ['scripts/probe-laya-memory.py'], {
            input: JSON.stringify(rows), encoding: 'utf8', timeout: 120000,
            env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', CUDA_VISIBLE_DEVICES: '-1', OMP_NUM_THREADS: '2' }
        });
        console.log(run.stdout);
        if (run.error || run.status !== 0) throw run.error || Error(run.stderr.slice(-2000));
    }
    assert.deepEqual(rows.map(r => r.got), cases.map(([,want]) => want));
    assert.equal(rows[0].tier, 'warm');
    for (const order of [entries.slice(0, 2), entries.slice(0, 2).reverse()]) {
        const scores = await Promise.all(order.map(([,content]) => memory.reranker(cases[0][0], content)));
        assert.ok(scores[order.findIndex(([id]) => id === 'key')] > scores[order.findIndex(([id]) => id === 'paint')]);
        console.log(JSON.stringify({ order: order.map(([id]) => id), scores }));
    }
} finally {
    await memory.redis?.quit?.();
    memory.db?.close();
    await seed.dispose();
    await memory.embedder?.dispose?.();
    await memory.reranker?.dispose?.();
}
