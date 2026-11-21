// Creative planning defaults, not claims about publishing-market averages.
const FORMS = { short_story: 8000, novelette: 16000, novella: 36000, novel: 80000 };
const NOVEL_GENRES = { fantasy: 100000, 'science fiction': 90000, 'sci-fi': 90000, mystery: 75000, thriller: 80000, literary: 75000 };
const PACING = { brisk: 2000, balanced: 3000, expansive: 4000 };
const integer = (value, name, min, max) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be a finite integer from ${min} to ${max}`);
    return value;
};
export function deriveBookBudget(preferences = {}) {
    const form = preferences.form || 'novel', genre = String(preferences.genre || 'speculative fiction').toLowerCase();
    const pacing = preferences.pacing || 'balanced';
    if (!(form in FORMS) || !(pacing in PACING)) throw new Error('Choose a supported book form and pacing profile');
    const targetWords = integer(preferences.targetWords ?? (form === 'novel' ? NOVEL_GENRES[genre] || FORMS.novel : FORMS[form]), 'Target book words', 1000, 300000);
    const targetChapterWords = integer(preferences.targetChapterWords ?? preferences.chapterWords ?? (form === 'short_story' ? 1600 : PACING[pacing]), 'Target chapter words', 500, 8000);
    const minWords = preferences.minWords ?? Math.floor(targetWords * 0.85), maxWords = preferences.maxWords ?? Math.ceil(targetWords * 1.15);
    integer(minWords, 'Minimum book words', 500, targetWords);
    integer(maxWords, 'Maximum book words', targetWords, 345000);
    const minChapterWords = Math.floor(targetChapterWords * 0.75), maxChapterWords = Math.ceil(targetChapterWords * 1.25);
    const minChapters = Math.max(3, Math.ceil(minWords / maxChapterWords));
    const derivedMaximum = Math.min(256, Math.floor(maxWords / minChapterWords));
    const maxChapters = preferences.maxChapters === undefined ? derivedMaximum : Math.min(derivedMaximum, integer(preferences.maxChapters, 'Maximum chapters', 3, 256));
    if (maxChapters < minChapters) throw new Error('Chapter limit cannot fit the word budget and pacing; shorten the book or choose longer chapters');
    const targetChapterCount = Math.max(minChapters, Math.min(maxChapters, Math.round(targetWords / targetChapterWords)));
    return { schemaVersion: 1, form, genre, pacing, targetWords, minWords, maxWords, targetChapterWords,
        minChapterWords, maxChapterWords, targetChapterCount, minChapters, maxChapters,
        rationale: String(preferences.rationale || 'Chapter count follows the intended book length and scene pacing; the ending is planned before prose.') };
}
export function planBudget(plan, preferences = {}) {
    if (!plan?.lengthPlan || !plan.lengthPlan.form || !Number.isSafeInteger(plan.lengthPlan.targetWords)
        || !Number.isSafeInteger(plan.lengthPlan.targetChapterWords) || !plan.lengthPlan.pacing
        || typeof plan.lengthPlan.rationale !== 'string' || plan.lengthPlan.rationale.trim().length < 20) throw new Error('New book needs a justified lengthPlan describing form, targetWords and pacing');
    const overrides = typeof preferences === 'number' ? { maxChapters: preferences } : preferences;
    return deriveBookBudget({ genre: plan.genre, ...plan.lengthPlan, ...overrides });
}
export function allocateChapterWords(chapters, budget) {
    const count = chapters.length;
    if (count < budget.minChapters || count > budget.maxChapters) throw new Error('Planned chapter count does not fit the word budget');
    const average = budget.targetWords / count;
    if (average < budget.minChapterWords || average > budget.maxChapterWords) throw new Error('Chapter count would force the wrong prose length for this pacing');
    const base = Math.floor(budget.targetWords / count), extra = budget.targetWords % count;
    return chapters.map((c, i) => {
        const targetWords = base + (i < extra ? 1 : 0);
        return { ...c, targetWords, minWords: Math.floor(targetWords * 0.75), maxWords: Math.ceil(targetWords * 1.25) };
    });
}
export function chapterWordWindow(outline, n, approvedWords) {
    const slot = outline.chapters.find(c => c.n === n), budget = outline.lengthPlan;
    if (!budget || !slot?.targetWords) return null;
    const future = outline.chapters.filter(c => c.n > n);
    // Reserve enough space for the ending; do not let early short/long chapters make the book impossible to finish.
    const minWords = Math.max(slot.minWords, budget.minWords - approvedWords - future.reduce((s, c) => s + c.maxWords, 0));
    const maxWords = Math.min(slot.maxWords, budget.maxWords - approvedWords - future.reduce((s, c) => s + c.minWords, 0));
    return { targetWords: Math.max(minWords, Math.min(maxWords, slot.targetWords)), minWords, maxWords,
        bookTargetWords: budget.targetWords, wordsApproved: approvedWords, wordsRemaining: Math.max(0, budget.targetWords - approvedWords) };
}
export function assessChapterWords(outline, n, approvedWords, candidateWords) {
    const window = chapterWordWindow(outline, n, approvedWords);
    if (!window) return { applicable: false, passed: true };
    return { applicable: true, ...window, candidateWords,
        passed: window.minWords <= window.maxWords && candidateWords >= window.minWords && candidateWords <= window.maxWords };
}
