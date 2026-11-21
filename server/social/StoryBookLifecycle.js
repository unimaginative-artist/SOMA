import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, editorialDir, bookLibrary, bookLibraryFile, canonicalApprovalVerdict, canonicalChapter,
    contextDigest, readEditorialJson as read, writeEditorialJson as write } from './StoryEditorialPolicy.js';
import { planBudget, allocateChapterWords } from './StoryBookBudget.js';
import { words } from './StoryManuscriptAudit.js';

export function endingPassed(report, bible, finalText) {
    const ending = report?.ending;
    const requirements = [...new Set([...(bible.endingRequirements || []), ...(bible.promisesToReader || [])])];
    return requirements.length > 0 && ending?.centralConflictResolved === true && ending?.characterArcsResolved === true
        && ending?.resolutionShown === true && Array.isArray(ending.unresolvedMajorThreads) && ending.unresolvedMajorThreads.length === 0
        && Array.isArray(ending.resolutions) && requirements.every(requirement => ending.resolutions.some(r => r.requirement === requirement
            && typeof r.quote === 'string' && r.quote.length >= 12 && finalText.includes(r.quote)));
}
export function completionFingerprint(root, bookId) {
    const dir = editorialDir(root, bookId), manifest = read(path.join(dir, 'canonical/manifest.json'));
    if (!Array.isArray(manifest?.chapters)) throw new Error('Canonical manifest missing');
    return digest({ context: contextDigest(root, Number.MAX_SAFE_INTEGER, bookId),
        approvals: manifest.chapters.map(c => read(path.join(dir, `approvals/${c.contentHash}.json`))) });
}
export function bookLifecycleStatus(root, bookId) {
    const dir = editorialDir(root, bookId), outline = read(path.join(dir, 'outline.json'));
    const manifest = read(path.join(dir, 'canonical/manifest.json'), { chapters: [] });
    const completion = read(path.join(dir, 'completion.json'));
    const count = manifest?.chapters?.length || 0, limit = outline?.targetFinalChapter || null;
    const approvedWords = (manifest?.chapters || []).reduce((sum, c) => sum + words(canonicalChapter(root, c.n, bookId)?.text).length, 0);
    const complete = Boolean(completion && completion.bookId === bookId && completion.fingerprint === completionFingerprint(root, bookId)
        && manifest.chapters.every(c => canonicalApprovalVerdict({ editorial: { bookId, chapter: c.n, contentHash: c.contentHash } }, root).ok));
    return { state: complete ? 'book_complete' : count >= limit && limit ? 'ending_review_required' : 'in_progress',
        complete, maxChapters: outline?.maxChapters || limit, targetFinalChapter: limit, approvedChapters: count,
        wordProgress: outline?.lengthPlan ? { ...outline.lengthPlan, approvedWords,
            remainingWords: Math.max(0, outline.lengthPlan.targetWords - approvedWords),
            percent: Math.round(100 * approvedWords / outline.lengthPlan.targetWords) } : null,
        canWriteNextChapter: !completion && Number.isSafeInteger(limit) && count < limit,
        nextBook: read(path.join(dir, 'next-book.json')),
        nextBookRequest: read(path.join(dir, 'next-book-request.json')) };
}
export function completeApprovedBook(root, bookId) {
    const dir = editorialDir(root, bookId), outline = read(path.join(dir, 'outline.json'));
    const manifest = read(path.join(dir, 'canonical/manifest.json')), bible = read(path.join(dir, 'continuity-bible.json'));
    const limit = outline?.targetFinalChapter;
    if (!Number.isSafeInteger(limit) || limit < 1 || manifest?.chapters?.length !== limit
        || manifest.chapters.some((c, i) => c.n !== i + 1)) throw new Error('Complete the finite chapter plan before closing this book');
    for (const c of manifest.chapters) if (!canonicalApprovalVerdict({ editorial: { bookId, chapter: c.n, contentHash: c.contentHash } }, root).ok) throw new Error('Every chapter needs a current canonical approval');
    const final = manifest.chapters.at(-1), chapter = canonicalChapter(root, final.n, bookId);
    const totalWords = manifest.chapters.reduce((sum, c) => sum + words(canonicalChapter(root, c.n, bookId)?.text).length, 0);
    if (outline.lengthPlan && (totalWords < outline.lengthPlan.minWords || totalWords > outline.lengthPlan.maxWords)) throw new Error('Finished manuscript does not fit the planned book length');
    const approval = read(path.join(dir, `approvals/${final.contentHash}.json`));
    const review = read(path.join(dir, `reviews/${approval.reviewId}.json`));
    if (review.checks?.ending !== true || !['Logos', 'Prometheus'].every(role => endingPassed(review.reports?.[role], bible, chapter.text))) throw new Error('Logos and Prometheus must verify the ending and every reader promise');
    const fingerprint = completionFingerprint(root, bookId), existing = read(path.join(dir, 'completion.json'));
    if (existing && existing.fingerprint !== fingerprint) throw new Error('Completed book has changed; do not start another book');
    if (!existing) write(path.join(dir, 'completion.json'), { bookId, status: 'book_complete', completedAt: new Date().toISOString(),
        finalChapter: limit, fingerprint, endingReviewId: review.id, nextAction: 'plan_new_book' }, true);
    const requestFile = path.join(dir, 'next-book-request.json');
    if (!fs.existsSync(requestFile)) write(requestFile, { fromBookId: bookId, status: 'awaiting_architect_plan', planningMode: 'length_and_pacing',
        requirements: ['Choose form, genre, intended word count and scene pacing before the chapter count',
            'New premise, central conflict, cast, world and continuity bible', 'Chapter numbering restarts at 1',
            'Define the ending before drafting', 'Never append another chapter to the completed book', 'Retain all editorial and publication gates'] }, true);
    return bookLifecycleStatus(root, bookId);
}
export function validateBookPlan(plan, preferences = {}) {
    const budget = planBudget(plan, preferences);
    if (!plan || !['title', 'premise', 'centralConflict', 'genre'].every(k => typeof plan[k] === 'string' && plan[k].trim().length >= 3)
        || plan.premise.length < 40 || !Array.isArray(plan.chapters) || plan.chapters.length < budget.minChapters || plan.chapters.length > budget.maxChapters
        || plan.targetFinalChapter !== plan.chapters.length || plan.resolution !== plan.targetFinalChapter
        || !Number.isSafeInteger(plan.midpoint) || plan.midpoint < 2 || plan.midpoint >= plan.targetFinalChapter
        || !Number.isSafeInteger(plan.climax) || plan.climax < plan.midpoint || plan.climax > plan.targetFinalChapter
        || !Array.isArray(plan.cast) || !plan.cast.length || plan.cast.some(c => !c.name || !c.goal || !c.fear)
        || !Array.isArray(plan.locations) || !plan.locations.length || !Array.isArray(plan.worldRules) || !plan.worldRules.length
        || !Array.isArray(plan.endingRequirements) || !plan.endingRequirements.length
        || !Array.isArray(plan.promisesToReader) || !plan.promisesToReader.length) throw new Error('New book needs a complete premise, cast, world, finite arc and ending contract');
    if (typeof plan.targetAudienceRules?.audience !== 'string' || !plan.targetAudienceRules.audience.trim()
        || !Array.isArray(plan.targetAudienceRules.rules) || !plan.targetAudienceRules.rules.length) throw new Error('Every new book needs its own target audience and content rules');
    if (plan.chapters.some((c, i) => c.n !== i + 1 || !c.title || !c.act || !c.thread || !c.requiredStateChange
        || typeof c.introducesMajorMystery !== 'boolean' || (c.n > plan.midpoint && c.introducesMajorMystery && !c.resolvesExistingThread))) throw new Error('Every planned chapter must move the conflict; late mysteries must resolve existing threads');
    allocateChapterWords(plan.chapters, budget);
    return plan;
}
export function createNextBook(root, previousBookId, plan, novelty, preferences = {}) {
    const library = bookLibrary(root), oldDir = editorialDir(root, previousBookId);
    const successor = library.books.find(b => b.previousBookId === previousBookId);
    if (successor) return { bookId: successor.id, title: successor.title, alreadyPlanned: true };
    if (library.activeBookId !== previousBookId || !bookLifecycleStatus(root, previousBookId).complete) throw new Error('Only a completed active book can start its successor');
    validateBookPlan(plan, preferences);
    const budget = planBudget(plan, preferences), maxChapters = budget.maxChapters;
    if (novelty?.passed !== true || !['distinctPremise', 'distinctCentralConflict', 'distinctCast', 'distinctWorld'].every(k => novelty[k] === true)) throw new Error('Logos must verify that the next book is a distinct story');
    const previousBible = read(path.join(oldDir, 'continuity-bible.json'));
    const editorialInference = read(path.join(oldDir, 'control.json'))?.editorialInference;
    if (library.books.some(book => {
        const bible = read(path.join(editorialDir(root, book.id), 'continuity-bible.json'), {});
        return plan.title.trim().toLowerCase() === book.title.trim().toLowerCase()
            || plan.centralConflict.trim().toLowerCase() === bible.centralMystery?.trim().toLowerCase()
            || plan.premise.trim().toLowerCase() === (book.premise || bible.premise || '').trim().toLowerCase();
    })) throw new Error('The next book cannot recycle an earlier title, premise or central mystery');
    const lock = path.join(oldDir, 'next-book.lock');
    try { fs.mkdirSync(lock); } catch { throw new Error('Next-book planning is already committing'); }
    try {
        const current = bookLibrary(root);
        if (current.activeBookId !== previousBookId) throw new Error('Active book changed during planning');
        const id = `book-${randomUUID()}`, dir = editorialDir(root, id);
        const createdAt = new Date().toISOString();
        const outline = { ...plan, schemaVersion: 1, status: 'finite new-book plan; no prose drafted', maxChapters, lengthPlan: budget,
            chapters: allocateChapterWords(plan.chapters, budget).map(c => ({ ...c, sourceChapters: [], retainSources: [] })) };
        const bible = { schemaVersion: 1, authority: 'New book only; no legacy facts inherited', manuscriptTitle: plan.title,
            premise: plan.premise, centralMystery: plan.centralConflict, cast: plan.cast, locations: plan.locations, worldRules: plan.worldRules,
            endingRequirements: plan.endingRequirements, promisesToReader: plan.promisesToReader,
            targetAudienceRules: plan.targetAudienceRules, coverage: { chapterCount: 0, chapters: [], allEntriesRead: true },
            chapterByChapterChangedState: [], doNotContradictFacts: [], unresolvedQuestions: [],
            toneAndStyleRules: previousBible.toneAndStyleRules };
        for (const [file, value] of Object.entries({ 'outline.json': outline, 'continuity-bible.json': bible,
            'canonical/manifest.json': { bookId: id, edition: 'canonical-v1', chapters: [] },
            'manuscript.json': { bookId: id, title: plan.title, genre: plan.genre, chapters: [] },
            'planning-reports.json': { architect: plan, Logos: novelty },
            'control.json': { schemaVersion: 1, bookId: id, phase: 'planned', publicPostingPaused: true, automaticGenerationPaused: true, createdAt,
                ...(editorialInference ? { editorialInference } : {}) },
        })) write(path.join(dir, file), value, true);
        fs.writeFileSync(path.join(dir, 'RESTORATION_REPORT.md'), `# ${plan.title}\n\nNew book planned after ${previousBookId}.\n\n${plan.premise}\n\nMaximum ${maxChapters} chapters; planned ending at ${plan.targetFinalChapter}.\n\nNo chapter prose generated. Public publishing remains paused.\n`, { flag: 'wx' });
        current.books.push({ id, title: plan.title, previousBookId, premise: plan.premise, maxChapters, lengthPlan: budget, targetFinalChapter: plan.targetFinalChapter, createdAt });
        current.activeBookId = id;
        write(bookLibraryFile(root), current);
        const next = { bookId: id, title: plan.title, plannedAt: createdAt, chapterCount: 0, maxChapters, targetFinalChapter: plan.targetFinalChapter };
        write(path.join(oldDir, 'next-book.json'), next, true);
        write(path.join(oldDir, 'next-book-request.json'), { fromBookId: previousBookId, status: 'planned', ...next });
        return next;
    } finally { fs.rmdirSync(lock); }
}
