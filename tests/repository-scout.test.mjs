import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepositoryScout, isRepositoryScoutQuestion, repositoryScoutAnswer } from '../core/RepositoryScout.js';

test('scheduled scout persists a source-backed lead and skips repositories already read', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repository-scout-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'ledger.json');
    const searches = [];
    const reads = [];
    const fetchImpl = async url => {
        searches.push(url);
        return new Response(JSON.stringify({ items: [
            { full_name: 'example/first', html_url: 'https://github.com/example/first' },
            { full_name: 'example/second', html_url: 'https://github.com/example/second' },
        ] }));
    };
    const reader = async url => {
        reads.push(url);
        const repository = url.split('/').slice(-2).join('/');
        return { receipt: { receiptId: `repo-read-${reads.length}`, repository, commitSha: 'a'.repeat(40),
            description: 'A verified fixture', readme: { read: true }, files: [{ path: 'src/main.ts' }] },
            evidencePath: path.join(dir, `${reads.length}.json`) };
    };
    const scout = await new RepositoryScout({ fetchImpl, reader, stateFile, now: () => 1_000_000 }).initialize({ schedule: false });
    const first = await scout.run();
    const second = await scout.run();
    assert.equal(first.status, 'read');
    assert.equal(second.repository, 'example/second');
    assert.equal(first.finding.adoption, 'none');
    assert.equal(first.readReceiptId, 'repo-read-1');
    assert.equal(reads.length, 2);
    assert.equal(searches.length, 2);
    const reloaded = await new RepositoryScout({ fetchImpl, reader, stateFile }).initialize({ schedule: false });
    assert.equal(reloaded.status().runCount, 2);
    assert.equal(reloaded.status().lastRun.repository, 'example/second');
    assert.equal((await fs.readFile(stateFile, 'utf8')).includes('research_lead'), true);
});

test('a failed GitHub search leaves a durable failure and schedules a retry', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repository-scout-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    let calls = 0;
    const scout = await new RepositoryScout({ stateFile: path.join(dir, 'ledger.json'),
        fetchImpl: async () => { calls++; return new Response('', { status: 429 }); },
        reader: () => { throw new Error('must not read'); }, now: () => 1_000_000 }).initialize({ schedule: false });
    const [first, same] = await Promise.all([scout.run(), scout.run()]);
    assert.equal(first.id, same.id);
    assert.equal(calls, 1);
    assert.equal(first.status, 'failed');
    assert.match(first.error, /HTTP 429/);
    assert.equal(first.readReceiptId, null);
    assert.equal(Date.parse(scout.status().nextDue), 1_000_000 + 60 * 60 * 1000);
});

test('a README and manifest alone do not count as an implementation lead', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repository-scout-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const scout = await new RepositoryScout({ stateFile: path.join(dir, 'ledger.json'),
        fetchImpl: async () => new Response(JSON.stringify({ items: [
            { full_name: 'example/metadata', html_url: 'https://github.com/example/metadata' },
        ] })),
        reader: async () => ({ receipt: { receiptId: 'repo-read-metadata', commitSha: 'a'.repeat(40),
            readme: { read: true }, files: [{ path: 'package.json' }] }, evidencePath: 'fixture' })
    }).initialize({ schedule: false });
    const run = await scout.run();
    assert.equal(run.status, 'failed');
    assert.equal(run.finding, null);
    assert.match(run.error, /implementation source/);
});

test('chat answers about autonomous scouting come from the live scheduler state', () => {
    assert.equal(isRepositoryScoutQuestion('Have you been looking for repos on your own?'), true);
    assert.equal(isRepositoryScoutQuestion('Read https://github.com/example/tool'), false);
    const answer = repositoryScoutAnswer({ repositoryScout: { status: () => ({ active: true,
        nextDue: '2026-10-16T04:00:00.000Z', lastRun: { id: 'run-1', status: 'failed', error: 'GitHub search HTTP 403' } }) } });
    assert.match(answer, /run-1/);
    assert.match(answer, /HTTP 403/);
    assert.doesNotMatch(answer, /read .*saved source receipt/);
});

test('GitHub rate-limit reset controls the next unattended retry', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-repository-scout-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const scout = await new RepositoryScout({ stateFile: path.join(dir, 'ledger.json'), now: () => 1_000_000,
        fetchImpl: async () => new Response('', { status: 403, headers: {
            'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000' } }) }).initialize({ schedule: false });
    const run = await scout.run();
    assert.equal(run.status, 'failed');
    assert.equal(run.retryAt, new Date(2_000_000).toISOString());
    assert.equal(scout.status().nextDue, run.retryAt);
});
