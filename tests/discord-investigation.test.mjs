import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { handleDiscordInvestigation } from '../server/discord/DiscordInvestigation.js';
import { handleCancellation } from '../server/discord/DiscordOperationalCommands.js';
import { ComputerFileDiscovery } from '../core/ComputerFileDiscovery.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';

async function fixture(t, discoveryOptions = {}) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-discord-investigation-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const project = path.join(base, 'SOMA'), personal = path.join(base, 'Documents');
    await fs.mkdir(project); await fs.mkdir(personal);
    const executor = new SomaAgenticExecutor({ maxIterations: 8, sessionTimeout: 5000 });
    executor.inspectionRoot = project; executor._tools = {}; executor.jobStore = new ExecutionJobStore({ root: base });
    const system = { agenticExecutor: executor,
        computerFileDiscovery: new ComputerFileDiscovery({ roots: [project, personal], pageMs: 5000, ...discoveryOptions }),
        quadBrain: { reason: async () => { throw new Error('No conversational fallback permitted'); } } };
    system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
    system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(base, 'transactions.jsonl') }).initialize(system);
    system.chatRuntime = new ChatRuntimeAdapter({ system });
    const arbiter = new DiscordArbiter({ masterId: 'owner' }); arbiter.system = system;
    arbiter._recordDiscordInteraction = async () => {};
    arbiter._handleAdminOperationalAction = async () => { throw new Error('Must use shared runtime before the legacy dispatcher'); };
    let sequence = 0;
    const message = (overrides = {}) => {
        const replies = [], edits = [];
        return { id: `m${++sequence}`, author: { id: 'owner' }, channelId: 'channel', guildId: 'guild',
            replies, edits, reply: async payload => { replies.push(payload); return { edit: async edit => edits.push(edit) }; }, ...overrides };
    };
    return { base, project, personal, executor, system, arbiter, message };
}

test('Discord command ingress executes a casual computer search and delivers actual receipts', async t => {
    const h = await fixture(t);
    const target = path.join(h.personal, 'notes.txt');
    await fs.writeFile(target, 'The concieve subsystem lives outside SOMA.');
    const msg = h.message();
    const result = await h.arbiter._handleDiscordCommand(msg, 'hey looking for a file that have concieve in it');
    assert.equal(result.handled, true); assert.equal(result.result.done, true);
    assert.ok(result.toolsUsed.includes('computer_search'));
    assert.equal(result.result.cognitiveTransaction.lane, 'agentic');
    assert.match(msg.replies[0].content, /Let me check/);
    assert.match(msg.edits[0].content, /notes\.txt:1/);
    assert.match(msg.edits[0].content, /outside SOMA/);
    assert.ok(result.result.observations.some(o => o.result?.matches?.some(m => m.path === target)));
    assert.deepEqual(msg.edits[0].allowedMentions, { parse: [] });
    const before = await fs.readFile(path.join(h.base, 'transactions.jsonl'), 'utf8');
    await h.arbiter._handleDiscordCommand(msg, 'hey looking for a file that have concieve in it');
    assert.equal(await fs.readFile(path.join(h.base, 'transactions.jsonl'), 'utf8'), before, 'duplicate Discord deliveries must not rerun tools');
    assert.equal(msg.replies.length, 1);
});

test('Discord search resumes and incorporates a correction in the same actor/channel scope', async t => {
    const h = await fixture(t, { maxFilesPerPage: 1 });
    await fs.writeFile(path.join(h.personal, 'a.txt'), 'nothing');
    await fs.writeFile(path.join(h.personal, 'z.txt'), 'concieve');
    h.executor.maxIterations = 1;
    const first = h.message();
    let result = await h.arbiter._handleDiscordCommand(first, 'hey looking for a file that have concieve in it');
    assert.equal(result.result.state, 'incomplete');
    assert.match(first.edits[0].content, /Search is partial/);
    assert.match(first.edits[0].content, /keep looking/);
    h.executor.maxIterations = 8;
    for (let i = 0; i < 8 && !result.result.done; i++) result = await h.arbiter._handleDiscordCommand(h.message(), 'keep looking');
    assert.equal(result.result.done, true);
    assert.ok(result.result.observations.some(o => o.result?.matches?.some(m => m.path === path.join(h.personal, 'z.txt'))));
    const corrected = await h.arbiter._handleDiscordCommand(h.message(), `look in "${h.personal}"`);
    const search = corrected.result.observations.find(o => o.tool === 'computer_search');
    assert.deepEqual(search.result.coverage.roots, [h.personal]);
    assert.equal((await handleDiscordInvestigation(h.arbiter, h.message({ channelId: 'elsewhere' }), 'keep looking')).handled, false);
    assert.equal((await handleDiscordInvestigation(h.arbiter, h.message({ author: { id: 'other' } }), 'keep looking')).handled, false);
});

test('a username or caller-provided admin flag cannot authorize a Discord search', async t => {
    const h = await fixture(t);
    let called = false; h.system.chatRuntime.handle = async () => { called = true; };
    const msg = h.message({ author: { id: 'impostor', username: 'Owner' } });
    const result = await h.arbiter._handleDiscordCommand(msg, 'hey looking for a file that have concieve in it', { isAdmin: true });
    assert.equal(result.authorized, false); assert.equal(called, false);
    assert.match(msg.replies[0].content, /Access denied/);
});

test('Discord investigations support cancellation through the existing task command', async t => {
    const h = await fixture(t);
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    h.system.chatRuntime.handle = async ({ options, trustedActionAuthority }) => {
        assert.equal(trustedActionAuthority, true);
        options.onProgress({ message: 'Let me check filenames.' }); started();
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
        return { state: 'cancelled', text: 'Inspection cancelled.' };
    };
    const msg = h.message();
    const pending = h.arbiter._handleDiscordCommand(msg, 'hey looking for a file that have concieve in it');
    await ready;
    const cancellation = h.message();
    assert.equal((await handleCancellation(h.arbiter, cancellation, 'cancel task')).handled, true);
    assert.equal((await pending).result.state, 'cancelled');
    assert.match(msg.edits[0].content, /cancelled/);
    assert.equal(h.arbiter._conversationAbortControllers.size, 0);
});

test('Discord delivers long receipt output without truncation or an invented completion', async t => {
    const h = await fixture(t);
    const paths = Array.from({ length: 30 }, (_, i) => `${h.personal}/${'long-file-name-'.repeat(9)}${i}.txt`);
    h.system.chatRuntime.handle = async () => ({ state: 'incomplete', observations: [{ tool: 'computer_search', outcome: { ok: true }, result: {
        query: 'concieve', matches: paths.map(p => ({ path: p, matchType: 'name' })), cursor: 'opaque',
        coverage: { roots: [h.personal], complete: false, scannedFiles: 40, contentFilesRead: 5 },
    } }] });
    const msg = h.message();
    await h.arbiter._handleDiscordCommand(msg, 'hey looking for a file that have concieve in it');
    const delivered = msg.replies.map(p => p.content).join('\n');
    for (const p of paths) assert.ok(delivered.includes(p));
    assert.ok(msg.replies.every(p => p.content.length <= 1850));
    assert.match(delivered, /Search is partial/);
});
