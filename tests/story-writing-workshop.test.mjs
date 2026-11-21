import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWritingExercise } from '../server/social/StoryWritingEvaluation.js';
import { validateScenePlan } from '../server/social/StoryWritingWorkshop.js';
import { chapterWritingContract, writingPromptContext, candidateEvidenceParagraphs, resolveEditorialEvidence } from '../server/social/StoryEditorialRestoration.js';
import { readEditorialJson as read, writeEditorialJson as write, publicationVerdict, digest } from '../server/social/StoryEditorialPolicy.js';
import { captureWritingExamples, exportWritingDataset, labelWritingExample, excludeWritingCandidate, writingLabDir, storySplit } from '../server/social/StoryWritingDataset.js';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-writing-workshop-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
        assert.ok(path.basename(root).startsWith('soma-writing-workshop-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { root, pipeline: createWritingExercise(root) };
}
const scene = n => ({ n, title: `Scene contract ${n}`, location: 'Canal lock workshop', characters: ['Mara', 'Ivo'],
    want: 'Keep the crossing open', obstacle: 'The lifting pin is cracked', interaction: 'Mara negotiates a repair with Ivo',
    choice: 'Declare the fault and close the lock', consequence: `Consequence for scene ${n}`,
    stateBefore: `Starting condition ${n}`, stateAfter: `Changed condition ${n}`, threadMovement: 'Move the repair forward',
    ending: 'The winch takes the strain', introducesMajorMystery: false });
function fakeBrain({ failFirst = false, alwaysFail = false, failConstraint = false, onCall = () => {} } = {}) {
    let chapterAudits = 0;
    return { callBrain: async (lane, prompt, options) => {
        onCall({ lane, prompt, options });
        let response;
        if (options.editorialTask === 'scene-plan') response = { role: 'Prometheus', scenes: [scene(1), scene(2)] };
        else if (options.editorialTask?.endsWith('scene')) {
            const contract = JSON.parse(prompt.split('CONTROLLING SCENE CONTRACT:\n')[1].split('\nMANDATORY KNOWLEDGE')[0]);
            const text = Array.from({ length: 450 }, (_, i) => `word${contract.n}item${i}`).join(' ');
            response = { text, summary: `Fixture scene ${contract.n} changed the repair state.` };
        } else if (prompt.includes('Audit this scene plan')) response = { role: 'Logos', passed: true,
            preservesFacts: true, chapterProgression: true, causalSequence: true, noLateMystery: true, findings: [],
            ruleAudits: [{ id: 'concrete-progression', passed: true, quote: 'Declare the fault and close the lock', reason: 'The scene plan specifies an action and practical cost.' }],
            evidence: [{ scene: 1, reason: 'The fixture scene shows the specified consequential choice.' }] };
        else {
            if (options.editorialRole === 'Aurora') chapterAudits++;
            const candidate = JSON.parse(prompt.split('CANDIDATE TO AUDIT (the sole source of quotations):\n')[1].split('\nVALIDATION FEEDBACK:')[0]);
            const quote = candidate.text.slice(0, 90);
            const failed = options.editorialRole === 'Muse' && (alwaysFail || (failFirst && chapterAudits === 1));
            response = { role: options.editorialRole, passed: !failed, findings: failed ? ['Fixture: make the consequential choice clearer.'] : [],
                ruleAudits: (candidate.requiredRuleAudits || []).filter(r => r.role === options.editorialRole).map(r => ({ id: r.id, passed: !failConstraint, quote, reason: 'Literal fixture checks the required rule.' })),
                evidence: [{ quote, reason: 'Literal fixture evidence.' }],
                changedState: { before: 'The fictional repair was not agreed.', after: 'The fictional repair is now agreed.', quote, verified: true },
                craft: Object.fromEntries(['concreteScene', 'interaction', 'want', 'obstacle', 'choiceOrConsequence', 'threadMovement', 'propulsion', 'noGenericPhilosophy'].map(k => [k, true])) };
        }
        return { text: JSON.stringify(response), model: 'unit-test-model', provider: 'unit-test' };
    } };
}

test('scene planner rejects missing consequences, repeated states and late unrelated mysteries', () => {
    const plan = { role: 'Prometheus', scenes: [scene(1), scene(2)] };
    assert.equal(validateScenePlan(plan, { count: 2, chapter: 1, midpoint: 2 }), plan);
    assert.throws(() => validateScenePlan({ ...plan, scenes: [{ ...scene(1), consequence: '' }, scene(2)] }, { count: 2, chapter: 1, midpoint: 2 }), /Invalid scene/);
    assert.throws(() => validateScenePlan({ ...plan, scenes: [{ ...scene(1), introducesMajorMystery: true }, scene(2)] }, { count: 2, chapter: 3, midpoint: 2 }), /after midpoint/);
});
test('later chapters cannot inherit chapter one’s contract', () => {
    const c = { slot: { n: 2, title: 'Second chapter' }, bible: { editorialDecisions: { chapterOneContract: { title: 'Wrong contract' } } } };
    assert.equal(chapterWritingContract(c), c.slot);
    c.bible.editorialDecisions.chapterContracts = { 2: { title: 'Explicit second contract' } };
    assert.equal(chapterWritingContract(c).title, 'Explicit second contract');
});
test('writing context retains complete ledgers while explicitly separating raw legacy prose', t => {
    const f = fixture(t), context = f.pipeline.context(1);
    context.source = [{ n: 1, text: 'Discarded source prose should not become a style example.' }];
    context.bible.chapterByChapterChangedState = Array.from({ length: 132 }, (_, i) => ({ chapter: i + 1, summary: `Chapter ${i + 1} evidence.` }));
    const projected = writingPromptContext(context);
    assert.equal(projected.bible.chapterByChapterChangedState.length, 132);
    assert.equal(projected.source[0].text, undefined);
    assert.match(projected.sourcePolicy, /deliberately not supplied/);
});
test('evidence references copy the selected literal paragraph without inventing or repairing a quote', () => {
    const text = '**Answer withdrawn.**\n\nThe archive still recorded the exchange.';
    const paragraphs = candidateEvidenceParagraphs(text);
    const r = resolveEditorialEvidence({ evidence: [{ paragraphId: paragraphs[0].id, reason: 'Literal withdrawal marker.' }] }, text);
    assert.equal(r.evidence[0].quote, '**Answer withdrawn.**');
    const wrong = resolveEditorialEvidence({ evidence: [{ paragraphId: paragraphs[0].id, quote: 'Not the original words.' }] }, text);
    assert.equal(wrong.evidence[0].quote, null);
    const unknown = resolveEditorialEvidence({ evidence: [{ paragraphId: 'P9999' }] }, text);
    assert.equal(unknown.evidence[0].quote, null);
});
test('failed chapter critique reaches Aurora and stops after the bounded revision', async t => {
    const f = fixture(t), calls = [];
    const result = await f.pipeline.writeGuidedChapter(fakeBrain({ failFirst: true, onCall: c => calls.push(c) }), { chapter: 1, maxRevisions: 1, sceneCount: 2 });
    assert.equal(result.rounds.length, 2);
    assert.equal(result.rounds[0].passed, false);
    assert.equal(result.rounds[1].passed, true);
    assert.ok(calls.filter(c => c.options.editorialTask === 'revise-scene').every(c => c.prompt.includes('make the consequential choice clearer')));
    assert.equal(result.candidate.authoringProvenance.source.includes('not replacement prose'), true);
    assert.equal(read(path.join(f.pipeline.dir, 'control.json')).publicPostingPaused, true);
    assert.equal(read(path.join(f.pipeline.dir, 'canonical/manifest.json')).chapters.length, 0);
    assert.equal(publicationVerdict({ editorial: { bookId: f.pipeline.bookId, chapter: 1, contentHash: result.candidate.contentHash } }, f.root).ok, false);
    assert.equal(result.distinctModelReview, false);
    assert.equal(fs.existsSync(path.join(f.pipeline.dir, 'workshop-1.lock')), false);
});
test('exhausted critiques preserve failed drafts instead of approving or continuing indefinitely', async t => {
    const f = fixture(t);
    const result = await f.pipeline.writeGuidedChapter(fakeBrain({ alwaysFail: true }), { chapter: 1, maxRevisions: 1, sceneCount: 2 });
    assert.equal(result.status, 'revision_limit_reached');
    assert.equal(result.rounds.length, 2);
    assert.equal(result.review.passed, false);
    await assert.rejects(f.pipeline.writeGuidedChapter(fakeBrain(), { chapter: 1, maxRevisions: 99 }), /zero to three/);
});
test('a persona pass cannot override a failed explicit story constraint', async t => {
    const f = fixture(t);
    const result = await f.pipeline.writeGuidedChapter(fakeBrain({ failConstraint: true }), { chapter: 1, maxRevisions: 0, sceneCount: 2 });
    assert.ok(Object.values(result.review.reports).every(r => r.passed));
    assert.equal(result.review.checks.constraintCompliance, false);
    assert.equal(result.review.passed, false);
});
test('editorial rejection blocks approval and subsequent publishing despite model passes', async t => {
    const f = fixture(t), result = await f.pipeline.writeGuidedChapter(fakeBrain(), { chapter: 1, maxRevisions: 0, sceneCount: 2 });
    const args = { chapter: 1, contentHash: result.candidate.contentHash, reviewId: result.review.id,
        operator: 'test-human', reason: 'Explicit fixture review for rejection test.' };
    const file = path.join(f.pipeline.dir, 'rejections', `${result.candidate.contentHash}.json`);
    write(file, { reason: 'Known unsupported knowledge in fixture.' });
    assert.throws(() => f.pipeline.approve(args), /editorial rejection/);
    fs.unlinkSync(file);
    f.pipeline.approve(args);
    f.pipeline.setPublishing({ paused: false, operator: 'test-human', reason: 'Explicit fixture release before exclusion.' });
    const ref = { editorial: { bookId: f.pipeline.bookId, chapter: 1, contentHash: result.candidate.contentHash } };
    assert.equal(publicationVerdict(ref, f.root).ok, true);
    write(file, { reason: 'Subsequent fixture editorial discovery.' });
    assert.equal(publicationVerdict(ref, f.root).ok, false);
});
test('failed scene planning never calls the author and releases the job lock', async t => {
    const f = fixture(t); let calls = 0;
    await assert.rejects(f.pipeline.writeGuidedChapter({ callBrain: async () => { calls++; return { text: '{"role":"Prometheus","scenes":[]}' }; } }, { chapter: 1, sceneCount: 2 }), /finite scene plan/);
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(path.join(f.pipeline.dir, 'workshop-1.lock')), false);
});
test('an explicit operator training pause blocks writing before inference', async t => {
    const f = fixture(t); let calls = 0;
    const file = path.join(f.pipeline.dir, 'control.json');
    write(file, { ...read(file), editorialWorkPaused: true });
    const brain = { callBrain: async () => { calls++; throw new Error('Must not run'); } };
    await assert.rejects(f.pipeline.writeGuidedChapter(brain, { chapter: 1 }), /paused by the operator/);
    await assert.rejects(f.pipeline.rewriteChapter(brain, { chapter: 1 }), /paused by the operator/);
    assert.throws(() => f.pipeline.setPublishing({ paused: false, operator: 'test', reason: 'Must not resume during training.' }), /Resume editorial work/);
    assert.equal(calls, 0);
});
test('private Reflections draft export cannot approve or resume saga publication', async t => {
    const f = fixture(t), result = await f.pipeline.writeGuidedChapter(fakeBrain(), { chapter: 1, maxRevisions: 0, sceneCount: 2 });
    const exported = f.pipeline.exportReviewDraft({ chapter: 1, contentHash: result.candidate.contentHash, reviewId: result.review.id });
    assert.match(fs.readFileSync(exported.file, 'utf8'), /status: review/);
    assert.match(fs.readFileSync(exported.file, 'utf8'), /awaiting human approval/);
    assert.equal(read(path.join(f.pipeline.dir, 'control.json')).publicPostingPaused, true);
    assert.deepEqual(read(path.join(f.pipeline.dir, 'canonical/manifest.json')).chapters, []);
});
test('unlabelled and held-out outputs cannot enter training exports', t => {
    const f = fixture(t), text = 'Fixture prose improved after explicit review.';
    const round = { round: 0, scenes: [{ n: 1, prompt: 'Fixture scene assignment', text, summary: 'Fixture', lengthPassed: true }],
        candidate: { contentHash: digest(text), text }, review: { passed: true } };
    const group = Array.from({ length: 20 }, (_, i) => `training-story-${i}`).find(g => storySplit(g) === 'train');
    const ids = captureWritingExamples(f.root, { storyGroup: group, assignment: 'Fixture assignment', plan: {}, rounds: [round], runId: 'fixture' });
    assert.equal(exportWritingDataset(f.root, { baseModel: 'test/open-base' }).sftExamples, 0);
    labelWritingExample(f.root, { id: ids[0], accepted: true, operator: 'test-human', reason: 'Explicit fixture acceptance after reading.' });
    assert.equal(exportWritingDataset(f.root, { baseModel: 'test/open-base' }).sftExamples, 1);
    const held = captureWritingExamples(f.root, { storyGroup: 'holdout:fixture', holdout: true, assignment: 'Fixture assignment', plan: {}, rounds: [round], runId: 'fixture' });
    labelWritingExample(f.root, { id: held[0], accepted: true, operator: 'test-human', reason: 'Explicit fixture held-out acceptance.' });
    assert.equal(exportWritingDataset(f.root, { baseModel: 'test/open-base' }).sftExamples, 1);
    assert.equal(exportWritingDataset(f.root, { split: 'holdout', baseModel: 'test/open-base' }).sftExamples, 1);
    assert.throws(() => captureWritingExamples(f.root, { storyGroup: 'holdout:fixture', holdout: false, assignment: '', plan: {}, rounds: [] }), /cannot cross/);
    assert.throws(() => exportWritingDataset(f.root, { baseModel: 'gemma4:31b-cloud' }), /not a trainable local/);
    assert.ok(fs.existsSync(path.join(writingLabDir(f.root), 'story-groups')));
});
test('preference exports require human choice, an identical assignment, and no positive exclusion', t => {
    const f = fixture(t), group = Array.from({ length: 20 }, (_, i) => `dpo-story-${i}`).find(g => storySplit(g) === 'train');
    const before = 'Fixture weak version with an unsupported claim.';
    const after = 'Fixture revised version with bounded knowledge and a concrete choice.';
    const rounds = [before, after].map((text, round) => ({ round, scenes: [], candidate: { text, contentHash: digest(text) }, review: { passed: round === 1 } }));
    const ids = captureWritingExamples(f.root, { storyGroup: group, assignment: 'One identical assignment for both outputs.', plan: {}, rounds, runId: 'fixture' });
    const e = ids.map(id => read(path.join(writingLabDir(f.root), 'examples', `${id}.json`))).find(e => e.type === 'dpo_preference');
    assert.equal(exportWritingDataset(f.root, { baseModel: 'test/base' }).preferencePairs, 0);
    assert.throws(() => labelWritingExample(f.root, { id: e.id, accepted: true, preferredHash: digest(before), operator: 'test-human', reason: 'Fixture must not accept failed response.' }), /passed its audits/);
    labelWritingExample(f.root, { id: e.id, accepted: true, preferredHash: digest(after), operator: 'test-human', reason: 'Fixture explicit preference after reading.' });
    const exported = exportWritingDataset(f.root, { baseModel: 'test/base' });
    assert.equal(exported.preferencePairs, 1);
    const row = JSON.parse(fs.readFileSync(path.join(exported.directory, 'dpo.jsonl'), 'utf8'));
    assert.equal(row.prompt, e.input);
    assert.equal(row.chosen, after);
    assert.equal(row.rejected, before);
    excludeWritingCandidate(f.root, { contentHash: digest(after), operator: 'test-editor', reason: 'Later fixture review discovered an important defect.' });
    assert.equal(exportWritingDataset(f.root, { baseModel: 'test/base' }).preferencePairs, 0);
});
