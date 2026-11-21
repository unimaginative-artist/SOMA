import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { StoryEditorialRestoration, EDITORIAL_ROLES } from '../server/social/StoryEditorialRestoration.js';
import { digest, editorialDir, editorialStatus, contextDigest, publicationVerdict, nextPublishableChapter, readEditorialJson as read, writeEditorialJson as write } from '../server/social/StoryEditorialPolicy.js';
import { repetitionAudit, manuscriptInventory } from '../server/social/StoryManuscriptAudit.js';
import { validatePublicPost } from '../server/social/SocialContentSafety.js';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-editorial-test-'));
    t.after(() => {
        const target = path.resolve(root), base = path.resolve(os.tmpdir()) + path.sep;
        assert.ok(target.startsWith(base) && path.basename(target).startsWith('soma-editorial-test-'));
        fs.rmSync(target, { recursive: true, force: true });
    });
    write(path.join(root, 'SOMA/aurora-story.json'), { title: 'Test fixture', chapters: [
        { n: 1, text: 'Fixture record: SOMA chose an answer. The door opened.' },
        { n: 2, text: 'Fixture record: the observer asked a question. The woman left.' },
    ] });
    fs.mkdirSync(path.join(root, 'SOMA/stories'), { recursive: true });
    fs.mkdirSync(path.join(root, 'data/vault/reflections'), { recursive: true });
    write(path.join(root, 'SOMA/social-queue.json'), [{ id: 'legacy-fixture', type: 'aurora_story', text: 'Fixture teaser', scheduledFor: 0, postedAt: null }, { id: 'unrelated', type: 'post', scheduledFor: 0 }]);
    const pipeline = new StoryEditorialRestoration(root);
    pipeline.analyze();
    // These fixtures exercise compatibility with existing editions that predate length budgets.
    // The dedicated book-budget suite tests deterministic length enforcement.
    const outlineFile = path.join(editorialDir(root), 'outline.json'), outline = read(outlineFile);
    delete outline.lengthPlan;
    write(outlineFile, outline);
    return { root, pipeline, dir: editorialDir(root) };
}
function candidate(f) {
    const text = 'Fixture audit record: before the test the door was closed. SOMA chose to answer the woman. After the answer the door was open and the observer received the permitted reply.';
    const c = { n: 1, title: 'Fixture only', text, contentHash: digest(text), contextHash: contextDigest(f.root, 1) };
    write(path.join(f.dir, `canonical/drafts/1/${c.contentHash}.json`), c);
    return c;
}
function brainFor(c, change = () => {}) {
    const calls = [];
    return { calls, callBrain: async (lane, prompt) => {
        const role = prompt.match(/^Role: (\w+)\./)?.[1];
        calls.push({ role, lane, prompt });
        const report = { role, passed: true, findings: [], evidence: [{ quote: c.text.slice(0, 60), reason: 'Test fixture evidence.' }],
            changedState: { before: 'The fixture door was closed.', after: 'The fixture door is open.', quote: 'After the answer the door was open', verified: true },
            craft: { concreteScene: true, interaction: true, want: true, obstacle: true, choiceOrConsequence: true, threadMovement: true, propulsion: true, noGenericPhilosophy: true } };
        change(report, role);
        return { text: JSON.stringify(report) };
    } };
}
async function approveFixture(f) {
    const c = candidate(f), brain = brainFor(c), review = await f.pipeline.reviewChapter(brain, c);
    f.pipeline.approve({ chapter: 1, contentHash: c.contentHash, reviewId: review.id, operator: 'test-operator', reason: 'Approve fixture for governance test.' });
    return { c, review, brain };
}
test('missing and corrupt policy fail closed', t => {
    const f = fixture(t);
    assert.equal(editorialStatus(f.root).paused, true);
    fs.writeFileSync(path.join(f.dir, 'control.json'), '{invalid');
    assert.equal(publicationVerdict({}, f.root).ok, false);
    assert.throws(() => nextPublishableChapter(f.root), /No approved/);
});
test('analysis archives exact source bytes, inventories all entries and creates no prose', t => {
    const f = fixture(t), before = fs.readFileSync(path.join(f.root, 'SOMA/aurora-story.json'));
    const status = f.pipeline.status(), versionDir = path.join(f.dir, 'versions', status.version);
    assert.equal(status.detectedChapterCount, 2);
    assert.equal(status.canonicalChapters, 0);
    assert.deepEqual(fs.readFileSync(path.join(versionDir, 'legacy/SOMA/aurora-story.json')), before);
    assert.equal(read(path.join(f.dir, 'continuity-bible.json')).chapterByChapterChangedState.length, 2);
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'SOMA/aurora-story.json')), before);
    assert.ok(Object.values(read(path.join(versionDir, 'persona-reports.json'))).every(r => r.passed === false));
});
test('queue hold preserves text and original schedule and leaves other types alone', t => {
    const f = fixture(t);
    assert.equal(f.pipeline.holdQueuedLegacyPosts(), 1);
    const q = read(path.join(f.root, 'SOMA/social-queue.json'));
    assert.equal(q[0].editorialHold.originalScheduledFor, 0);
    assert.equal(q[0].text, 'Fixture teaser');
    assert.ok(q[0].scheduledFor > Date.now());
    assert.equal(q[1].scheduledFor, 0);
});
test('finite arc has midpoint, climax, resolution and no late major mystery', async t => {
    const f = fixture(t), outline = f.pipeline.status().outline;
    assert.equal(outline.targetFinalChapter, 12);
    assert.equal(outline.midpoint, 6);
    assert.equal(outline.climax, 11);
    assert.equal(outline.resolution, 12);
    assert.ok(outline.chapters.every(c => c.requiredStateChange));
    assert.ok(outline.chapters.filter(c => c.n > 6).every(c => !c.introducesMajorMystery && c.requiredResolution));
    let called = false;
    await assert.rejects(() => f.pipeline.rewriteChapter({ callBrain() { called = true; } }, { chapter: 13 }), /finite/);
    assert.equal(called, false);
});
test('out-of-order rewriting is blocked before any brain call', async t => {
    const f = fixture(t);
    await assert.rejects(() => f.pipeline.rewriteChapter({}, { chapter: 2 }), /preceding/);
});
test('exact and within-chapter repetitions carry chapter evidence and scores', () => {
    const paragraph = 'A fixture paragraph contains enough words to verify the duplicate detector with exact normalized evidence.';
    const audit = repetitionAudit([{ n: 7, text: paragraph + '\n\n' + paragraph }, { n: 9, text: paragraph }]);
    const duplicate = audit.findings.find(f => f.type === 'duplicate_paragraph');
    assert.deepEqual(duplicate.chapters, [7, 9]);
    assert.equal(duplicate.similarity, 1);
    assert.equal(duplicate.occurrences.length, 3);
});
test('inventory distinguishes first clue introduction from recurring clue', () => {
    const story = { chapters: [{ n: 1, text: 'The coat lay by the door.' }, { n: 2, text: 'The coat stayed by the door.' }] };
    const inv = manuscriptInventory(story, repetitionAudit(story.chapters));
    assert.ok(inv[0].cluesIntroduced.length > 0);
    assert.equal(inv[1].cluesIntroduced.length, 0);
    assert.equal(inv[1].changedState.verified, false);
});
test('all editorial roles receive complete continuity, with Muse on creative lane', async t => {
    const f = fixture(t), c = candidate(f), brain = brainFor(c);
    const review = await f.pipeline.reviewChapter(brain, c);
    assert.equal(review.passed, true);
    assert.deepEqual(brain.calls.map(c => c.role), Object.keys(EDITORIAL_ROLES));
    assert.equal(brain.calls.find(c => c.role === 'Muse').lane, 'AURORA');
    assert.ok(brain.calls.every(c => c.prompt.includes('chapterByChapterChangedState')));
});
test('a single failed persona blocks approval', async t => {
    const f = fixture(t), c = candidate(f);
    const review = await f.pipeline.reviewChapter(brainFor(c, (r, role) => { if (role === 'Thalamus') { r.passed = false; r.findings = ['Fixture intensity failure.']; } }), c);
    assert.equal(review.passed, false);
    assert.throws(() => f.pipeline.approve({ chapter: 1, contentHash: c.contentHash, reviewId: review.id, operator: 'test', reason: 'Fixture must not be approved.' }), /five current/);
});
test('ungrounded evidence and malformed persona reports fail closed', async t => {
    const f = fixture(t), c = candidate(f);
    await assert.rejects(() => f.pipeline.reviewChapter(brainFor(c, r => { r.evidence[0].quote = 'This quote is not present in the fixture.'; }), c), /ungrounded/);
    await assert.rejects(() => f.pipeline.reviewChapter({ callBrain: async () => ({ text: 'not JSON' }) }, c), /JSON/);
});
test('intention without different before and after state cannot pass', async t => {
    const f = fixture(t), c = candidate(f);
    const review = await f.pipeline.reviewChapter(brainFor(c, r => { r.changedState.after = r.changedState.before; }), c);
    assert.equal(review.checks.plotMovement, false);
});
test('passing reviews alone never publish; operator approval and explicit resume required', async t => {
    const f = fixture(t), { c } = await approveFixture(f), ref = { editorial: { chapter: 1, contentHash: c.contentHash } };
    assert.equal(publicationVerdict(ref, f.root).ok, false);
    f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Resume approved fixture publishing.' });
    assert.equal(publicationVerdict(ref, f.root).ok, true);
    assert.equal(nextPublishableChapter(f.root).chapter.n, 1);
});
test('tampered prose, chapter title, bible and outline invalidate approval', async t => {
    const f = fixture(t), { c } = await approveFixture(f), ref = { editorial: { chapter: 1, contentHash: c.contentHash } };
    f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Resume approved fixture publishing.' });
    const file = path.join(f.dir, 'canonical/chapters/001.json'), original = read(file);
    for (const changed of [{ ...original, text: 'Tampered fixture.' }, { ...original, title: 'Tampered title' }]) {
        write(file, changed); assert.equal(publicationVerdict(ref, f.root).ok, false);
    }
    write(file, original);
    for (const name of ['continuity-bible.json', 'outline.json']) {
        const p = path.join(f.dir, name), raw = fs.readFileSync(p);
        write(p, { ...read(p), tampered: true }); assert.equal(publicationVerdict(ref, f.root).ok, false);
        fs.writeFileSync(p, raw);
    }
    assert.equal(publicationVerdict(ref, f.root).ok, true);
});
test('legacy and unknown editorial references cannot publish', async t => {
    const f = fixture(t); await approveFixture(f);
    f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Resume approved fixture publishing.' });
    assert.equal(publicationVerdict({ editorial: { chapter: 1, contentHash: 'legacy' } }, f.root).ok, false);
    assert.equal(publicationVerdict({}, f.root).ok, false);
});
test('no approved chapters means no resume or export', t => {
    const f = fixture(t);
    assert.throws(() => f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Attempt fixture resume without approval.' }), /No approved/);
    assert.throws(() => f.pipeline.exportApprovedEdition(), /No approved/);
});
test('saga tag and story intent cannot bypass safety by relabeling type', () => {
    for (const [text, meta] of [['A fixture post about a story. #SOMASaga', { type: 'post' }], ['A fixture post about a story.', { socialIntent: 'publish_story' }]]) {
        assert.equal(validatePublicPost(text, meta).ok, false);
    }
});
test('persisted legacy queue is blocked at dispatch while approved canonical metadata passes', async t => {
    const f = fixture(t), { c } = await approveFixture(f);
    f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Resume approved fixture publishing.' });
    const queueUrl = new URL('../server/social/SocialQueue.js', import.meta.url).href;
    const text = 'The woman answers at the door, and SOMA must choose whether to let her in. This fiction chapter turns their encounter into a concrete test of trust and consent. #SOMASaga';
    const script = `import assert from 'node:assert/strict'; import queue from ${JSON.stringify(queueUrl)};
        assert.equal(queue.getReady().some(q => q.id === 'legacy-fixture'), false);
        assert.equal(queue.push({platform:'bluesky',type:'aurora_story',text:${JSON.stringify(text)},metadata:{editorial:{chapter:1,contentHash:${JSON.stringify(c.contentHash)}}}}),true);
        const item=queue.getReady().find(q=>q.metadata?.editorial);assert.ok(item);
        queue.markPosted(item.id,{uri:'test-fixture-only'});assert.equal(queue.getReady().some(q=>q.id===item.id),false);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: f.root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.throws(() => nextPublishableChapter(f.root), /No approved/);
});
test('Bluesky transport refuses unapproved saga before session or network access', t => {
    const f = fixture(t), clientUrl = new URL('../server/social/BlueskeyClient.js', import.meta.url).href;
    const script = `import assert from 'node:assert/strict';import {BlueskeyClient} from ${JSON.stringify(clientUrl)};
        const client=new BlueskeyClient();let touched=false;client._ensureSession=async()=>{touched=true;throw Error('Network fixture must not run');};
        await assert.rejects(()=>client.post('The woman waits at the door. SOMA chooses to answer. #SOMASaga'), /paused|approved/);assert.equal(touched,false);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: f.root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
});
test('stored review tampering invalidates publication and resume', async t => {
    const f = fixture(t), { c, review } = await approveFixture(f);
    const p = path.join(f.dir, `reviews/${review.id}.json`);
    write(p, { ...review, reviewedAt: 'altered-fixture' });
    assert.throws(() => f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Attempt fixture resume after alteration.' }), /stale/);
    assert.equal(publicationVerdict({ editorial: { chapter: 1, contentHash: c.contentHash } }, f.root).ok, false);
});
