import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { ComputerFileDiscovery } from '../core/ComputerFileDiscovery.js';
import { fileDiscoveryRequest } from '../core/FileDiscoveryRequest.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import LatencySpine from '../core/LatencySpine.js';
import { normalizeFilesystemEntry } from '../core/FilesystemEntries.js';
import { registerComputerDiscoveryTools } from '../core/ComputerDiscoveryTools.js';
import { ToolRegistry } from '../core/ToolRegistry.js';

async function fixture(t, options = {}) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-computer-discovery-'));
    const project = path.join(base, 'SOMA'), personal = path.join(base, 'Documents');
    await fs.mkdir(project); await fs.mkdir(personal);
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const service = new ComputerFileDiscovery({ roots: [project, personal], pageMs: 5000, ...options });
    return { base, project, personal, service };
}

test('casual filename and content requests need no command wording', () => {
    for (const text of ['hey looking for a file that have concieve in it', "I'm looking for a file with concieve in it",
        'Can you search my computer for concieve?', 'Find a file that contains concieve', 'Find concieve files']) {
        assert.equal(fileDiscoveryRequest(text)?.query, 'concieve', text);
        assert.equal(new CognitiveRuntime().classify({ message: text }).domain, 'inspection');
    }
    assert.equal(fileDiscoveryRequest('Find files named concieve').mode, 'name');
    assert.equal(fileDiscoveryRequest('Search file contents for concieve').mode, 'content');
    assert.deepEqual(fileDiscoveryRequest('Find a file with "concieve" in "C:\\My Files"'), { query: 'concieve', mode: 'both', root: 'C:\\My Files' });
    for (const text of ['I already found the file with concieve in it', 'I spent all day searching files', 'Can you search my computer?',
        'Can you check how core/worker.js works?', 'Find files containing concieve then delete them']) assert.equal(fileDiscoveryRequest(text), null, text);
});

test('one search finds real filename and content hits outside the project, with literal matching', async t => {
    const h = await fixture(t);
    const named = path.join(h.project, 'Concieve-module.js'), content = path.join(h.personal, 'notes.txt');
    await fs.writeFile(named, '// actual module');
    await fs.writeFile(content, 'Other text\nThe Concieve project is documented here.\n');
    const result = await h.service.search({ query: 'concieve', mode: 'both' }, { ownerId: 'owner:chat' });
    assert.equal(result.coverage.complete, true);
    assert.equal(result.cursor, null);
    assert.deepEqual(result.matches.map(m => m.path).sort(), [named, content].sort());
    assert.equal(result.matches.find(m => m.path === content).line, 2);
    assert.ok(result.results.every(p => path.isAbsolute(p)));
    const noRegex = await h.service.search({ query: '.*', mode: 'content' }, { ownerId: 'owner:chat' });
    assert.equal(noRegex.status, 'empty');
    const read = await h.service.read({ path: content, startLine: 2, maxLines: 1 });
    assert.match(read.content, /Concieve project/);
    assert.equal(read.startLine, 2);
});

test('large searches resume from a cursor without rescanning; another chat cannot use the cursor', async t => {
    const h = await fixture(t, { maxFilesPerPage: 1 });
    for (let i = 0; i < 4; i++) await fs.writeFile(path.join(h.personal, `file${i}.txt`), i === 3 ? 'concieve' : 'other');
    let result = await h.service.search({ query: 'concieve' }, { ownerId: 'owner:chat1' });
    assert.equal(result.status, 'partial');
    assert.equal(result.coverage.complete, false);
    await assert.rejects(h.service.search({ cursor: result.cursor }, { ownerId: 'owner:chat2' }), /different conversation/);
    await assert.rejects(h.service.search({ cursor: result.cursor, query: 'other' }, { ownerId: 'owner:chat1' }), /do not match/);
    const found = [...result.matches];
    let previousFiles = result.coverage.scannedFiles;
    while (result.cursor) {
        result = await h.service.search({ cursor: result.cursor }, { ownerId: 'owner:chat1' });
        assert.ok(result.coverage.scannedFiles >= previousFiles);
        previousFiles = result.coverage.scannedFiles;
        found.push(...result.matches);
    }
    assert.equal(result.coverage.scannedFiles, 4);
    assert.equal(found.length, 1);
    assert.equal(found[0].path, path.join(h.personal, 'file3.txt'));
});

test('exclusions, oversized files and generated trees are reported instead of pretending all contents were read', async t => {
    const h = await fixture(t);
    await fs.mkdir(path.join(h.personal, 'node_modules'));
    await fs.writeFile(path.join(h.personal, 'node_modules', 'generated.txt'), 'concieve');
    await fs.writeFile(path.join(h.personal, '.env'), 'secret=concieve');
    await fs.writeFile(path.join(h.personal, 'large.txt'), 'concieve' + 'x'.repeat(1024 * 1024));
    await fs.writeFile(path.join(h.personal, 'binary.dat'), Buffer.from([0, 1, 2]));
    const result = await h.service.search({ query: 'concieve', mode: 'content' }, { ownerId: 'owner' });
    assert.equal(result.count, 0);
    assert.ok(result.skipped.protectedContent > 0);
    assert.ok(result.skipped.directories > 0);
    assert.ok(result.skipped.oversized > 0);
    assert.ok(result.skipped.binary > 0);
    assert.match(result.exclusions.content, /Text files up to 1 MiB/);
    await assert.rejects(h.service.read({ path: path.join(h.personal, '.env') }), /Sensitive/);
    await assert.rejects(h.service.read({ path: path.join(h.base, 'outside.txt') }), /outside/);
    const included = await h.service.search({ query: 'concieve', mode: 'content', includeGenerated: true }, { ownerId: 'owner' });
    assert.equal(included.count, 1);
});

test('a junction cannot escape configured discovery roots', async t => {
    const h = await fixture(t);
    const outside = path.join(h.base, 'outside'); await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'concieve.txt'), 'private test content');
    const link = path.join(h.project, 'linked');
    try { await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not allow test links'); throw error; }
    const result = await h.service.search({ query: 'concieve' }, { ownerId: 'owner' });
    assert.equal(result.count, 0);
    assert.ok(result.skipped.links > 0);
    await assert.rejects(h.service.read({ path: path.join(link, 'concieve.txt') }), /escapes discovery roots/);
});

test('computer search honors cancellation and refuses an unbound principal', async t => {
    const h = await fixture(t);
    const controller = new AbortController(); controller.abort(new Error('owner cancelled'));
    await assert.rejects(h.service.search({ query: 'concieve' }, { ownerId: 'owner', signal: controller.signal }), /owner cancelled/);
    await assert.rejects(h.service.search({ query: 'concieve' }), /Authenticated owner/);
});

test('Windows cloud-file reparse entries remain searchable while actual links remain links', async () => {
    const entry = { name: 'ConcieveExpertiseArbiter.js', isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
    const regular = await normalizeFilesystemEntry('arbiters', entry, async () => ({ isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false }));
    assert.equal(regular.isFile(), true);
    assert.equal(regular.isSymbolicLink(), false);
    const link = await normalizeFilesystemEntry('arbiters', entry, async () => ({ isSymbolicLink: () => true }));
    assert.equal(link.isSymbolicLink(), true);
});

test('the shared registry uses the same discovery service and requires owner provenance', async t => {
    const h = await fixture(t);
    await fs.writeFile(path.join(h.personal, 'concieve.txt'), 'Actual file');
    await fs.writeFile(path.join(h.personal, 'other.txt'), 'concieve');
    const registry = new ToolRegistry({ logger: { log() {}, warn() {}, error() {} } });
    registerComputerDiscoveryTools(registry, { computerFileDiscovery: h.service });
    await assert.rejects(registry.execute('computer_search', { query: 'concieve', owner: true }), /authenticated owner/);
    const result = await registry.execute('computer_search', { root: h.personal, namePattern: 'concieve' }, { actor: 'DiscordOperator', authorityTier: 'frontier' });
    assert.equal(result.mode, 'name', 'legacy filename requests retain their meaning');
    assert.equal(result.count, 1);
    assert.equal(result.results[0], path.join(h.personal, 'concieve.txt'));
    assert.equal(registry.getTool('computer_search').readOnly, true);
});

test('normal web chat finds a content-only file outside SOMA and resumes unfinished discovery without a model', async t => {
    const h = await fixture(t, { maxFilesPerPage: 1 });
    await fs.writeFile(path.join(h.personal, 'a.txt'), 'nothing here');
    await fs.writeFile(path.join(h.personal, 'z.txt'), 'The concieve module is documented here.');
    const executor = new SomaAgenticExecutor({ maxIterations: 1, sessionTimeout: 5000 });
    executor.inspectionRoot = h.project; executor._tools = {}; executor.jobStore = new ExecutionJobStore({ root: h.base });
    const system = { ready: true, agenticExecutor: executor, computerFileDiscovery: h.service, communicationHub: {}, latencySpine: new LatencySpine(),
        quadBrain: { reason: async () => { throw new Error('No language-only fallback permitted'); } } };
    system.latencySpine._sloCallbackWired = true;
    system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
    system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(h.base, 'transactions.jsonl') }).initialize(system);
    system.chatRuntime = new ChatRuntimeAdapter({ system });
    const trustBefore = process.env.STUDIO_TRUST_LOCAL_DEV; process.env.STUDIO_TRUST_LOCAL_DEV = '1';
    t.after(() => { if (trustBefore === undefined) delete process.env.STUDIO_TRUST_LOCAL_DEV; else process.env.STUDIO_TRUST_LOCAL_DEV = trustBefore; });
    const somaRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express(); app.use(express.json()); app.use('/api/soma', somaRoutes(system));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const post = (message, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ message, sessionId: 'casual-search', owner: true, trustedActionAuthority: true }),
    }).then(r => r.json());
    let response = await post('hey looking for a file that have concieve in it');
    assert.equal(response.metadata.execution.state, 'incomplete');
    assert.match(response.response, /Search is partial/);
    executor.maxIterations = 8;
    for (let i = 0; i < 8 && !response.metadata.execution.done; i++) response = await post('keep looking');
    assert.equal(response.metadata.execution.done, true);
    assert.match(response.response, /z\.txt:1/);
    assert.ok(response.metadata.execution.toolsUsed.includes('computer_search'));
    assert.equal(response.metadata.execution.evidence[0].result.matches[0].path, path.join(h.personal, 'z.txt'));
    const scoped = await post(`look in "${h.personal}"`);
    assert.equal(scoped.metadata.execution.done, true);
    assert.deepEqual(scoped.metadata.execution.evidence[0].result.coverage.roots, [h.personal]);
    const denied = await post('hey looking for a file that have concieve in it', { 'x-axis-user-id': 'other-user' });
    assert.equal(denied.success, false);
    assert.equal(denied.metadata.execution.stopReason, 'operator_required');
    const streamed = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hey looking for a file that have concieve in it', sessionId: 'stream-search', stream: true }),
    });
    assert.match(streamed.headers.get('content-type'), /text\/event-stream/);
    const events = (await streamed.text()).split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.replace(/^data:\s*/, '')));
    assert.equal(events[0].progress, true);
    assert.equal(events[0].tool, 'computer_search');
    assert.match(events[0].message, /Let me check/);
    assert.equal(events.at(-1).done, true);
    assert.equal(events.at(-1).metadata.execution.state, 'completed');
    assert.ok(events.filter(event => event.progress && event.tool === 'computer_search').length >= 2, 'empty pages continue automatically during the same turn');
});
