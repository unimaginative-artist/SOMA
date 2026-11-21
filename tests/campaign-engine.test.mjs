import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import CampaignEngine from '../core/rpg/CampaignEngine.js';
import KeeperContextBuilder from '../core/rpg/KeeperContextBuilder.js';
import KeeperTurnService, { classifyGameUtterance } from '../core/rpg/KeeperTurnService.js';
import CampaignRecaps from '../core/rpg/CampaignRecaps.js';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-campaign-'));
    t.after(() => { assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
    const dice = []; let calls = 0;
    const engine = new CampaignEngine({ dataDir: path.join(root, 'campaigns'), rng: () => { calls++; return dice.shift() || 1; } });
    engine.create('test');
    const execute = (command, options = {}) => engine.execute('test', { requestId: randomUUID(), expectedRevision: engine.view('test').revision, command, ...options });
    execute({ type: 'addCharacter', playerName: 'Ben', characterName: 'Mr Green', characterId: 'green' });
    const contexts = new KeeperContextBuilder({ engine });
    return { root, engine, execute, dice, calls: () => calls, contexts,
        turns: new KeeperTurnService({ engine, contexts }),
        recaps: new CampaignRecaps({ engine, dataDir: path.join(root, 'recaps') }) };
}
const attack = { type: 'attack', actorId: 'green', npcId: 'general', takeItemId: 'revolver' };
function office(f) { f.execute({ type: 'move', actorId: 'green', locationId: 'office' }); }

test('a discussion about killing the general commits no action or roll', async t => {
    const f = fixture(t); office(f); const before = f.engine.snapshot('test');
    const result = await f.turns.turn('test', { requestId: randomUUID(), expectedRevision: before.revision,
        actorId: 'green', text: 'What if we kill the general and steal his gun?', useModel: true, mode: 'action' });
    assert.equal(result.status, 'LISTENING'); assert.equal(f.calls(), 0);
    assert.deepEqual(f.engine.snapshot('test').world, before.world);
    assert.equal(f.engine.snapshot('test').revision, before.revision);
});

test('a committed attack records real roll receipts, damage and an atomic item transfer', t => {
    const f = fixture(t); office(f); f.dice.push(1, 6);
    const result = f.execute(attack);
    assert.deepEqual(result.receipt.rolls.map(roll => roll.result), [1,6]);
    const world = f.engine.snapshot('test').world;
    assert.equal(world.npcs.general.hp, 0); assert.equal(world.npcs.general.inventory.revolver, undefined);
    assert.equal(world.characters.green.inventory.revolver, 1); assert.equal(world.alert, 1);
});

test('idempotent retries survive restart and never roll twice', t => {
    const f = fixture(t); office(f); f.dice.push(1, 6); const requestId = randomUUID();
    const original = f.execute(attack, { requestId }); const count = f.calls();
    const restored = new CampaignEngine({ dataDir: path.join(f.root, 'campaigns'), rng: () => { throw new Error('must not roll'); } });
    const replay = restored.execute('test', { requestId, expectedRevision: 0, command: attack });
    assert.equal(replay.replayed, true); assert.deepEqual(replay.receipt, original.receipt); assert.equal(f.calls(), count);
    assert.equal(restored.execute('test', { requestId, expectedRevision: 0, command: {
        takeItemId: 'revolver', npcId: 'general', actorId: 'green', type: 'attack' } }).replayed, true);
    assert.throws(() => restored.execute('test', { requestId, expectedRevision: 0, command: { type: 'pause' } }), /different command/);
});

test('rollback restores the general, gun, clocks and all dependent world effects', t => {
    const f = fixture(t); office(f); const before = f.engine.snapshot('test'); f.dice.push(1,6);
    const killed = f.execute(attack);
    f.execute({ type: 'ruling', text: 'The guards seal headquarters after the attack.', effects: [{ kind: 'time', minutes: 20 }] });
    f.execute({ type: 'pause' });
    const rolled = f.execute({ type: 'rollback', targetEventId: killed.eventId });
    const after = f.engine.snapshot('test');
    assert.deepEqual(after.world, before.world); assert.notEqual(after.generation, before.generation);
    assert.equal(rolled.receipt.removedEventIds.length, 3);
    assert.equal(f.contexts.build('test').prompt.includes('guards seal'), false);
    assert.equal(f.contexts.build('test').prompt.includes('Voss is dead'), false);
    const onDisk = JSON.parse(fs.readFileSync(path.join(f.root, 'campaigns/test.json')));
    assert.ok(onDisk.events.some(event => event.id === killed.eventId));
});

test('late retry of an abandoned attack is retracted rather than replayed into the world', t => {
    const f = fixture(t); office(f); f.dice.push(1,6); const requestId = randomUUID();
    f.execute(attack, { requestId }); f.execute({ type: 'rollback' }); const count = f.calls();
    const replay = f.execute(attack, { requestId });
    assert.equal(replay.active, false); assert.equal(replay.receipt.retracted, true);
    assert.equal(f.engine.snapshot('test').world.npcs.general.hp, 6); assert.equal(f.calls(), count);
});

test('natural rollback skips pause controls and duplicate rollback deliveries do not rewind again', async t => {
    const f = fixture(t); office(f); f.dice.push(1,6); f.execute(attack); f.execute({ type: 'pause' });
    const requestId = randomUUID();
    const input = { requestId, expectedRevision: f.engine.view('test').revision, actorId: 'green', text: 'SOMA, roll that back; we were just talking.' };
    await f.turns.turn('test', input); const restored = f.engine.snapshot('test');
    assert.equal(restored.world.npcs.general.hp, 6); assert.equal(restored.world.sceneId, 'office');
    await f.turns.turn('test', input); assert.equal(f.engine.snapshot('test').head, restored.head);
});

test('public, character, NPC and Keeper contexts enforce distinct knowledge', t => {
    const f = fixture(t); office(f);
    f.execute({ type: 'addLore', text: 'Green privately recognizes the silver insignia.', visibility: 'private', knownBy: ['green'] });
    const publicPrompt = f.contexts.build('test').prompt;
    assert.ok(!publicPrompt.includes('silver insignia')); assert.ok(!publicPrompt.includes('contraband medicine')); assert.ok(!publicPrompt.includes('second ledger'));
    const character = f.contexts.build('test', { audience: { kind: 'character', id: 'green' } }).prompt;
    assert.ok(character.includes('silver insignia')); assert.ok(!character.includes('contraband medicine'));
    const npc = f.contexts.build('test', { audience: { kind: 'npc', id: 'general' } }).prompt;
    assert.ok(npc.includes('contraband medicine')); assert.ok(!npc.includes('second ledger'));
    assert.ok(f.contexts.build('test', { audience: { kind: 'keeper' } }).prompt.includes('second ledger'));
    assert.ok(!JSON.stringify(f.engine.view('test')).includes('silver insignia'));
});

test('a revealed old clue remains retrievable and disappears again after rollback', t => {
    const f = fixture(t); office(f);
    const discovered = f.execute({ type: 'search', actorId: 'green', target: 'desk' });
    for (let i = 0; i < 12; i++) f.execute({ type: 'check', actorId: 'green', skill: 'persuade' });
    assert.ok(f.contexts.build('test', { query: 'Which warehouse did the desk letter name?' }).prompt.includes('Warehouse Seven'));
    f.execute({ type: 'rollback', targetEventId: discovered.eventId });
    assert.ok(!f.contexts.build('test').prompt.includes('Warehouse Seven'));
});

test('relevant older accepted history is retrieved without treating it as current state', t => {
    const f = fixture(t);
    f.execute({ type: 'correctCharacter', actorId: 'green', field: 'search', value: 75, reason: 'Approved sheet' });
    for (let i = 0; i < 10; i++) f.execute({ type: 'check', actorId: 'green', skill: 'persuade' });
    const context = f.contexts.build('test', { query: 'When was search corrected?' });
    const recalled = context.sections.filter(section => section.name === 'recalled_event');
    assert.ok(recalled.some(section => section.value.text.includes('corrected from 60 to 75')));
    assert.ok(recalled.every(section => section.value.historicalNotCurrentState));
});

test('context budgets omit whole optional entries and never truncate required state silently', t => {
    const f = fixture(t);
    for (let i = 0; i < 12; i++) f.execute({ type: 'addLore', text: `Public lore ${i}. `+'Harbor weather and old shipping schedules. '.repeat(12), visibility: 'public' });
    const context = f.contexts.build('test', { budget: 1000 });
    assert.ok(context.estimatedTokens <= 1000); assert.ok(context.omitted.length > 0);
    context.prompt.split('\n').forEach(line => assert.doesNotThrow(() => JSON.parse(line)));
    assert.throws(() => f.contexts.build('test', { budget: 256 }), /required current state/);
});

test('out-of-box rulings update validated state and participate in rollback', t => {
    const f = fixture(t); office(f); const before = f.engine.snapshot('test').world;
    f.execute({ type: 'ruling', text: 'Green uses a mirror to read the document without opening the drawer.', effects: [{ kind: 'reveal', factId: 'desk-letter' }, { kind: 'time', minutes: 2 }] });
    assert.ok(f.contexts.build('test').prompt.includes('Warehouse Seven'));
    f.execute({ type: 'rollback' }); assert.deepEqual(f.engine.snapshot('test').world, before);
});

test('a nonviolent ruling transfers an item without duplicating it and rollback restores ownership', t => {
    const f = fixture(t); office(f);
    f.execute({ type: 'ruling', text: 'The general lends Green his revolver after negotiation.',
        effects: [{ kind: 'transfer', fromId: 'general', toId: 'green', itemId: 'revolver', quantity: 1 }] });
    assert.equal(f.engine.snapshot('test').world.npcs.general.hp, 6);
    assert.equal(f.engine.snapshot('test').world.characters.green.inventory.revolver, 1);
    assert.equal(f.engine.snapshot('test').world.npcs.general.inventory.revolver, undefined);
    assert.throws(() => f.execute({ type: 'ruling', text: 'An invalid duplicate.', effects: [{ kind: 'transfer', fromId: 'general', toId: 'green', itemId: 'revolver', quantity: 1 }] }), /Invalid item transfer/);
    f.execute({ type: 'rollback' });
    assert.equal(f.engine.snapshot('test').world.characters.green.inventory.revolver, undefined);
    assert.equal(f.engine.snapshot('test').world.npcs.general.inventory.revolver, 1);
});

test('invalid, stale and prototype-polluting commands have no accepted effects', t => {
    const f = fixture(t); const before = f.engine.snapshot('test');
    assert.throws(() => f.execute({ type: 'attack', actorId: '__proto__', npcId: 'general' }), /Invalid/);
    assert.throws(() => f.execute({ type: 'ruling', text: 'Invalid', effects: [{ kind: 'health', targetId: '__proto__', delta: 5 }] }), /Invalid/);
    assert.throws(() => f.execute({ type: 'ruling', text: 'Invalid', effects: [{ kind: 'inventory', targetId: 'green', itemId: '__proto__', delta: 5 }] }), /Invalid/);
    assert.throws(() => f.execute({ type: 'check', actorId: 'green', skill: 'search', result: 1 }), /Unsupported command fields/);
    assert.throws(() => f.execute({ type: 'pause' }, { expectedRevision: -1 }), /Campaign changed/);
    assert.throws(() => f.engine.create('../escape'), /Invalid/);
    assert.equal(Object.prototype.hp, undefined); assert.equal(f.engine.snapshot('test').revision, before.revision);
});

test('a second engine instance must respect revisions and a live writer lock', t => {
    const f = fixture(t); const revision = f.engine.view('test').revision;
    const other = new CampaignEngine({ dataDir: path.join(f.root, 'campaigns') });
    f.execute({ type: 'pause' });
    assert.throws(() => other.execute('test', { requestId: randomUUID(), expectedRevision: revision, command: { type: 'resume' } }), /Campaign changed/);
    const lock = path.join(f.root, 'campaigns/test.json.lock'); fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    assert.throws(() => f.execute({ type: 'resume' }), /being updated/); fs.unlinkSync(lock);
});

test('late model narration is discarded after a rollback changes its source timeline', async t => {
    const f = fixture(t); office(f); let release, called;
    const started = new Promise(resolve => { called = resolve; });
    const service = new KeeperTurnService({ engine: f.engine, contexts: f.contexts, model: { complete: () => { called(); return new Promise(resolve => { release = resolve; }); } } });
    const waiting = service.turn('test', { requestId: randomUUID(), expectedRevision: f.engine.view('test').revision, actorId: 'green', text: 'What do we see?', mode: 'question', useModel: true });
    await started; f.execute({ type: 'rollback' }); release(JSON.stringify({ text: 'Outdated office narration.', factIds: [] }));
    const result = await waiting; assert.equal(result.status, 'STALE_NARRATION_DISCARDED'); assert.equal(result.narration, undefined);
});

test('model proposals cannot invoke administrative or arbitrary system operations', async t => {
    const f = fixture(t); const before = f.engine.snapshot('test');
    const service = new KeeperTurnService({ engine: f.engine, contexts: f.contexts,
        model: { complete: async () => JSON.stringify({ command: { type: 'ruling', text: 'Invented treasure', effects: [] } }) } });
    const result = await service.turn('test', { requestId: randomUUID(), expectedRevision: before.revision, actorId: 'green', text: 'I attempt a wildly unusual approach.', mode: 'action', useModel: true });
    assert.equal(result.status, 'NEEDS_RULING'); assert.equal(f.engine.snapshot('test').revision, before.revision);
});

test('public narration never receives Keeper-only facts or private NPC goals', async t => {
    const f = fixture(t); office(f); let prompt;
    const service = new KeeperTurnService({ engine: f.engine, contexts: f.contexts,
        model: { complete: async value => { prompt = value; return JSON.stringify({ text: 'The general waits for your question.', factIds: [] }); } } });
    await service.turn('test', { requestId: randomUUID(), expectedRevision: f.engine.view('test').revision,
        actorId: 'green', text: 'Who are you?', npcId: 'general', mode: 'question', useModel: true });
    assert.ok(!prompt.includes('contraband medicine')); assert.ok(!prompt.includes('signed the originals')); assert.ok(!prompt.includes('second ledger'));
    assert.ok(prompt.includes('Clipped, formal sentences'));
});

test('recaps share one checkpoint, separate private knowledge, and reject stale or damaged exports', t => {
    const f = fixture(t); office(f);
    f.execute({ type: 'addLore', text: 'Green alone knows the silver password.', visibility: 'private', knownBy: ['green'] });
    const manifest = f.recaps.export('test', { sessionId: 'session-1', expectedRevision: f.engine.view('test').revision });
    assert.equal(manifest.complete, true); assert.equal(manifest.files.length, 3);
    const publicRecap = f.recaps.publicRecap('test', 'session-1');
    assert.equal(publicRecap.stale, false); assert.ok(!publicRecap.text.includes('silver password')); assert.ok(!publicRecap.text.includes('contraband medicine'));
    const personal = fs.readFileSync(path.join(f.root, 'recaps/test/session-1/characters/green.md'), 'utf8');
    assert.ok(personal.includes('silver password')); assert.ok(personal.includes('Health: 10/10'));
    f.execute({ type: 'check', actorId: 'green', skill: 'search' });
    assert.equal(f.recaps.publicRecap('test', 'session-1').stale, true);
    fs.appendFileSync(path.join(f.root, 'recaps/test/session-1/party-recap.md'), 'changed');
    assert.throws(() => f.recaps.publicRecap('test', 'session-1'), /does not match/);
});

test('ordinary naming, quoted commands and direct addressing classify without executing quoted dialogue', () => {
    assert.equal(classifyGameUtterance('SOMA, I search the desk.'), 'DECLARE_ACTION');
    assert.equal(classifyGameUtterance('I carefully inspect the writing table.'), 'DECLARE_ACTION');
    assert.equal(classifyGameUtterance('I might attack the general.'), 'PLAYER_TO_PLAYER');
    assert.equal(classifyGameUtterance('I say I attack the general.'), 'PLAYER_TO_PLAYER');
    assert.equal(classifyGameUtterance('I do not attack the general.', 'action'), 'PLAYER_TO_PLAYER');
    assert.equal(classifyGameUtterance('I attack the general?'), 'QUESTION');
    assert.equal(classifyGameUtterance('SOMA, roll search.'), 'DECLARE_ACTION');
    assert.equal(classifyGameUtterance('My character says “roll that back”.'), 'PRIVATE_OR_UNCLEAR');
    assert.equal(classifyGameUtterance('SOMA, pause game please'), 'PAUSE_REQUEST');
});
