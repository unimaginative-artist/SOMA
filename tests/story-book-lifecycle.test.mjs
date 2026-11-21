import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { StoryEditorialRestoration } from '../server/social/StoryEditorialRestoration.js';
import { digest, editorialDir, contextDigest, publicationVerdict, nextPublishableChapter, bookLibrary,
    bookLibraryFile, readEditorialJson as read, writeEditorialJson as write } from '../server/social/StoryEditorialPolicy.js';
import { endingPassed, bookLifecycleStatus, createNextBook, validateBookPlan } from '../server/social/StoryBookLifecycle.js';

const texts = [
    'Fixture alpha: The ledger records an unanswered request. Mara chooses a named destination. The request is accepted and a route is reserved.',
    'Fixture beta: A locked gate prevents the journey. Ivo gives the keeper his token. The gate unlocks, and he loses the right to travel back.',
    'Fixture gamma: The tide arrives at dawn. Ada returns the missing chart to its owner. The contract ends; the crew takes wages and goes home.',
];
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-book-lifecycle-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(root).startsWith('soma-book-lifecycle-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const dir = editorialDir(root), pipeline = new StoryEditorialRestoration(root, 'signal-noise');
    write(path.join(root, 'SOMA/aurora-story.json'), { title: 'Preserved fixture serial', chapters: [] });
    write(path.join(root, 'SOMA/social-queue.json'), []);
    write(path.join(dir, 'control.json'), { phase: 'restoration', publicPostingPaused: true });
    write(path.join(dir, 'canonical/manifest.json'), { chapters: [], edition: 'test-fixture' });
    write(path.join(dir, 'outline.json'), { targetFinalChapter: 3, maxChapters: 3, midpoint: 2, climax: 2, resolution: 3,
        chapters: [1, 2, 3].map(n => ({ n, title: `Fixture ${n}`, requiredStateChange: 'An observable fixture consequence.', thread: 'Fixture contract', retainSources: [] })) });
    const bible = { coverage: { allEntriesRead: true }, endingRequirements: ['Resolve the fixture contract.'], promisesToReader: ['Show a concrete outcome.'],
        centralMystery: 'Who owns the missing chart?', cast: [{ name: 'Ada' }], worldRules: ['The fixture gate requires a token.'],
        targetAudienceRules: { audience: '16+' }, toneAndStyleRules: ['Concrete scenes.'] };
    write(path.join(dir, 'continuity-bible.json'), bible);
    return { root, dir, pipeline, bible };
}
async function approveChapter(f, n, validEnding = true) {
    const text = texts[n - 1], c = { n, title: `Fixture ${n}`, text, contentHash: digest(text), contextHash: contextDigest(f.root, n, 'signal-noise') };
    write(path.join(f.dir, `canonical/drafts/${n}/${c.contentHash}.json`), c);
    const brain = { callBrain: async (_lane, prompt) => {
        const role = prompt.match(/^Role: (\w+)\./)[1];
        return { text: JSON.stringify({ role, passed: true, findings: [], evidence: [{ quote: text.slice(0, 45), reason: 'Fixture evidence.' }],
            changedState: { before: `Fixture state before decision ${n}.`, after: `Fixture state after consequence ${n}.`, quote: text.slice(-65), verified: true },
            craft: Object.fromEntries(['concreteScene', 'interaction', 'want', 'obstacle', 'choiceOrConsequence', 'threadMovement', 'propulsion', 'noGenericPhilosophy'].map(k => [k, true])),
            ending: { centralConflictResolved: validEnding, characterArcsResolved: true, resolutionShown: true, unresolvedMajorThreads: [],
                resolutions: [...f.bible.endingRequirements, ...f.bible.promisesToReader].map(requirement => ({ requirement, quote: text.slice(-65) })) },
        }) };
    } };
    const review = await f.pipeline.reviewChapter(brain, c);
    const args = { chapter: n, contentHash: c.contentHash, reviewId: review.id, operator: 'test-operator', reason: 'Fixture editorial review approved.' };
    if (!validEnding) return { c, review, args };
    assert.equal(review.passed, true, JSON.stringify(review.checks));
    return { c, review, result: f.pipeline.approve(args) };
}
async function completed(t) {
    const f = fixture(t);
    for (const n of [1, 2, 3]) await approveChapter(f, n);
    return f;
}
function newPlan() {
    return { title: 'The Wind Observatory', genre: 'mystery', premise: 'A meteorologist must prove why a remote mountain observatory predicts storms that never arrive.',
        lengthPlan: { form: 'short_story', targetWords: 3600, targetChapterWords: 1200, pacing: 'brisk', rationale: 'A compact fixture arc with three focused scene changes.' },
        targetAudienceRules: { audience: 'General fiction readers 16+', rules: ['Moderate intensity.'] },
        centralConflict: 'Rin must expose falsified forecasts before the valley evacuates.', cast: [{ name: 'Rin', goal: 'Expose the false forecasts', fear: 'Being dismissed' }],
        locations: ['Mountain observatory'], worldRules: ['Forecast instruments are physical and fallible.'],
        promisesToReader: ['Explain the false forecasts.'], endingRequirements: ['Resolve the evacuation decision.'],
        targetFinalChapter: 3, midpoint: 2, climax: 2, resolution: 3,
        chapters: [1, 2, 3].map(n => ({ n, title: `Plan fixture ${n}`, act: n < 2 ? 'I' : 'III', thread: 'False forecasts',
            requiredStateChange: `Fixture forecast evidence changes at step ${n}.`, introducesMajorMystery: n === 1 })) };
}
const novelty = { passed: true, distinctPremise: true, distinctCentralConflict: true, distinctCast: true, distinctWorld: true, findings: [] };

test('a chapter cap blocks continuation and premature new-book planning', async t => {
    const f = fixture(t); let calls = 0;
    await assert.rejects(() => f.pipeline.rewriteChapter({ callBrain() { calls++; } }, { chapter: 4 }), /finite/);
    await assert.rejects(() => f.pipeline.planNextBook({ callBrain() { calls++; } }), /ending/);
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(bookLibraryFile(f.root)), false);
});
test('a registered maximum cannot be bypassed by expanding the outline', t => {
    const f = fixture(t), outline = read(path.join(f.dir, 'outline.json'));
    write(bookLibraryFile(f.root), { activeBookId: 'signal-noise', books: [{ id: 'signal-noise', title: 'Fixture book', maxChapters: 3 }] });
    outline.targetFinalChapter = 4;
    outline.chapters.push({ n: 4, title: 'Forbidden continuation', retainSources: [] });
    write(path.join(f.dir, 'outline.json'), outline);
    assert.throws(() => f.pipeline.context(4), /maximum chapter count/);
});
test('a corrupt library fails closed rather than publishing under another book', t => {
    const f = fixture(t);
    fs.writeFileSync(bookLibraryFile(f.root), '{invalid');
    assert.equal(publicationVerdict({ editorial: { bookId: 'signal-noise', chapter: 1, contentHash: 'unknown' } }, f.root).ok, false);
    assert.throws(() => nextPublishableChapter(f.root), /library is invalid/);
});
test('hitting the planned final chapter without closure does not complete a book', async t => {
    const f = fixture(t); await approveChapter(f, 1); await approveChapter(f, 2);
    const bad = await approveChapter(f, 3, false);
    assert.equal(bad.review.checks.ending, false);
    assert.throws(() => f.pipeline.approve(bad.args), /five current|final chapter/);
    assert.equal(bookLifecycleStatus(f.root, 'signal-noise').complete, false);
    assert.equal(fs.existsSync(path.join(f.dir, 'next-book-request.json')), false);
});
test('closure audit requires exact evidence for every promise and ending requirement', () => {
    const bible = { endingRequirements: ['A'], promisesToReader: ['B'] }, text = 'An exact fixture consequence is shown.';
    const report = { ending: { centralConflictResolved: true, characterArcsResolved: true, resolutionShown: true, unresolvedMajorThreads: [], resolutions: [{ requirement: 'A', quote: text }] } };
    assert.equal(endingPassed(report, bible, text), false);
    report.ending.resolutions.push({ requirement: 'B', quote: text });
    assert.equal(endingPassed(report, bible, text), true);
    report.ending.unresolvedMajorThreads.push('An unresolved central mystery');
    assert.equal(endingPassed(report, bible, text), false);
});
test('final approval marks the book complete and queues a distinct successor plan', async t => {
    const f = await completed(t), state = f.pipeline.status().lifecycle;
    assert.equal(state.complete, true);
    assert.equal(state.canWriteNextChapter, false);
    assert.equal(state.nextBookRequest.status, 'awaiting_architect_plan');
    await assert.rejects(() => f.pipeline.rewriteChapter({}, { chapter: 3 }), /complete/);
});
test('next book has a separate bible, fresh cast, chapter one, finite cap and paused publication', async t => {
    const f = await completed(t), oldManifest = fs.readFileSync(path.join(f.dir, 'canonical/manifest.json'));
    const serial = fs.readFileSync(path.join(f.root, 'SOMA/aurora-story.json'));
    const editorialInference = { transport: 'ollama-editorial', model: 'gemma4:31b-cloud' };
    const controlFile = path.join(f.dir, 'control.json');
    write(controlFile, { ...read(controlFile), editorialInference });
    const next = createNextBook(f.root, 'signal-noise', newPlan(), novelty, 3), dir = editorialDir(f.root, next.bookId);
    assert.equal(bookLibrary(f.root).activeBookId, next.bookId);
    assert.equal(read(path.join(dir, 'outline.json')).chapters[0].n, 1);
    assert.equal(read(path.join(dir, 'outline.json')).maxChapters, 3);
    assert.deepEqual(read(path.join(dir, 'canonical/manifest.json')).chapters, []);
    assert.equal(read(path.join(dir, 'continuity-bible.json')).cast[0].name, 'Rin');
    assert.equal(read(path.join(dir, 'control.json')).publicPostingPaused, true);
    assert.equal(read(path.join(dir, 'control.json')).automaticGenerationPaused, true);
    assert.deepEqual(read(path.join(dir, 'control.json')).editorialInference, editorialInference);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, 'canonical/manifest.json')), oldManifest);
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'SOMA/aurora-story.json')), serial);
    assert.equal(new StoryEditorialRestoration(f.root).status().bookTitle, newPlan().title);
    assert.throws(() => new StoryEditorialRestoration(f.root).analyze(), /cannot replace/);
    const repeat = createNextBook(f.root, 'signal-noise', newPlan(), novelty, 3);
    assert.equal(repeat.bookId, next.bookId);
    assert.equal(bookLibrary(f.root).books.length, 2);
});
test('new story planning rejects a recycled story and an unbounded outline', async t => {
    const f = await completed(t);
    assert.throws(() => createNextBook(f.root, 'signal-noise', newPlan(), { ...novelty, distinctCast: false }, 3), /distinct story/);
    assert.throws(() => validateBookPlan({ ...newPlan(), targetFinalChapter: 999 }, 3), /complete premise/);
    assert.throws(() => validateBookPlan(newPlan(), 1000), /finite/);
    const late = newPlan(); late.chapters[2].introducesMajorMystery = true;
    assert.throws(() => validateBookPlan(late, 3), /late mysteries/);
});
test('planner failure preserves the completed book and leaves a retryable request', async t => {
    const f = await completed(t);
    await assert.rejects(() => f.pipeline.planNextBook({ callBrain: async () => ({ text: 'invalid JSON' }) }, { maxChapters: 3 }), /JSON/);
    assert.equal(bookLibrary(f.root).activeBookId, 'signal-noise');
    assert.equal(f.pipeline.status().lifecycle.complete, true);
    assert.equal(read(path.join(f.dir, 'next-book-request.json')).status, 'awaiting_architect_plan');
});
test('architect and Logos plan the successor without any prose generation', async t => {
    const f = await completed(t), calls = [];
    const next = await f.pipeline.planNextBook({ callBrain: async (lane, prompt) => {
        calls.push({ lane, prompt }); return { text: JSON.stringify(lane === 'PROMETHEUS' ? newPlan() : novelty) };
    } }, { maxChapters: 3 });
    assert.deepEqual(calls.map(c => c.lane), ['PROMETHEUS', 'LOGOS']);
    assert.ok(calls[0].prompt.includes('No chapter prose'));
    assert.equal(read(path.join(editorialDir(f.root, next.bookId), 'manuscript.json')).chapters.length, 0);
});
test('earlier book releases and receipts remain scoped correctly after rollover', async t => {
    const f = await completed(t);
    f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Release approved fixture book.' });
    const next = createNextBook(f.root, 'signal-noise', newPlan(), novelty, 3);
    const selected = nextPublishableChapter(f.root);
    assert.equal(selected.editorial.bookId, 'signal-noise');
    assert.equal(publicationVerdict({ editorial: { ...selected.editorial, bookId: next.bookId } }, f.root).ok, false);
    const queueUrl = new URL('../server/social/SocialQueue.js', import.meta.url).href;
    const script = `import assert from 'node:assert/strict';import queue from ${JSON.stringify(queueUrl)};
        queue.push({platform:'bluesky',type:'aurora_story',text:'The woman answers at the door, and SOMA must choose whether to let her in. This fiction chapter turns their encounter into a concrete test of trust and consent. #SOMASaga',metadata:{editorial:${JSON.stringify(selected.editorial)}}});
        const item=queue.getReady()[0];assert.ok(item);queue.markPosted(item.id,{uri:'fixture-only'});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: f.root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(read(path.join(f.dir, 'teasers.json'))[0].bookId, 'signal-noise');
    assert.equal(fs.existsSync(path.join(editorialDir(f.root, next.bookId), 'teasers.json')), false);
});
test('modified completed canon invalidates completion and blocks rollover', async t => {
    const f = await completed(t), file = path.join(f.dir, 'canonical/chapters/003.json'), chapter = read(file);
    write(file, { ...chapter, text: 'Altered fixture finale.' });
    assert.equal(f.pipeline.status().lifecycle.complete, false);
    assert.throws(() => createNextBook(f.root, 'signal-noise', newPlan(), novelty, 3), /completed active book/);
});
