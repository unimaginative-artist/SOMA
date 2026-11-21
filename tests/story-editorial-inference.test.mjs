import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEditorialBrain, configuredEditorialBrain } from '../server/social/StoryEditorialInference.js';
import { editorialDir, writeEditorialJson } from '../server/social/StoryEditorialPolicy.js';

function stream(packets) {
    return new Response(packets.map(p => JSON.stringify(p)).join('\n') + '\n', { status: 200 });
}
test('cloud editorial jobs preserve complete context, role and actual model receipt', async t => {
    const prompt = 'FIRST: all legacy summaries.\n' + 'complete context '.repeat(6000) + '\nLAST: candidate chapter.';
    let requested;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        requested = JSON.parse(options.body);
        return stream([{ message: { content: '{"passed":' } }, { message: { content: 'true}' }, done: true,
            done_reason: 'stop', model: 'actual-cloud-model', prompt_eval_count: 27000, eval_count: 20 }]);
    });
    const receipts = [];
    const brain = createEditorialBrain({ model: 'gemma4:31b-cloud', onResult: r => receipts.push(r) });
    const result = await brain.callBrain('LOGOS', prompt, { source: 'story_editorial_logos', maxTokens: 2500 });
    assert.equal(requested.messages[1].content, prompt);
    assert.match(requested.messages[0].content, /LOGOS editorial role/);
    assert.equal(requested.options.num_ctx, undefined);
    assert.equal(result.text, '{"passed":true}');
    assert.equal(receipts[0].model, 'actual-cloud-model');
    assert.equal(result.provider, 'ollama-cloud-editorial');
});
test('incomplete and token-limited streams cannot become editorial passes', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async () => stream([{ message: { content: '{"passed":true}' } }]));
    const brain = createEditorialBrain({ model: 'gemma4:31b-cloud' });
    await assert.rejects(brain.callBrain('LOGOS', 'context'), /without a completion receipt/);
    mock.mock.mockImplementation(async () => stream([{ message: { content: '{"passed":true}' }, done: true, done_reason: 'length' }]));
    await assert.rejects(brain.callBrain('LOGOS', 'context'), /token limit/);
});
test('oversize context is rejected before inference instead of truncating', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not call inference'); });
    await assert.rejects(createEditorialBrain().callBrain('LOGOS', 'x'.repeat(120000)), /cannot fit intact/);
    assert.equal(mock.mock.callCount(), 0);
});
test('book profile routes independently scoped reviews and persists real inference receipts', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-editorial-inference-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
        assert.ok(path.basename(root).startsWith('soma-editorial-inference-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const fallback = {};
    assert.equal(configuredEditorialBrain(root, 'signal-noise', fallback), fallback);
    const dir = editorialDir(root, 'signal-noise');
    writeEditorialJson(path.join(dir, 'control.json'), { publicPostingPaused: true, editorialInference: { transport: 'ollama-editorial', model: 'gemma4:31b-cloud' } });
    t.mock.method(globalThis, 'fetch', async () => stream([{ message: { content: '{"role":"Muse","passed":false}' }, done: true, done_reason: 'stop', model: 'actual-model' }]));
    await configuredEditorialBrain(root, 'signal-noise', fallback).callBrain('AURORA', 'Role: Muse', { source: 'story_editorial_muse' });
    const files = fs.readdirSync(path.join(dir, 'inference-receipts'));
    assert.equal(files.length, 1);
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'inference-receipts', files[0])));
    assert.equal(record.source, 'story_editorial_muse');
    assert.equal(record.model, 'actual-model');
    assert.equal(JSON.parse(record.response).passed, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'control.json'))).publicPostingPaused, true);
});
test('Muse can use a different configured base model from Aurora despite sharing a lane', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-editorial-inference-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
        assert.ok(path.basename(root).startsWith('soma-editorial-inference-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const requested = [];
    writeEditorialJson(path.join(editorialDir(root, 'signal-noise'), 'control.json'), { editorialInference: {
        transport: 'ollama-editorial', model: 'gemma4:31b-cloud', roleModels: { Muse: 'different-reviewer:cloud' } } });
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const data = JSON.parse(options.body); requested.push(data.model);
        return stream([{ message: { content: '{}' }, done: true, done_reason: 'stop', model: data.model }]);
    });
    const brain = configuredEditorialBrain(root, 'signal-noise');
    await brain.callBrain('AURORA', 'Write scene', { editorialRole: 'Aurora', editorialTask: 'write-scene', source: 'story_editorial_aurora' });
    await brain.callBrain('AURORA', 'Audit scene', { editorialRole: 'Muse', source: 'story_editorial_muse' });
    assert.deepEqual(requested, ['gemma4:31b-cloud', 'different-reviewer:cloud']);
});
test('production editorial roles use the governed registry and preserve native audit contracts', async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'soma-editorial-inference-'));
    t.after(()=>{assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));assert.ok(path.basename(root).startsWith('soma-editorial-inference-'));fs.rmSync(root,{recursive:true,force:true});});
    fs.mkdirSync(path.join(root,'config'),{recursive:true});fs.copyFileSync('config/aurora-specialists.json',path.join(root,'config/aurora-specialists.json'));
    writeEditorialJson(path.join(editorialDir(root,'signal-noise'),'control.json'),{editorialInference:{transport:'ollama-editorial',model:'gemma4:31b-cloud'}});
    t.mock.method(globalThis,'fetch',async()=>stream([{message:{content:'{"role":"Aurora","passed":true}'},done:true,done_reason:'stop',model:'actual-model'}]));
    const brain=configuredEditorialBrain(root,'signal-noise');
    await brain.callBrain('AURORA','Private fixture prompt',{editorialRole:'Aurora',editorialTask:'write-scene',source:'story_editorial_aurora'});
    const raw=fs.readFileSync(path.join(root,'data/aurora-routing/editorial-routes.jsonl'),'utf8');
    const entry=JSON.parse(raw);assert.equal(entry.selectedSpecialist,'gemma4-editorial-writer');assert.equal(entry.validation,'existing_full_manuscript_editorial_audits');assert.doesNotMatch(raw,/Private fixture prompt/);
});
