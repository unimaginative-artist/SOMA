import { StoryEditorialRestoration } from '../server/social/StoryEditorialRestoration.js';
import { configuredEditorialBrain } from '../server/social/StoryEditorialInference.js';
import { createEditorialBrain } from '../server/social/StoryEditorialInference.js';
import { runWritingEvaluation } from '../server/social/StoryWritingEvaluation.js';
import { labelWritingExample, exportWritingDataset, writingDatasetStatus } from '../server/social/StoryWritingDataset.js';
import { readEditorialJson as read, writeEditorialJson as write } from '../server/social/StoryEditorialPolicy.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const root = process.cwd(), mode = process.argv[2] || 'status';
const progress = message => console.log(`${new Date().toISOString()} ${message}`);
const getBrain = () => process.env.SOMA_EDITORIAL_MODEL ? createEditorialBrain({ model: process.env.SOMA_EDITORIAL_MODEL,
    onResult: r => progress(`${r.editorialRole || r.lane}/${r.editorialTask || 'audit'}: ${r.model}, ${r.outputTokens} output tokens`) })
    : configuredEditorialBrain(root, 'signal-noise', null);
try {
    if (['evaluate', 'guided', 'audit'].includes(mode) && read(path.join(root, 'SOMA/stories/editorial/control.json'))?.editorialWorkPaused) throw new Error('Editorial model work is paused by the operator for training');
    const brain = ['evaluate', 'guided', 'audit'].includes(mode) ? getBrain() : null;
    let result;
    if (mode === 'evaluate') result = await runWritingEvaluation(root, brain, { onProgress: progress });
    else if (mode === 'guided') {
        const pipeline = new StoryEditorialRestoration(root, process.argv[4] || 'signal-noise');
        result = await pipeline.writeGuidedChapter(brain, { chapter: Number(process.argv[3] || 1), maxRevisions: Number(process.argv[5] || 1) });
        if (result.review.passed) result.reflectionsDraft = pipeline.exportReviewDraft({ chapter: result.candidate.n,
            contentHash: result.candidate.contentHash, reviewId: result.review.id });
        result = { runId: result.runId, status: result.status, contentHash: result.candidate.contentHash,
            reviewId: result.review.id, wordCount: result.review.lengthAudit?.candidateWords, checks: result.review.checks,
            rounds: result.rounds, models: result.models, distinctModelReview: result.distinctModelReview,
            learningExamples: result.learningExamples, reflectionsDraft: result.reflectionsDraft };
    } else if (mode === 'audit') {
        const hash = process.argv[3], chapter = Number(process.argv[4] || 1);
        if (!/^[a-f0-9]{64}$/.test(hash || '') || !Number.isSafeInteger(chapter)) throw new Error('Candidate hash and chapter required');
        const pipeline = new StoryEditorialRestoration(root, 'signal-noise');
        const candidate = read(path.join(pipeline.dir, `canonical/drafts/${chapter}/${hash}.json`));
        if (!candidate) throw new Error('Draft not found');
        const review = await pipeline.reviewChapter(brain, candidate, { timeoutMs: 120000 });
        write(path.join(pipeline.dir, 'workshop-audits', `${randomUUID()}.json`), { candidateHash: hash, review }, true);
        result = { contentHash: hash, reviewId: review.id, passed: review.passed, checks: review.checks,
            findings: Object.fromEntries(Object.entries(review.reports).map(([role, r]) => [role, r.findings])) };
        if (review.passed) result.reflectionsDraft = pipeline.exportReviewDraft({ chapter, contentHash: hash, reviewId: review.id });
    } else if (mode === 'label') result = labelWritingExample(root, JSON.parse(process.argv[3] || '{}'));
    else if (mode === 'export') result = exportWritingDataset(root, JSON.parse(process.argv[3] || '{}'));
    else if (mode === 'status') result = writingDatasetStatus(root);
    else throw new Error('Usage: node scripts/story-writing-lab.mjs status|evaluate|guided [chapter] [bookId] [maxRevisions]|audit [hash] [chapter]|label [JSON]|export [JSON]');
    console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error(error.stack); process.exitCode = 1; }
