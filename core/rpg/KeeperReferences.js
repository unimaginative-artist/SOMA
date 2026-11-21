import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const STOP = new Set('what where who why how is are does do can could would should the a an to of in on for and or my me you your our we i soma please tell about explain work works rule rules call cthulhu edition seventh according book say says'.split(' '));
const words = text => [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(w => !STOP.has(w)))].slice(0, 12);
const errorResult = status => ({ status, matches: [], gaps: [status], sqlMemory: { status: 'not_queried' } });

/** Read-only retrieval. Imported memories suggest sources; verified PDF pages provide evidence.
 * This service never writes campaign state, reveals unapproved pages, or executes reference text.
 */
export default class KeeperReferences {
    constructor({ root = process.cwd(), indexPath, memoryPath } = {}) {
        let config = {};
        try { config = JSON.parse(readFileSync(path.join(root, 'config/keeper-reference-library.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') this.configError = true; }
        this.indexPath = path.resolve(root, indexPath || config.keeperIndexPath || 'data/tabletop/references/keeper-index.sqlite');
        this.memoryPath = path.resolve(root, memoryPath || config.keeperSqlMemoryPath || 'SOMA/soma-vectors.db');
    }
    async health() {
        if (this.configError) return { status: 'config_unavailable' };
        let db;
        try {
            db = new Database(this.indexPath, { readonly: true, fileMustExist: true, timeout: 1000 });
            return { status: 'indexed', documents: db.prepare('SELECT count(*) AS n FROM documents').get().n,
                pages: db.prepare('SELECT count(*) AS n FROM pages').get().n,
                playerRulesPages: db.prepare("SELECT count(*) AS n FROM pages WHERE audience = 'public'").get().n,
                sourceVerification: 'Original file hash checked on each matching lookup', memoryMode: 'read_only_lexical' };
        } catch { return { status: 'index_unavailable' }; }
        finally { db?.close(); }
    }
    async search({ query, audience = 'public', edition = '7th Edition', limit = 3 } = {}) {
        if (this.configError) return errorResult('config_unavailable');
        if (typeof query !== 'string' || query.length > 2000 || !['public','keeper'].includes(audience) ||
            !Number.isInteger(limit) || limit < 1 || limit > 6) return errorResult('invalid_query');
        const terms = words(query);
        if (!terms.length) return { status: 'empty', matches: [], gaps: [], sqlMemory: { status: 'not_queried' } };
        let db;
        try { db = new Database(this.indexPath, { readonly: true, fileMustExist: true, timeout: 1000 }); }
        catch { return errorResult('index_unavailable'); }
        try {
            const documents = db.prepare('SELECT * FROM documents WHERE edition = ?').all(edition);
            if (!documents.length) return errorResult('edition_unavailable');
            // Source/page authorization happens before a memory hit can influence ranking.
            const allowed = documents.filter(d => audience === 'keeper' || JSON.parse(d.publicPages).length);
            const memoryIds = [...new Set(allowed.map(d => d.sqlMemoryId).filter(Boolean))];
            const memory = this.memoryHints(memoryIds, terms);
            const hits = db.prepare(`SELECT documentId, pdfPage, text, bm25(pages) AS rank FROM pages
                WHERE pages MATCH ? AND edition = ? AND (? = 'keeper' OR audience = 'public')
                ORDER BY rank LIMIT 60`).all(terms.map(t => '"'+t+'"').join(' OR '), edition, audience);
            const byId = new Map(allowed.map(d => [d.id, d]));
            const verified = new Map(), gaps = [], matches = [];
            // Do not return a previously indexed page when the original is missing or changed.
            for (const hit of hits) {
                const doc = byId.get(hit.documentId);
                if (!doc || (audience !== 'keeper' && !JSON.parse(doc.publicPages).includes(hit.pdfPage))) continue;
                if (!verified.has(doc.id)) {
                    try {
                        const current = digest(await fs.readFile(doc.path));
                        verified.set(doc.id, current === doc.sha256);
                        if (current !== doc.sha256) gaps.push({ documentId: doc.id, reason: 'source_changed' });
                    } catch { verified.set(doc.id, false); gaps.push({ documentId: doc.id, reason: 'source_unavailable' }); }
                }
                if (!verified.get(doc.id)) continue;
                // Preserve PDF page numbers; these are not claimed to be printed page labels.
                // Decorative vertical margin text can extract as one letter per line.
                // Remove those runs from the excerpt, keeping the indexed/original page intact.
                const displayText = hit.text.replace(/(?:^[ \t]*\p{L}[ \t]*\r?\n){6,}/gmu, '');
                const lower = displayText.toLowerCase();
                const positions = terms.map(t => lower.indexOf(t)).filter(p => p >= 0);
                const first = positions.length ? Math.min(...positions) : 0;
                const start = displayText.lastIndexOf('\n', first) + 1;
                const excerpt = (start ? '… ' : '') + displayText.slice(start, start + 1200) +
                    (start + 1200 < displayText.length ? ' …' : '');
                matches.push({ referenceId: `${doc.id}:pdf-${hit.pdfPage}`, documentId: doc.id,
                    title: doc.title, edition: doc.edition, pdfPage: hit.pdfPage, excerpt,
                    sha256: doc.sha256, sourceUrl: doc.sourceUrl || null,
                    score: -hit.rank * (memory.hits.has(doc.sqlMemoryId) ? 1.05 : 1),
                    authority: 'reference_only', audience });
            }
            matches.sort((a,b) => b.score - a.score || a.referenceId.localeCompare(b.referenceId));
            return { status: gaps.length ? 'partial' : matches.length ? 'ok' : 'empty',
                matches: matches.slice(0, limit), gaps, edition,
                scope: audience === 'keeper' ? 'Indexed Keeper references' : 'Explicitly approved player rules pages',
                sqlMemory: { status: memory.status, matchedChunks: memory.count } };
        } catch { return errorResult('index_failed'); }
        finally { db.close(); }
    }
    memoryHints(memoryIds, terms) {
        let db;
        try {
            if (!memoryIds.length) return { status: 'not_queried', hits: new Set(), count: 0 };
            db = new Database(this.memoryPath, { readonly: true, fileMustExist: true, timeout: 1000 });
            // No embeddings model required; reuse the user's stored chunks as lexical source hints.
            // Raw chunks (which may include spoilers and have no page numbers) never leave here.
            const rows = db.prepare(`SELECT memory_id FROM vectors WHERE tier = 'mythos_lore'
                AND memory_id IN (${memoryIds.map(() => '?').join(',')})
                AND (${terms.map(() => 'instr(lower(content), ?) > 0').join(' OR ')}) LIMIT 300`)
                .all(...memoryIds, ...terms);
            return { status: 'read_only_lexical', hits: new Set(rows.map(r => r.memory_id)), count: rows.length };
        } catch { return { status: 'unavailable', hits: new Set(), count: 0 }; }
        finally { db?.close(); }
    }
}

/** Build a separate, disposable FTS index; never alter the user's memory database. */
export async function writeKeeperIndex({ filename, sources }) {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const db = new Database(filename);
    try {
        db.transaction(() => {
            db.exec(`DROP TABLE IF EXISTS pages; DROP TABLE IF EXISTS documents;
                CREATE TABLE documents(id TEXT PRIMARY KEY, title TEXT, path TEXT, sha256 TEXT,
                    edition TEXT, sourceUrl TEXT, sqlMemoryId TEXT, publicPages TEXT);
                CREATE VIRTUAL TABLE pages USING fts5(documentId UNINDEXED, pdfPage UNINDEXED,
                    audience UNINDEXED, edition UNINDEXED, text);`);
            const document = db.prepare('INSERT INTO documents VALUES (?,?,?,?,?,?,?,?)');
            const page = db.prepare('INSERT INTO pages VALUES (?,?,?,?,?)');
            for (const source of sources) {
                const { entry, pages, publicPages = [], sqlMemoryId } = source;
                document.run(entry.id, entry.title, entry.path, entry.sha256, entry.edition,
                    entry.sourceUrl || null, sqlMemoryId || null, JSON.stringify(publicPages));
                for (const p of pages) if (p.text.trim()) page.run(entry.id, p.page,
                    publicPages.includes(p.page) ? 'public' : 'keeper', entry.edition, p.text);
            }
        })();
        return { documents: sources.length, pages: db.prepare('SELECT count(*) AS n FROM pages').get().n,
            publicPages: db.prepare("SELECT count(*) AS n FROM pages WHERE audience = 'public'").get().n };
    } finally { db.close(); }
}
