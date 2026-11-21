import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveBookBudget, allocateChapterWords, chapterWordWindow, assessChapterWords } from '../server/social/StoryBookBudget.js';
import { validateBookPlan } from '../server/social/StoryBookLifecycle.js';
import { StoryEditorialRestoration, buildOutline } from '../server/social/StoryEditorialRestoration.js';
import { editorialDir, contextDigest, digest, writeEditorialJson as write } from '../server/social/StoryEditorialPolicy.js';

const slots = n => Array.from({ length: n }, (_, i) => ({ n: i + 1, title: `Fixture scene ${i + 1}`, act: 'Fixture act',
    thread: 'Fixture central conflict', requiredStateChange: 'An observable fixture consequence.', introducesMajorMystery: i === 0, retainSources: [] }));
function plan(count, targetWords, chapterWords = 3000) {
    return { title: 'Budget fixture', genre: 'speculative fiction', premise: 'A fixture premise long enough to satisfy the planning contract.', centralConflict: 'A finite fixture conflict.',
        targetAudienceRules: { audience: 'General fiction readers 16+', rules: ['Moderate intensity.'] },
        cast: [{ name: 'Fixture reader', goal: 'Resolve the fixture', fear: 'Failure' }], locations: ['Fixture room'], worldRules: ['Fixture constraints apply.'],
        promisesToReader: ['Resolve the fixture.'], endingRequirements: ['Show its consequence.'], targetFinalChapter: count,
        midpoint: Math.floor(count / 2), climax: count - 1, resolution: count, chapters: slots(count),
        lengthPlan: { form: targetWords < 40000 ? 'novella' : 'novel', targetWords, targetChapterWords: chapterWords,
            pacing: 'balanced', rationale: 'This fixture length supports one meaningful scene per chapter.' } };
}
test('the selected novella has a 36,000-word budget and twelve planned chapters', () => {
    const budget = deriveBookBudget({ form: 'novella', targetWords: 36000, targetChapterWords: 3000 });
    assert.equal(budget.targetChapterCount, 12);
    const outline = buildOutline([]);
    assert.equal(outline.lengthPlan.targetWords, 36000);
    assert.equal(outline.chapters.reduce((s, c) => s + c.targetWords, 0), 36000);
    assert.equal(outline.targetFinalChapter, 12);
});
test('a 75,000-word novel derives twenty-five chapters instead of a twelve-chapter default', () => {
    const budget = deriveBookBudget({ form: 'novel', targetWords: 75000, targetChapterWords: 3000 });
    assert.equal(budget.targetChapterCount, 25);
    assert.equal(allocateChapterWords(slots(25), budget).reduce((s, c) => s + c.targetWords, 0), 75000);
});
test('pacing changes the chapter budget for the same intended book length', () => {
    const budgets = ['brisk', 'balanced', 'expansive'].map(pacing => deriveBookBudget({ targetWords: 75000, pacing }));
    assert.ok(budgets[0].targetChapterCount > budgets[1].targetChapterCount);
    assert.ok(budgets[1].targetChapterCount > budgets[2].targetChapterCount);
});
test('genre defaults can be overridden by an explicit project length', () => {
    assert.equal(deriveBookBudget({ genre: 'fantasy' }).targetWords, 100000);
    assert.equal(deriveBookBudget({ genre: 'fantasy', targetWords: 75000 }).targetWords, 75000);
});
test('an explicit cap cannot squeeze a novel into a few tiny chapters', () => {
    assert.throws(() => deriveBookBudget({ targetWords: 75000, targetChapterWords: 3000, maxChapters: 3 }), /cannot fit/);
    assert.throws(() => deriveBookBudget({ targetWords: Infinity }), /finite/);
    assert.throws(() => deriveBookBudget({ pacing: 'endless' }), /supported/);
});
test('chapter allocations preserve the exact total even with rounding', () => {
    const budget = deriveBookBudget({ targetWords: 80000, targetChapterWords: 3000 });
    const chapters = allocateChapterWords(slots(27), budget);
    assert.equal(chapters.reduce((s, c) => s + c.targetWords, 0), 80000);
    assert.ok(chapters.every(c => c.minWords <= c.targetWords && c.targetWords <= c.maxWords));
});
test('early short chapters cannot consume the ending’s minimum word reserve', () => {
    const lengthPlan = deriveBookBudget({ form: 'novella', targetWords: 36000, targetChapterWords: 3000 });
    const outline = { lengthPlan, chapters: allocateChapterWords(slots(12), lengthPlan) };
    let total = 0;
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
        const window = chapterWordWindow(outline, n, total);
        assert.ok(window.minWords <= window.maxWords);
        total += window.minWords;
    }
    assert.ok(total >= lengthPlan.minWords && total <= lengthPlan.maxWords);
});
test('overlong and underlength chapter drafts fail deterministic length checks', () => {
    const lengthPlan = deriveBookBudget({ form: 'novella', targetWords: 36000, targetChapterWords: 3000 });
    const outline = { lengthPlan, chapters: allocateChapterWords(slots(12), lengthPlan) };
    assert.equal(assessChapterWords(outline, 1, 0, 200).passed, false);
    assert.equal(assessChapterWords(outline, 1, 0, 8000).passed, false);
    assert.equal(assessChapterWords(outline, 1, 0, 3000).passed, true);
});
test('a long book can plan sixty chapters without an arbitrary forty-chapter ceiling', () => {
    assert.equal(validateBookPlan(plan(60, 180000)).chapters.length, 60);
    assert.throws(() => validateBookPlan(plan(12, 75000)), /complete premise|wrong prose length/);
});
test('every new book must explain its intended length and pacing', () => {
    const p = plan(25, 75000); delete p.lengthPlan;
    assert.throws(() => validateBookPlan(p), /lengthPlan/);
    assert.throws(() => validateBookPlan(plan(12, 36000), { targetWords: 75000 }), /complete premise|wrong prose length/);
});
test('persona passes cannot override a chapter that is too short for the book budget', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-book-budget-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(root).startsWith('soma-book-budget-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const dir = editorialDir(root), pipeline = new StoryEditorialRestoration(root), lengthPlan = deriveBookBudget({ form: 'short_story', targetWords: 6000, targetChapterWords: 2000 });
    write(path.join(dir, 'outline.json'), { targetFinalChapter: 3, midpoint: 2, maxChapters: lengthPlan.maxChapters, lengthPlan, chapters: allocateChapterWords(slots(3), lengthPlan) });
    write(path.join(dir, 'continuity-bible.json'), { coverage: { allEntriesRead: true } });
    write(path.join(dir, 'canonical/manifest.json'), { chapters: [] });
    write(path.join(root, 'SOMA/aurora-story.json'), { chapters: [] });
    const text = 'A short fixture records an actual choice and consequence. The fixture request was accepted and the route was reserved.';
    const c = { n: 1, title: 'Short fixture', text, contentHash: digest(text), contextHash: contextDigest(root, 1) };
    write(path.join(dir, `canonical/drafts/1/${c.contentHash}.json`), c);
    const brain = { callBrain: async (_lane, prompt) => ({ text: JSON.stringify({ role: prompt.match(/^Role: (\w+)\./)[1], passed: true, findings: [],
        evidence: [{ quote: text, reason: 'Fixture evidence.' }], changedState: { before: 'The fixture route was not reserved.', after: 'The fixture route is now reserved.', quote: text, verified: true },
        craft: Object.fromEntries(['concreteScene', 'interaction', 'want', 'obstacle', 'choiceOrConsequence', 'threadMovement', 'propulsion', 'noGenericPhilosophy'].map(k => [k, true])) }) }) };
    const review = await pipeline.reviewChapter(brain, c);
    assert.equal(review.checks.continuity, true);
    assert.equal(review.checks.length, false);
    assert.equal(review.passed, false);
    assert.throws(() => pipeline.approve({ chapter: 1, contentHash: c.contentHash, reviewId: review.id, operator: 'test', reason: 'Fixture approval must fail length.' }), /five current/);
});
