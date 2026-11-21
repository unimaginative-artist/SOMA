import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const LEGACY_BOOK_ID = 'signal-noise';
export const bookLibraryFile = root => path.join(root, 'SOMA/stories/book-library.json');
export function bookLibrary(root = process.cwd()) {
    const file = bookLibraryFile(root);
    if (!fs.existsSync(file)) return { schemaVersion: 1, activeBookId: LEGACY_BOOK_ID, books: [{ id: LEGACY_BOOK_ID, title: 'Signal / Noise' }] };
    const library = readEditorialJson(file);
    if (!library || !Array.isArray(library.books) || !library.books.length || new Set(library.books.map(b => b.id)).size !== library.books.length
        || library.books.some(b => !/^[a-z0-9][a-z0-9-]{0,79}$/.test(b.id)) || !library.books.some(b => b.id === library.activeBookId)) throw new Error('Book library is invalid; story work is paused');
    return library;
}
export const activeBookId = root => bookLibrary(root).activeBookId;
export function editorialDir(root, bookId = activeBookId(root)) {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(bookId || '')) throw new Error('Invalid book ID');
    return bookId === LEGACY_BOOK_ID ? path.join(root, 'SOMA/stories/editorial') : path.join(root, 'SOMA/stories/books', bookId, 'editorial');
}
export function readEditorialJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeEditorialJson(file, value, exclusive = false) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (exclusive) return fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(temp, file);
}
export function editorialStatus(root = process.cwd(), bookId = activeBookId(root)) {
    const dir = editorialDir(root, bookId);
    const control = readEditorialJson(path.join(dir, 'control.json'));
    const manifest = readEditorialJson(path.join(dir, 'canonical/manifest.json'), { chapters: [] });
    return { bookId, bookTitle: bookLibrary(root).books.find(b => b.id === bookId)?.title || 'Untitled book',
        paused: control?.publicPostingPaused !== false, restoration: control?.phase || 'not_initialized',
        legacyFrozen: true, version: control?.version || null, canonicalChapters: manifest.chapters?.length || 0,
        targetFinalChapter: readEditorialJson(path.join(dir, 'outline.json'))?.targetFinalChapter || null };
}
export function isSagaPost(meta = {}, text = '') {
    return /aurora|saga|canonical_story/i.test(String(meta.type || '')) || /publish_story/.test(String(meta.socialIntent || ''))
        || /#SOMASaga\b|\bSOMA\s+Saga\b/i.test(String(text)) || Boolean(meta.editorial || meta.metadata?.editorial);
}
export function contextDigest(root, chapterNumber = Number.MAX_SAFE_INTEGER, bookId = activeBookId(root)) {
    const dir = editorialDir(root, bookId);
    const manifest = readEditorialJson(path.join(dir, 'canonical/manifest.json'), { chapters: [] });
    return digest(['continuity-bible.json', 'outline.json'].map(file => fs.readFileSync(path.join(dir, file), 'utf8'))
        .concat(JSON.stringify(manifest.chapters.filter(c => c.n < chapterNumber))).join('\n'));
}
export function canonicalChapter(root, number, bookId = activeBookId(root)) {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid canonical chapter number');
    return readEditorialJson(path.join(editorialDir(root, bookId), `canonical/chapters/${String(number).padStart(3, '0')}.json`));
}
export function canonicalApprovalVerdict(meta = {}, root = process.cwd()) {
    try {
        const ref = meta.editorial || meta.metadata?.editorial;
        if (!ref || !Number.isSafeInteger(ref.chapter)) throw new Error('Missing canonical editorial reference');
        const bookId = ref.bookId || LEGACY_BOOK_ID;
        if (!bookLibrary(root).books.some(b => b.id === bookId)) throw new Error('Unknown book');
        const dir = editorialDir(root, bookId), chapter = canonicalChapter(root, ref.chapter, bookId);
        if (readEditorialJson(path.join(dir, 'rejections', `${ref.contentHash}.json`))) throw new Error('Canonical candidate has an unresolved editorial rejection');
        const manifest = readEditorialJson(path.join(dir, 'canonical/manifest.json'));
        const hash = chapter && digest(chapter.text);
        const approval = chapter && readEditorialJson(path.join(dir, `approvals/${hash}.json`));
        const review = approval && readEditorialJson(path.join(dir, `reviews/${approval.reviewId}.json`));
        if (!chapter || chapter.canonical !== true || chapter.status !== 'editorially_approved' || ref.contentHash !== hash
            || !manifest?.chapters?.some(c => c.n === ref.chapter && c.contentHash === hash)
            || approval?.contentHash !== hash || approval?.contextHash !== contextDigest(root, ref.chapter, bookId)
            || review?.contentHash !== hash || review?.passed !== true || approval?.reviewId !== review?.id
            || approval?.chapterFingerprint !== digest({ n: chapter.n, title: chapter.title, text: chapter.text, changedState: chapter.changedState })
            || review?.contextHash !== approval?.contextHash || review?.chapter !== ref.chapter
            || approval?.reviewHash !== digest(review)
            || !['continuity', 'repetition', 'plotMovement', 'proseQuality', 'targetAudience'].every(key => review.checks?.[key] === true)
            || !['Aurora', 'Logos', 'Prometheus', 'Muse', 'Thalamus'].every(role => review.reports?.[role]?.role === role && review.reports?.[role]?.passed === true)
            || !review.changedState?.verified || !review.changedState.before || !review.changedState.after
            || review.changedState.before === review.changedState.after) throw new Error('Chapter lacks current canonical approval and verified changed state');
        return { ok: true, chapter, bookTitle: editorialStatus(root, bookId).bookTitle, editorial: { bookId, chapter: chapter.n, contentHash: hash } };
    } catch (error) { return { ok: false, reason: error.message, code: 'saga_not_approved' }; }
}
export function publicationVerdict(meta = {}, root = process.cwd()) {
    try {
        const ref = meta.editorial || meta.metadata?.editorial;
        if (editorialStatus(root, ref?.bookId || LEGACY_BOOK_ID).paused) return { ok: false, reason: 'Saga public posting paused for editorial restoration', code: 'saga_editorial_hold' };
        return canonicalApprovalVerdict(meta, root);
    } catch (error) { return { ok: false, reason: error.message, code: 'saga_editorial_hold' }; }
}
export function assertSagaPublication(meta, root = process.cwd()) {
    const verdict = publicationVerdict(meta, root);
    if (!verdict.ok) throw new Error(verdict.reason);
    return verdict;
}
export function nextPublishableChapter(root = process.cwd()) {
    const queue = readEditorialJson(path.join(root, 'SOMA/social-queue.json'), []);
    // Finish the release queue of earlier books even after a new book starts planning.
    for (const book of bookLibrary(root).books) {
      const manifest = readEditorialJson(path.join(editorialDir(root, book.id), 'canonical/manifest.json'), { chapters: [] });
      const sent = readEditorialJson(path.join(editorialDir(root, book.id), 'teasers.json'), []);
      for (const item of manifest.chapters || []) {
        if (sent.some(s => s.chapter === item.n && s.contentHash === item.contentHash)) continue;
        if (queue.some(q => !q.postedAt && !q.failed && (q.metadata?.editorial?.bookId || LEGACY_BOOK_ID) === book.id && q.metadata?.editorial?.chapter === item.n && q.metadata?.editorial?.contentHash === item.contentHash)) continue;
        const verdict = publicationVerdict({ editorial: { bookId: book.id, chapter: item.n, contentHash: item.contentHash } }, root);
        if (verdict.ok) return verdict;
      }
    }
    throw new Error('No approved canonical saga chapter is available; generation is never a publishing fallback');
}
