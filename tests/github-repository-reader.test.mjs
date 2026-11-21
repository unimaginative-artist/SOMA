import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readGitHubRepository, compareRepositoryArchitecture, answerRepositoryTurn, parseGitHubRepositoryUrl,
    resolveRepositoryTurn, isRepositoryCapabilityQuestion, isReaCapabilityQuestion } from '../core/GitHubRepositoryReader.js';
import { evaluateDiscordReply } from '../server/discord/DiscordReplyQuality.js';

const SHA = 'a'.repeat(40);
const REPO = 'https://github.com/example-owner/rea-fixture.git';

function fakeGitHub(url) {
    let body;
    if (url.endsWith('/repos/example-owner/rea-fixture')) body = JSON.stringify({ default_branch: 'main', description: 'Reverse engineering fixture', private: false });
    else if (url.endsWith('/commits/main')) body = JSON.stringify({ sha: SHA });
    else if (url.includes('/git/trees/')) body = JSON.stringify({ tree: [
        { type: 'blob', path: 'package.json', size: 100 }, { type: 'blob', path: 'src/main.ts', size: 100 },
        { type: 'blob', path: 'tests/main.test.ts', size: 100 }
    ], truncated: false });
    else if (url.includes('/readme?')) body = '# REA Fixture\n\nInspects code with evidence.';
    else if (url.endsWith('/package.json')) body = JSON.stringify({ name: 'rea-fixture', bin: { rea: 'src/main.ts' }, scripts: { test: 'node --test' } });
    else if (url.endsWith('/src/main.ts')) body = 'export function inspect(target: string) { return target.length; }';
    else return Promise.resolve(new Response('not found', { status: 404 }));
    return Promise.resolve(new Response(body));
}

test('GitHub URL and contextual follow-up resolve to the same public repository', () => {
    assert.equal(parseGitHubRepositoryUrl(REPO).fullName, 'example-owner/rea-fixture');
    assert.equal(parseGitHubRepositoryUrl(`[REA](${REPO})`).fullName, 'example-owner/rea-fixture');
    assert.equal(parseGitHubRepositoryUrl('https://github.com.evil.test/example-owner/rea-fixture'), null);
    assert.equal(resolveRepositoryTurn('Can you actually read the repo?', [
        { role: 'user', content: REPO }, { role: 'assistant', content: 'I will read it.' }
    ]).fullName, 'example-owner/rea-fixture');
    assert.equal(resolveRepositoryTurn('How is trading?', [{ role: 'user', content: REPO }]), null);
    assert.equal(resolveRepositoryTurn('Pull it and compare it with your existing architecture',
        [{ role: 'user', content: REPO }]).fullName, 'example-owner/rea-fixture');
    assert.equal(isRepositoryCapabilityQuestion('Can you actually read a repo?'), true);
    assert.equal(isRepositoryCapabilityQuestion('If I send you a GitHub link can you look at it?'), true);
    assert.equal(isReaCapabilityQuestion('You should have the ability to reverse engineer anything'), true);
});

test('Discord quality gate rejects an invented clone claim without a receipt', () => {
    const assessment = evaluateDiscordReply({ input: REPO, reply: "I've cloned the repository. Let's take a look.", receipts: [] });
    assert.equal(assessment.acceptable, false);
    assert.equal(assessment.issues.includes('unreceipted_action_claim'), true);
    assert.equal(evaluateDiscordReply({ input: 'Did you ever figure anything out?',
        reply: "I'm in the process of cloning the repository.", receipts: [] }).issues.includes('unreceipted_action_claim'), true);
    assert.equal(evaluateDiscordReply({ input: 'Just take a comprehensive look',
        reply: "Let's start by cloning the repository and comparing it.", receipts: [] }).issues.includes('unreceipted_action_claim'), true);
    assert.equal(evaluateDiscordReply({ input: 'Nope just want a deep dive comparison',
        reply: 'Do you want me to focus on any specific aspects?', receipts: [] }).issues.includes('boilerplate_question_loop'), true);
});

test('architecture comparison persists pinned upstream and hashed local evidence', async t => {
    const evidenceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repo-compare-'));
    t.after(() => fs.rm(evidenceDir, { recursive: true, force: true }));
    const { report, evidencePath } = await compareRepositoryArchitecture(REPO,
        { fetchImpl: fakeGitHub, evidenceDir, useCache: false });
    assert.equal(report.status, 'completed');
    assert.equal(report.commitSha, SHA);
    assert.match(report.sourceReceiptId, /^repo-read-/);
    assert.ok(report.localFiles.some(file => file.path === 'arbiters/ReverseEngineeringArbiter.js' && file.sha256.length === 64));
    assert.deepEqual(JSON.parse(await fs.readFile(evidencePath, 'utf8')).findings, report.findings);
    assert.match(report.limits, /not a full clone/);
});

test('GitHub reader fetches a pinned tree and source, then persists a verifiable read receipt', async t => {
    const evidenceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repo-read-'));
    t.after(() => fs.rm(evidenceDir, { recursive: true, force: true }));
    const result = await readGitHubRepository(REPO, { fetchImpl: fakeGitHub, evidenceDir });
    const receipt = JSON.parse(await fs.readFile(result.evidencePath, 'utf8'));
    assert.equal(receipt.repository, 'example-owner/rea-fixture');
    assert.equal(receipt.commitSha, SHA);
    assert.equal(receipt.readme.read, true);
    assert.deepEqual(receipt.files.map(file => file.path), ['package.json', 'src/main.ts']);
    assert.equal(receipt.files[0].manifest.name, 'rea-fixture');
    assert.equal(receipt.files[1].sha256.length, 64);
    const followup = await answerRepositoryTurn({ message: 'You tell me what the code does',
        history: [{ role: 'user', content: REPO }], system: { reverseEngineeringArbiter: { ready: true } } });
    assert.equal(followup.receiptId, receipt.receiptId);
    assert.match(followup.response, /read example-owner\/rea-fixture on GitHub at commit/);
    assert.match(followup.response, /not cloned, executed, or edited/);
});

test('GitHub reader reaches implementation files nested inside a monorepo', async t => {
    const evidenceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repo-monorepo-'));
    t.after(() => fs.rm(evidenceDir, { recursive: true, force: true }));
    const fetchImpl = async url => {
        if (url.endsWith('/repos/example-owner/rea-fixture')) return new Response(JSON.stringify({ default_branch: 'main', private: false }));
        if (url.endsWith('/commits/main')) return new Response(JSON.stringify({ sha: SHA }));
        if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: [
            { type: 'blob', path: 'package.json', size: 100 },
            { type: 'blob', path: 'packages/agent/src/evaluate.ts', size: 100 },
        ] }));
        if (url.includes('/readme?')) return new Response('# Fixture');
        if (url.endsWith('/package.json')) return new Response('{"name":"fixture"}');
        if (url.endsWith('/packages/agent/src/evaluate.ts')) return new Response('export const evaluate = () => true;');
        return new Response('missing', { status: 404 });
    };
    const { receipt } = await readGitHubRepository(REPO, { fetchImpl, evidenceDir, useCache: false });
    assert.deepEqual(receipt.files.map(file => file.path), ['package.json', 'packages/agent/src/evaluate.ts']);
});

test('Discord repository link returns a source receipt before the chat model runs', async () => {
    const { DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    let reply;
    const msg = { channelId: 'repository-test-channel', reply: async text => { reply = text; } };
    const arbiter = { system: {} };
    const result = await DiscordArbiter.prototype._handleDiscordCommand.call(arbiter, msg, REPO, { runningHistory: [] });
    assert.equal(result.handled, true);
    assert.match(reply, /Saved read receipt: repo-read-/);
    assert.doesNotMatch(reply, /I've cloned/);
    const followup = await DiscordArbiter.prototype._handleDiscordCommand.call(arbiter, msg,
        'Can you actually read the repo?', { runningHistory: [] });
    assert.equal(followup.handled, true);
    assert.match(reply, /I read example-owner\/rea-fixture on GitHub/);
});

test('Discord comparison request executes once and hours-later status returns its durable receipt', async t => {
    const evidenceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-discord-compare-'));
    t.after(() => fs.rm(evidenceDir, { recursive: true, force: true }));
    const { DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const replies = [];
    const msg = { channelId: 'comparison-test-channel', reply: async text => { replies.push(text); } };
    const arbiter = { system: {}, _repositoryFetch: fakeGitHub, _repositoryEvidenceDir: evidenceDir };
    const link = await DiscordArbiter.prototype._handleDiscordCommand.call(arbiter, msg, REPO, { runningHistory: [] });
    assert.equal(link.handled, true);
    const afterLinkRestart = { system: {}, _repositoryFetch: fakeGitHub, _repositoryEvidenceDir: evidenceDir };
    const first = await DiscordArbiter.prototype._handleDiscordCommand.call(afterLinkRestart, msg,
        'Pull it and compare it with your existing architecture', { runningHistory: [], isAdmin: true });
    assert.equal(first.handled, true);
    assert.match(first.result.jobId, /^repository-comparison-/);
    assert.match(replies.at(-1), /State: queued/);
    const store = afterLinkRestart._repositoryJobStore;
    for (let i = 0; i < 40 && store.getJob(first.result.jobId)?.status !== 'completed'; i++)
        await new Promise(resolve => setTimeout(resolve, 10));
    const completed = store.getJob(first.result.jobId);
    assert.equal(completed.status, 'completed');
    assert.match(completed.metadata.receiptId, /^repo-comparison-/);
    assert.match(replies.at(-1), /Saved comparison receipt/);
    assert.match(replies.at(-1), /not a full clone/);
    const afterRestart = { system: {}, _repositoryFetch: async () => { throw new Error('should not fetch again'); },
        _repositoryEvidenceDir: evidenceDir };
    const later = await DiscordArbiter.prototype._handleDiscordCommand.call(afterRestart, msg,
        'Did you ever figure anything out', { runningHistory: [], isAdmin: true });
    assert.equal(later.handled, true);
    assert.equal(later.result.receiptId, completed.metadata.receiptId);
    assert.equal(replies.at(-1), replies.at(-2));
});

test('Command Bridge comparison creates a durable inspect job with a pollable receipt', async t => {
    const express = (await import('express')).default;
    const somaRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const { ExecutionJobStore } = await import('../core/ExecutionJobStore.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repo-job-api-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const store = new ExecutionJobStore({ root });
    const app = express();
    app.use(express.json());
    app.use('/api/soma', somaRoutes({ executionJobStore: store, repositoryFetch: fakeGitHub,
        repositoryEvidenceDir: path.join(root, 'evidence'), communicationHub: {},
        latencySpine: { _sloCallbackWired: true }, quadBrain: { reason: () => { throw new Error('chat fallback'); } } }));
    const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${base}/api/soma/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Compare it with your architecture', history: [{ role: 'user', content: REPO }] }) });
    assert.equal(response.status, 202);
    const payload = await response.json();
    assert.match(payload.metadata.jobId, /^repository-comparison-/);
    for (let i = 0; i < 80 && !['completed', 'failed'].includes(store.getJob(payload.metadata.jobId)?.status); i++)
        await new Promise(resolve => setTimeout(resolve, 10));
    const poll = await fetch(`${base}/api/soma/repository-jobs/${payload.metadata.jobId}`);
    assert.equal(poll.status, 200);
    const result = await poll.json();
    assert.equal(result.job.status, 'completed');
    assert.equal(result.job.verification.passed, true);
    assert.match(result.response, /Saved comparison receipt/);
});

test('Command Bridge repository link bypasses the chat model and returns a saved read receipt', async t => {
    const express = (await import('express')).default;
    const somaRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/soma', somaRoutes({ communicationHub: {}, latencySpine: { _sloCallbackWired: true },
        quadBrain: { reason: () => { throw new Error('chat model must not invent a repo read'); } } }));
    const server = await new Promise(resolve => {
        const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: REPO })
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.metadata.brain, 'REPOSITORY_READ');
    assert.match(payload.metadata.receiptId, /^repo-read-/);
    assert.match(payload.response, /src\/main.ts/);
});
