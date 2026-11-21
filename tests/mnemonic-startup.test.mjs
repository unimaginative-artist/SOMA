import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';
import { MEMORY_STARTUP_VERSION } from '../core/Phase1DeploymentAcceptance.js';
import { memoryRuntimeReadiness } from '../core/RuntimeQuiescence.js';

test('lightweight readiness is stamped only after memory initialization and tracks live state', async t => {
    const memory = new MnemonicArbiter({ skipEmbedder: true, redisUrl: null, dbPath: ':memory:' });
    memory.log = () => {};
    t.after(() => memory.db?.open && memory.db.close());
    assert.equal(memoryRuntimeReadiness({ mnemonicArbiter: memory }).version, null);
    await memory._initSQLite();
    await memory._initAI();
    assert.deepEqual(memoryRuntimeReadiness({ mnemonicArbiter: memory }), {
        version: MEMORY_STARTUP_VERSION, lightweightRequested: true,
        embedderLoaded: false, rerankerLoaded: false, coldStorageOnline: true
    });
    memory.embedder = () => {};
    assert.equal(memoryRuntimeReadiness({ mnemonicArbiter: memory }).embedderLoaded, true);
    memory.db.close();
    assert.equal(memoryRuntimeReadiness({ mnemonicArbiter: memory }).coldStorageOnline, false);
    assert.equal(memoryRuntimeReadiness({}).version, null);
});

test('lightweight startup preserves stored memories and recalls them after reopening SQLite', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-memory-startup-'));
    const dbPath = path.join(root, 'memory.db');
    const instances = [];
    t.after(async () => {
        for (const memory of instances) if (memory.db?.open) memory.db.close();
        await fs.rm(root, { recursive: true, force: true });
    });
    async function open() {
        const memory = new MnemonicArbiter({ skipEmbedder: true, redisUrl: null, dbPath });
        instances.push(memory);
        memory.log = () => {};
        await memory._initSQLite();
        await memory._initAI();
        return memory;
    }
    const first = await open();
    first.db.prepare(`INSERT INTO memories (id, content, metadata, created_at, accessed_at, importance, tier)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run('persisted-proof', 'Verified agency proof remains available.',
        JSON.stringify({ source: 'startup-regression-fixture' }), Date.now(), Date.now(), 0.8, 'cold');
    first.db.close();
    const second = await open();
    const recalled = await second.recall('verified agency proof', 3);
    assert.equal(recalled.tier, 'cold');
    assert.equal(recalled.results[0]?.id, 'persisted-proof');
    assert.equal(recalled.results[0]?.metadata.source, 'startup-regression-fixture');
    assert.equal(second.embedder, null);
    assert.equal(second.reranker, null);
    assert.equal(second.db.prepare('SELECT COUNT(*) AS count FROM memories').get().count, 1);
});

test('lightweight startup is explicit and does not silently change the default memory mode', () => {
    assert.equal(new MnemonicArbiter().config.skipEmbedder, false);
    assert.equal(new MnemonicArbiter({ skipEmbedder: 'true' }).config.skipEmbedder, false);
    assert.equal(new MnemonicArbiter({ skipEmbedder: true }).config.skipEmbedder, true);
});
