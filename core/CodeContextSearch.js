import fs from 'node:fs/promises';
import path from 'node:path';

const SOURCE_ROOTS = ['arbiters', 'core', 'server', 'scripts', 'frontend', 'tests'];
const SOURCE_EXT = /\.(?:js|cjs|mjs|jsx)$/i;
const SKIP_DIRS = new Set(['.git', '.next', 'build', 'coverage', 'data', 'dist', 'logs', 'node_modules', 'out', 'scratch']);
const MAX_FILES = 2500;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_INDEX_BYTES = 48 * 1024 * 1024;
const CACHE_MS = 30_000;
const indexes = new Map();

async function buildIndex(root) {
    const documents = [];
    const pending = SOURCE_ROOTS.map(dir => path.join(root, dir));
    let totalBytes = 0;
    while (pending.length && documents.length < MAX_FILES && totalBytes < MAX_INDEX_BYTES) {
        const dir = pending.shift();
        let entries;
        try { entries = await fs.readdir(dir, { withFileTypes: true }); }
        catch { continue; }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name.toLowerCase())) pending.push(path.join(dir, entry.name));
            } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) {
                const fullPath = path.join(dir, entry.name);
                try {
                    const info = await fs.stat(fullPath);
                    if (info.size > MAX_FILE_BYTES || totalBytes + info.size > MAX_INDEX_BYTES) continue;
                    const source = await fs.readFile(fullPath, 'utf8');
                    documents.push({ file: path.relative(root, fullPath), lines: source.split('\n') });
                    totalBytes += info.size;
                } catch { /* file changed during scan */ }
                if (documents.length >= MAX_FILES || totalBytes >= MAX_INDEX_BYTES) break;
            }
        }
    }
    return documents;
}

/** Search local source in-process so conversational grounding opens no consoles. */
export async function searchSourceTerms(root, terms) {
    const key = path.resolve(root);
    let cached = indexes.get(key);
    if (!cached || Date.now() - cached.at > CACHE_MS) {
        const pending = buildIndex(key);
        cached = { at: Date.now(), pending };
        indexes.set(key, cached);
        try { cached.documents = await pending; }
        catch (error) { indexes.delete(key); throw error; }
    }
    const documents = cached.documents || await cached.pending;
    const fileData = new Map();
    const termFileFreq = new Map(terms.map(term => [term, 0]));
    for (const document of documents) {
        const rec = { terms: new Map(), totalHits: 0 };
        for (let i = 0; i < document.lines.length; i++) {
            const line = document.lines[i].toLowerCase();
            for (const term of terms) {
                if (line.includes(term.toLowerCase())) {
                    if (!rec.terms.has(term)) rec.terms.set(term, i + 1);
                    rec.totalHits++;
                }
            }
        }
        if (rec.terms.size) {
            fileData.set(document.file, rec);
            for (const term of rec.terms.keys()) termFileFreq.set(term, (termFileFreq.get(term) || 0) + 1);
        }
    }
    return { fileData, termFileFreq, indexedFiles: documents.length };
}
