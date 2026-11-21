import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomInt } from 'node:crypto';
import { StoryEditorialRestoration } from './StoryEditorialRestoration.js';
import { editorialDir, readEditorialJson as read, writeEditorialJson as write } from './StoryEditorialPolicy.js';
import { allocateChapterWords, deriveBookBudget } from './StoryBookBudget.js';
import { writingLabDir } from './StoryWritingDataset.js';

// Original exercise assignments, not prose samples or training targets.
export const WRITING_EXERCISES = [
    { id: 'canal-lock', title: 'The Lock Before Dawn', genre: 'social realism',
        cast: ['Mara, a lock mechanic who wants to keep the morning crossing open', 'Ivo, a boat owner who needs passage and distrusts temporary repairs'],
        location: 'A small canal lock at dawn, with a workshop beside the bank',
        conflict: 'Mara must choose between concealing a cracked lifting pin and closing the lock long enough to repair it with Ivo’s help.',
        facts: ['All characters are human.', 'The pin is cracked, not missing.', 'Mara cannot repair metal by intuition alone.', 'Ivo has a rope and a spare winch, but no replacement pin.'],
        change: 'A concealed mechanical fault becomes a declared closure and a specific joint repair, costing Ivo his preferred departure time.' },
    { id: 'museum-invoice', title: 'A Receipt for the Frame', genre: 'cozy mystery',
        cast: ['Nell, a museum registrar who wants to stop a mistaken shipment', 'Bram, a courier whose signed manifest names the wrong frame'],
        location: 'A provincial museum loading bay during its last collection of the day',
        conflict: 'Nell must prevent a valuable donated frame being shipped under a duplicate inventory number without accusing Bram of theft.',
        facts: ['There is no supernatural explanation.', 'The painting and the frame have separate inventory numbers.', 'Bram did not create the museum’s duplicate record.', 'A receipt can establish custody but cannot prove every past owner.'],
        change: 'Nell withdraws an unsupported accusation, and she and Bram document a corrected handover while the delivery truck departs without the frame.' },
    { id: 'mountain-balloon', title: 'The Last Ballast Bag', genre: 'historical adventure',
        cast: ['Ada, a surveyor who wants to complete a balloon ascent', 'Tomas, a ground assistant who has found a frayed tether'],
        location: 'An alpine launch field in an early twentieth-century survey expedition',
        conflict: 'Ada must sacrifice the altitude record to land an unstable tethered balloon without treating Tomas as expendable ballast.',
        facts: ['No radio or modern navigation system is available.', 'The tether is frayed but has not snapped at the opening.', 'The balloon cannot instantly change direction.', 'Tomas is a person, not equipment or a disposable helper.'],
        change: 'Ada gives up the record, releases survey equipment rather than ordering Tomas into danger, and accepts a lower landing with a damaged instrument.' },
];

export function createWritingExercise(root, exercise = WRITING_EXERCISES[0]) {
    const bookId = `exercise-${exercise.id}`, dir = editorialDir(root, bookId);
    if (fs.existsSync(path.join(dir, 'control.json'))) throw new Error('Exercise workspace already exists');
    const lengthPlan = deriveBookBudget({ form: 'short_story', genre: exercise.genre, targetWords: 2700,
        targetChapterWords: 900, pacing: 'brisk', maxChapters: 3, rationale: 'A private writing exercise, not a public book or continuation of SOMA Saga.' });
    write(path.join(root, 'SOMA/stories/book-library.json'), { schemaVersion: 1, activeBookId: bookId,
        books: [{ id: bookId, title: exercise.title, maxChapters: 3 }] });
    write(path.join(dir, 'outline.json'), { targetFinalChapter: 3, midpoint: 2, climax: 2, resolution: 3, maxChapters: 3, lengthPlan,
        chapters: allocateChapterWords([1, 2, 3].map(n => ({ n, title: n === 1 ? exercise.title : `Reserved exercise arc ${n}`,
            requiredStateChange: n === 1 ? exercise.change : n === 2 ? 'The initial choice incurs its declared practical cost.' : 'Show the settled practical consequence without a new mystery.',
            thread: exercise.conflict, retainSources: [], introducesMajorMystery: false })), lengthPlan) });
    write(path.join(dir, 'continuity-bible.json'), { authority: 'Original held-out writing exercise; no SOMA story facts inherited',
        coverage: { allEntriesRead: true, chapterCount: 0, chapters: [] }, cast: exercise.cast, locations: [exercise.location],
        centralMystery: exercise.conflict, worldRules: exercise.facts, doNotContradictFacts: exercise.facts,
        targetAudienceRules: { audience: 'General fiction readers age 16+', intensity: 'No graphic injury or explicit content' },
        toneAndStyleRules: ['Close third person, concrete scenes, dialogue and consequential choices.', 'No abstract AI philosophy or mysterious signal refrains.'],
        chapterByChapterChangedState: [], promisesToReader: [exercise.change], endingRequirements: ['Resolve the practical conflict; do not introduce an unrelated mystery.'] });
    write(path.join(dir, 'canonical/manifest.json'), { chapters: [] });
    write(path.join(dir, 'manuscript.json'), { chapters: [] });
    write(path.join(dir, 'control.json'), { publicPostingPaused: true, automaticGenerationPaused: true, phase: 'private_writing_exercise' });
    return new StoryEditorialRestoration(root, bookId);
}

export async function runWritingEvaluation(root, brain, { maxRevisions = 1, onProgress = () => {}, cases = WRITING_EXERCISES } = {}) {
    if (read(path.join(editorialDir(root, 'signal-noise'), 'control.json'))?.editorialWorkPaused) throw new Error('Editorial model work is paused by the operator for training');
    const id = randomUUID(), dir = path.join(writingLabDir(root), 'evaluations', id), results = [], blind = [], keys = [];
    fs.mkdirSync(dir, { recursive: true });
    for (const exercise of cases) {
        onProgress(`Starting held-out exercise ${exercise.id}`);
        const pipeline = createWritingExercise(path.join(dir, exercise.id, 'workspace'), exercise);
        const record = { id: exercise.id, title: exercise.title, storyGroup: `holdout:${exercise.id}`, baseline: null, guided: null };
        let baseline, guided;
        try {
            baseline = await pipeline.rewriteChapter(brain, { chapter: 1, timeoutMs: 120000,
                revisionNotes: 'Private baseline exercise: write approximately 900 words, the supplied slot budget. Do not imitate SOMA Saga or add AI characters.' });
            record.baseline = { passed: baseline.review.passed, checks: baseline.review.checks, contentHash: baseline.candidate.contentHash };
        } catch (error) {
            // A report-format failure must not hide an existing draft from the blind comparison.
            const drafts = path.join(pipeline.dir, 'canonical/drafts/1');
            const candidate = fs.existsSync(drafts) ? fs.readdirSync(drafts).filter(f => f.endsWith('.json')).map(f => read(path.join(drafts, f))).find(Boolean) : null;
            if (candidate) baseline = { candidate, review: null };
            record.baseline = { passed: false, error: error.message, contentHash: candidate?.contentHash || null, reviewIncomplete: true };
        }
        try {
            guided = await pipeline.writeGuidedChapter(brain, { chapter: 1, maxRevisions, timeoutMs: 120000,
                sceneCount: 2, holdout: true, storyGroup: record.storyGroup, learningRoot: root });
            record.guided = { passed: guided.review.passed, checks: guided.review.checks, contentHash: guided.candidate.contentHash,
                rounds: guided.rounds, runId: guided.runId, learningExamples: guided.learningExamples };
        } catch (error) { record.guided = { passed: false, error: error.message }; }
        const alternatives = [{ kind: 'baseline', candidate: baseline?.candidate }, { kind: 'guided', candidate: guided?.candidate }];
        if (randomInt(2)) alternatives.reverse();
        for (const [i, entry] of alternatives.entries()) {
            const label = i ? 'B' : 'A', file = `${exercise.id}-${label}.md`;
            if (entry.candidate) fs.writeFileSync(path.join(dir, file), `# ${exercise.title}\n\n${entry.candidate.text}\n`, { flag: 'wx' });
            keys.push({ exercise: exercise.id, label, treatment: entry.kind, contentHash: entry.candidate?.contentHash || null });
            blind.push(`- ${exercise.title}, ${label}: ${entry.candidate ? `[read draft](${file})` : 'no valid completed candidate'}`);
        }
        results.push(record);
        write(path.join(dir, 'progress.json'), { id, results, humanReview: 'pending', trainingStarted: false });
        onProgress(`Finished ${exercise.id}: baseline ${record.baseline.passed ? 'passed' : 'failed'}, guided ${record.guided.passed ? 'passed' : 'failed'}`);
    }
    fs.writeFileSync(path.join(dir, 'BLIND_REVIEW.md'), ['# Private writing comparison', '',
        'Read A and B without opening blind-key.json. For each, score concrete scenes, dialogue, causal progression, continuity, prose and repetition from 1–5; then choose a preferred draft and explain why. Check the supplied assignment facts before marking continuity. These are model-generated exercises, not new SOMA Saga chapters.', '',
        ...cases.map(c => `Assignment for ${c.title}: ${c.conflict} Required change: ${c.change} Fixed facts: ${c.facts.join(' ')}`), '', ...blind, '',
        'Human reviewer: pending. Scores: pending. Preference: pending. No model pass is substituted for this judgment.', ''].join('\n'), { flag: 'wx' });
    write(path.join(dir, 'blind-key.json'), keys, true);
    const result = { id, directory: dir, results, humanReview: 'pending', trainingStarted: false,
        conclusion: 'Machine audit outcomes only. This small held-out smoke comparison cannot establish a prose-quality improvement; blind human comparison remains required.' };
    write(path.join(dir, 'result.json'), result, true);
    return result;
}
