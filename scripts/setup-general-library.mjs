import fs from 'node:fs/promises';
import path from 'node:path';
import { ReferenceLibrary } from '../server/research/ReferenceLibrary.js';

const library = new ReferenceLibrary({ configPath: 'config/general-reference-library.json' });
const config = await library.settings();
await fs.mkdir(config.sourceRoot, { recursive: true });
const root = await fs.realpath(config.sourceRoot);
for (const relative of ['Science','History','Technology','Literature','Reference','Research','Research/SOMA Research']) {
    const directory = path.resolve(root, relative);
    const parent = path.relative(root, await fs.realpath(path.dirname(directory)));
    if (parent.startsWith('..') || path.isAbsolute(parent)) throw new Error('Library parent resolves outside the configured root.');
    await fs.mkdir(directory, { recursive: true });
    const physical = path.relative(root, await fs.realpath(directory));
    if (physical.startsWith('..') || path.isAbsolute(physical)) throw new Error('Library subject directory resolves outside the configured root.');
}
const guide = `# SOMA General Reference Library

Put general books and documents here, organized by subject:

- Science
- History
- Technology
- Literature
- Reference
- Research (SOMA acquisitions go into Research/SOMA Research)

Ask SOMA in private owner chat: "List my general library" or "Index Technology/example.pdf in my general library, then read page 1."
For an indexed book: "Search my general library for [topic] and read the relevant pages."

Original books are read-only to reference indexing. Catalogues and page extractions live on the SOMA PC. Indexing is requested, not automatic when a file is copied here.
Supported inputs: text-bearing PDF, TXT, Markdown, HTML and JSON; current file limit is 30 MiB. Scanned PDFs may need OCR. Cite PDF page positions rather than assuming printed page numbers match.
General references remain private to the owner and do not automatically enter game/player/NPC knowledge, shared learning or a training dataset.
The separate Call of Cthulhu library keeps its existing game-reference policies. Server backups, models and training photos are not library roots.
`;
try { await fs.writeFile(path.join(root, 'README.md'), guide, { flag: 'wx' }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const indexed = await library.index({ relativePath: 'README.md', title: 'SOMA General Library Guide', continuity: 'SOMA library setup', edition: '2026-10-30' });
console.log(JSON.stringify({ sourceRoot: root, indexedGuide: indexed.document.id, sourceFilesModified: false }));
