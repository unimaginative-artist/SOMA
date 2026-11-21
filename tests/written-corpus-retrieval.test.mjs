import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findWrittenCorpus, isWrittenCorpusQuestion } from '../server/context/WrittenCorpusRetrieval.js';
import { buildSomaContext, isSomaSelfQuery } from '../server/context/SomaContextKernel.js';
import { createDiscordConversationAdapter } from '../server/discord/DiscordConversationAdapter.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-written-corpus-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    async function put(relative, content) {
        const file = path.join(root, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
    }
    await put('data/vault/archive/general/Adventures of Andrew.md', '---\nsource: upload\n---\n## Extracted Text\n# Adventures of Andrew\nAndrew follows a blue flame through a marshmallow world. Vanta is the darkness.');
    await put('data/vault/theses/SignalAndNoiseMasterManuscript.md', '# Signal / Noise\nAndrew is a skeptical protagonist navigating telemetry.');
    await put('data/vault/reflections/quiet-discovery.md', '# Quiet discovery\nThe glass orchard changed color at midnight.');
    return root;
}

test('natural character questions retrieve source text from distinct works', async t => {
    const root = await fixture(t);
    assert.equal(isWrittenCorpusQuestion('Hey, tell me about Andrew'), true);
    assert.equal(isSomaSelfQuery('Hey, tell me about Andrew'), true);
    const hits = await findWrittenCorpus('Hey, tell me about Andrew', { root });
    assert.equal(hits.length, 2);
    assert.ok(hits.some(hit => hit.path.includes('Adventures of Andrew') && hit.excerpt.includes('blue flame')));
    assert.ok(hits.some(hit => hit.path.includes('SignalAndNoise') && hit.excerpt.includes('telemetry')));
    assert.ok(hits.some(hit => hit.sourceType === 'archived source or upload'));
});

test('content search finds a reflection when the subject is absent from its filename', async t => {
    const root = await fixture(t);
    const hits = await findWrittenCorpus('What did you write about the glass orchard?', { root });
    assert.equal(hits.length, 1);
    assert.match(hits[0].excerpt, /glass orchard changed color/);
    assert.equal(hits[0].path, 'data/vault/reflections/quiet-discovery.md');
});

test('named entity search uses whole terms instead of fragments inside unrelated words', async t => {
    const root = await fixture(t);
    const noise = path.join(root, 'data/vault/reflections/market-note.md');
    await fs.writeFile(noise, 'The advantage of patience was obvious.');
    const hits = await findWrittenCorpus('What do you remember about Vanta?', { root });
    assert.equal(hits.length, 1);
    assert.match(hits[0].excerpt, /Vanta is the darkness/);
    assert.doesNotMatch(hits[0].path, /market-note/);
});

test('private chat context includes excerpts; public context keeps private writing out', async t => {
    const root = await fixture(t);
    const privateContext = await buildSomaContext('Tell me about Andrew', {
        writtenCorpusRoot: root, includeUser: false, mnemonic: null
    });
    assert.match(privateContext, /WRITTEN CORPUS SOURCE EXCERPTS/);
    assert.match(privateContext, /blue flame/);
    assert.match(privateContext, /telemetry/);
    assert.match(privateContext, /archived upload does not prove SOMA wrote it/i);
    const publicContext = await buildSomaContext('Tell me about Andrew', {
        writtenCorpusRoot: root, publicOnly: true, includeUser: false, mnemonic: null
    });
    assert.doesNotMatch(publicContext, /blue flame|WRITTEN CORPUS SOURCE EXCERPTS/);
});

test('unrelated chat does not trigger written corpus retrieval', async () => {
    assert.equal(isWrittenCorpusQuestion('Hey, how are you?'), false);
    assert.deepEqual(await findWrittenCorpus('Hey, how are you?', { root: 'missing' }), []);
});

test('Discord owner DM receives story excerpts while a guild turn does not', async t => {
    const root = await fixture(t);
    const prompts = [];
    const adapter = createDiscordConversationAdapter({
        system: {},
        brain: { async reason(_prompt, options) {
            prompts.push(options.systemPrompt);
            return { text: 'There are two different Andrew stories in the sources.' };
        } },
        buildSomaSelfContext: (query, options) => buildSomaContext(query, {
            ...options, writtenCorpusRoot: root, includeUser: false
        })
    });
    await adapter.processQuery('Tell me about Andrew', {
        rawMessage: 'Tell me about Andrew', isAdmin: true, guildId: 'DM'
    });
    assert.match(prompts[0], /Adventures of Andrew/);
    assert.match(prompts[0], /SignalAndNoiseMasterManuscript/);
    await adapter.processQuery('Tell me about Andrew', {
        rawMessage: 'Tell me about Andrew', isAdmin: true, guildId: 'public-guild'
    });
    assert.doesNotMatch(prompts[1], /blue flame|SignalAndNoiseMasterManuscript/);
});
