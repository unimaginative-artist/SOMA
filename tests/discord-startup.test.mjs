import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { initializeDiscordInterface } from '../server/discord/DiscordStartup.js';

test('Discord startup publishes its connecting state and is idempotent across boot phases', async () => {
    const system = {};
    let release, created = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const discord = { connected: false, async onInitialize() { await gate; this.connected = true; } };
    const first = initializeDiscordInterface(system, { create: async () => { created++; return discord; } });
    await Promise.resolve();
    assert.equal(system.discordArbiter, discord);
    assert.equal(system.discordStartup.state, 'connecting');
    assert.equal(initializeDiscordInterface(system), first);
    release();
    assert.equal(await first, discord);
    assert.equal(system.discordStartup.state, 'ready');
    assert.equal(created, 1);
});

test('a gateway failure stays visible instead of disappearing as Not loaded', async () => {
    const system = {};
    const discord = { onInitialize: async () => { throw new Error('gateway timeout'); } };
    assert.equal(await initializeDiscordInterface(system, { create: async () => discord }), null);
    assert.equal(system.discordStartup.state, 'failed');
    assert.equal(system.discordArbiter.lastError, 'gateway timeout');
});

test('production begins Discord startup before awaiting optional learning systems', async () => {
    const source = await fs.readFile('core/SomaBootstrapV2.js', 'utf8');
    const method = source.slice(source.indexOf('_loadHardenedASI(system) {'));
    assert.ok(method.indexOf('await initializeDiscordInterface(system)') >= 0);
    assert.ok(method.indexOf('initializeDiscordInterface(system)') < method.indexOf('await loadEssentialSystems(system)'));
});
