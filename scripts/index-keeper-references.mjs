import path from 'node:path';
import { ReferenceLibrary } from '../server/research/ReferenceLibrary.js';
import { writeKeeperIndex } from '../core/rpg/KeeperReferences.js';

const library = new ReferenceLibrary();
// Deliberate source policy. The Quick-Start adventure starts on PDF page 16.
// Other books remain Keeper-only until their player-safe page ranges are reviewed.
const books = [
    { relativePath: 'CHA23131 Call of Cthulhu 7th Edition Quick-Start Rules.pdf',
        title: 'Call of Cthulhu 7th Edition Quick-Start Rules', sqlMemoryId: '7e_quickstart_rules',
        reviewedSha256: '6c2926b1b0acc2836045cae14afe6f4406660e48ee1381536552c6b756f62ca1',
        publicPages: Array.from({ length: 11 }, (_, i) => i + 5) },
    { relativePath: 'Call Of Cthulhu 7e - Investigator Handbook.pdf',
        title: 'Call of Cthulhu 7th Edition Investigator Handbook', sqlMemoryId: '7e_investigator_handbook' },
    { relativePath: 'Additional Resources/2026-10-28/7e/Rules References/7th Edition Conversion Guidelines.pdf',
        title: 'Call of Cthulhu 7th Edition Conversion Guidelines', sqlMemoryId: '7e_conversion_rules' }
];
const sources = [];
for (const book of books) {
    const result = await library.index({ ...book, edition: '7th Edition', continuity: 'Chaosium Call of Cthulhu' });
    const { value } = await library.catalogue();
    const entry = value.entries.find(e => e.id === result.document.id);
    if (book.publicPages?.length && entry.sha256 !== book.reviewedSha256) {
        throw new Error('The player-page policy needs review for this different source PDF. Existing Keeper index was preserved.');
    }
    const derived = await library.current(entry);
    // Page permissions belong to these exact source bytes, not to any future file at this path.
    sources.push({ entry: { ...entry, edition: '7th Edition' }, pages: derived.pages,
        publicPages: book.publicPages || [], sqlMemoryId: book.sqlMemoryId });
    console.log(JSON.stringify({ title: book.title, sha256: entry.sha256, pages: derived.pages.length }));
}
console.log(JSON.stringify(await writeKeeperIndex({
    filename: path.resolve((await library.settings()).keeperIndexPath || 'data/tabletop/references/keeper-index.sqlite'), sources })));
