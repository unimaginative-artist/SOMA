import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import { atomicWriteJson, readJsonWithRecovery } from '../../core/AtomicJsonStore.cjs';

const require = createRequire(import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const publicIP = address => {
    if (isIP(address) === 4) {
        const [a, b] = address.split('.').map(Number);
        return ![0, 10, 127, 169, 192, 224, 240, 255].includes(a) && !(a === 172 && b >= 16 && b <= 31)
            && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && [18, 19, 51].includes(b));
    }
    return isIP(address) === 6 && /^2[0-9a-f]{3}:/i.test(address) && !/^2001:(?:db8|0):/i.test(address);
};
export async function validatePublicReferenceURL(value) {
    let url;
    try { url = new URL(value); } catch { throw fail('invalid_url', 'A public HTTP(S) URL is required.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) {
        throw fail('access_denied', 'Only public HTTP(S) references on standard ports are supported.');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (!addresses.length || addresses.some(a => !publicIP(a.address))) throw fail('access_denied', 'Reference acquisition cannot access private or reserved network addresses.');
    return url.href;
}

function textFromHTML(text) {
    return text.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<\/(?:p|div|h[1-6]|li)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
        .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => String.fromCodePoint(Math.min(0x10ffff, parseInt(n.startsWith('x') ? n.slice(1) : n, n.startsWith('x') ? 16 : 10))))
        .replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, token => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ' }[token]))
        .replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n\n').trim();
}

/** A bounded source library. Original bytes live on the share; the catalogue
 * and derived page text live locally. Models never supply absolute write paths.
 */
export class ReferenceLibrary {
    constructor({ root = process.cwd(), config, configPath = 'config/keeper-reference-library.json', fetchImpl = fetch, validateURL = validatePublicReferenceURL, searchImpl } = {}) {
        this.root = root; this.config = config; this.configPath = configPath; this.fetch = fetchImpl; this.validateURL = validateURL; this.searchImpl = searchImpl;
        this.maxBytes = 30 * 1024 * 1024; this._tail = Promise.resolve();
    }
    async settings() {
        return this.config || JSON.parse(await fs.readFile(path.resolve(this.root, this.configPath), 'utf8'));
    }
    async catalogue() {
        const config = await this.settings();
        const filename = path.resolve(this.root, config.cataloguePath || 'data/tabletop/references/research-catalogue.json');
        const result = readJsonWithRecovery(filename, { version: 1, entries: [] });
        if (result.error && !result.source) throw fail('catalogue_unavailable', 'The reference catalogue could not be read safely.');
        if (result.value?.version !== 1 || !Array.isArray(result.value.entries)) throw fail('catalogue_unavailable', 'Invalid reference catalogue.');
        return { filename, value: result.value };
    }
    async serialized(action) {
        const run = this._tail.catch(() => {}).then(action); this._tail = run; return run;
    }
    async request(url, signal) {
        if (process.env.SOMA_LOCAL_ONLY === 'true') throw fail('access_denied', 'Local-only mode blocks web acquisition.');
        let current = url;
        const timeout = AbortSignal.timeout(20000);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        for (let redirect = 0; redirect <= 5; redirect++) {
            current = await this.validateURL(current);
            const response = await this.fetch(current, { redirect: 'manual', signal: requestSignal,
                headers: { 'User-Agent': 'SOMA-Reference-Library/1.0', Accept: 'application/pdf,text/plain,text/html,application/json' } });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get('location'); await response.body?.cancel();
                if (!location) throw fail('tool_failed', 'Redirect has no destination.');
                current = new URL(location, current).href; continue;
            }
            if (!response.ok) { await response.body?.cancel(); throw fail(response.status === 403 ? 'access_denied' : 'http_error', `HTTP ${response.status} retrieving ${current}`); }
            if (Number(response.headers.get('content-length')) > this.maxBytes) { await response.body?.cancel(); throw fail('too_large', 'Source exceeds the 30 MiB acquisition limit.'); }
            const chunks = []; let size = 0;
            for await (const chunk of response.body || []) {
                size += chunk.length;
                if (size > this.maxBytes) { await response.body.cancel?.().catch(() => {}); throw fail('too_large', 'Source exceeds the 30 MiB acquisition limit.'); }
                chunks.push(chunk);
            }
            return { bytes: Buffer.concat(chunks), url: current, mime: response.headers.get('content-type') || '' };
        }
        throw fail('tool_failed', 'Too many source redirects.');
    }
    async extract(bytes, filename, mime = '') {
        if (bytes.subarray(0, 5).toString() === '%PDF-') {
            const { ContentExtractor } = await import('../utils/ContentExtractor.js');
            return new ContentExtractor().extractPdfPages(bytes);
        }
        if (/\.pdf(?:$|[?#])/i.test(filename) || /application\/pdf/i.test(mime)) throw fail('invalid_format', 'A PDF URL returned non-PDF content. Nothing was filed as a PDF.');
        if (bytes.includes(0)) throw fail('unsupported_format', 'Binary format unsupported; save a reference link instead.');
        let text = bytes.toString('utf8');
        const isHTML = /text\/html/i.test(mime) || /^\s*(?:<!doctype html|<html)/i.test(text);
        if (!isHTML && !/text\/|json|xml/i.test(mime) && !/\.(txt|md|json|html?)(?:$|[?#])/i.test(filename)) throw fail('unsupported_format', 'Only text, HTML and text-bearing PDFs are supported.');
        if (isHTML) text = textFromHTML(text);
        if (/verify.{0,20}human|checking your browser|enable javascript and cookies/i.test(text) && text.length < 12000) throw fail('access_denied', 'The source returned a browser challenge rather than readable material.');
        if (text.trim().length < 40 || text.includes('\ufffd')) throw fail('extraction_failed', 'Source text is empty or its encoding is unsupported.');
        return { format: isHTML ? 'html' : 'txt', pages: [{ page: 1, text }], coverage: 'text_extracted', limitations: isHTML ? 'Extracted webpage text; navigation may remain. Page 1 denotes the saved webpage, not printed pagination.' : 'Text source; page 1 denotes the file.' };
    }
    async store(bytes, extracted, metadata, externalPath) {
        const config = await this.settings();
        if (!config.acquisitionRoot) throw fail('access_denied', 'No acquisition destination is configured.');
        const id = hash(bytes), idShort = id.slice(0, 24);
        return this.serialized(async () => {
            const catalogue = await this.catalogue();
            const duplicate = catalogue.value.entries.find(e => e.sha256 === id);
            if (duplicate) { await this.current(duplicate); return { success: true, status: 'existing', document: this.describe(duplicate), indexed: true }; }
            const directory = path.resolve(config.acquisitionRoot);
            const expected = path.resolve(config.sourceRoot);
            const relative = path.relative(expected, directory);
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fail('access_denied', 'Acquisition directory must be a dedicated child of the configured library.');
            let realRoot;
            try { realRoot = await fs.realpath(expected); }
            catch { throw fail('destination_unavailable', 'The configured game-library folder is unavailable. Nothing has been filed there; restore the server/share connection and retry.'); }
            await fs.mkdir(directory, { recursive: true });
            const realDirectory = await fs.realpath(directory);
            const physicalRelative = path.relative(realRoot, realDirectory);
            if (!physicalRelative || physicalRelative.startsWith('..') || path.isAbsolute(physicalRelative)) throw fail('access_denied', 'Acquisition destination resolves outside the library.');
            const target = externalPath || path.join(realDirectory, `${id}.${extracted.format}`);
            if (!externalPath) {
                try { await fs.writeFile(target, bytes, { flag: 'wx' }); }
                catch (error) { if (error.code !== 'EEXIST') throw error; }
                if (hash(await fs.readFile(target)) !== id) throw fail('verification_failed', 'Saved source hash does not match.');
            }
            const derivedPath = path.join(path.dirname(catalogue.filename), 'research-pages', `${id}.json`);
            await fs.mkdir(path.dirname(derivedPath), { recursive: true });
            atomicWriteJson(derivedPath, { sha256: id, pages: extracted.pages });
            const entry = { id: idShort, sha256: id, path: target, derivedPath, bytes: bytes.length,
                format: extracted.format, pageCount: extracted.pages.length, coverage: extracted.coverage,
                limitations: extracted.limitations, title: metadata.title || path.basename(target),
                sourceUrl: metadata.url || null, resolvedUrl: metadata.resolvedUrl || null,
                edition: metadata.edition || 'unspecified', continuity: metadata.continuity || 'unspecified',
                audience: config.defaultAudience || 'keeper', metadataVerified: false, rights: metadata.rights || 'Not assessed; preserve original notices.', rightsStatementVerified: false,
                acquiredAt: new Date().toISOString(), origin: externalPath ? 'existing_library' : 'web_acquisition' };
            catalogue.value.entries.push(entry); atomicWriteJson(catalogue.filename, catalogue.value);
            return { success: true, status: extracted.coverage === 'partial' ? 'partial' : 'stored', document: this.describe(entry), indexed: true };
        });
    }
    describe(entry) { const { derivedPath, ...description } = entry; return description; }
    async current(entry) {
        const bytes = await fs.readFile(entry.path);
        if (hash(bytes) !== entry.sha256) throw fail('source_changed', 'Saved source changed; its previous extraction cannot be cited.');
        const derived = JSON.parse(await fs.readFile(entry.derivedPath, 'utf8'));
        if (derived.sha256 !== entry.sha256) throw fail('verification_failed', 'Derived source identity mismatch.');
        return derived;
    }
    async acquire(args, signal) {
        const config = await this.settings();
        try { await fs.access(config.sourceRoot); }
        catch { throw fail('destination_unavailable', 'The configured game-library folder is unavailable. Restore the server/share connection before acquiring files.'); }
        const response = await this.request(args.url, signal);
        const extracted = await this.extract(response.bytes, response.url, response.mime);
        signal?.throwIfAborted();
        return this.store(response.bytes, extracted, { ...args, resolvedUrl: response.url });
    }
    async index(args, signal) {
        const config = await this.settings();
        const root = await fs.realpath(config.sourceRoot);
        const candidate = await fs.realpath(path.resolve(root, args.relativePath));
        const relative = path.relative(root, candidate);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fail('access_denied', 'Existing source must be inside the configured library.');
        const stat = await fs.stat(candidate);
        if (!stat.isFile() || stat.size > this.maxBytes) throw fail('too_large', 'Existing source must be a file no larger than 30 MiB.');
        const bytes = await fs.readFile(candidate), extracted = await this.extract(bytes, candidate);
        signal?.throwIfAborted();
        return this.store(bytes, extracted, { ...args, title: args.title || path.basename(candidate) }, candidate);
    }
    async read({ documentId, page = 1, maxChars = 8000 }) {
        const { value } = await this.catalogue();
        const entry = value.entries.find(e => e.id === documentId);
        if (!entry) throw fail('not_found', 'Document is not in this library catalogue.');
        const derived = await this.current(entry), section = derived.pages.find(p => p.page === page);
        if (!section) throw fail('not_found', 'The requested PDF page index or text page does not exist.');
        const content = section.text.slice(0, maxChars);
        return { success: true, status: !content.trim() ? 'extraction_incomplete' : 'read', document: this.describe(entry), page,
            content, truncated: content.length < section.text.length,
            citation: { documentId, sha256: entry.sha256, path: entry.path, sourceUrl: entry.sourceUrl, pdfPage: entry.format === 'pdf' ? page : null, page } };
    }
    async list({ relativePath = '', limit = 40 } = {}) {
        const config = await this.settings(), root = await fs.realpath(config.sourceRoot);
        const directory = await fs.realpath(path.resolve(root, relativePath));
        const relative = path.relative(root, directory);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw fail('access_denied', 'List path must stay inside the configured library.');
        const all = (await fs.readdir(directory, { withFileTypes: true })).filter(e => !/^[.#$]/.test(e.name)
            && !e.isSymbolicLink() && (e.isDirectory() || /\.(pdf|txt|md|html?|json)$/i.test(e.name)));
        return { success: true, status: all.length > limit ? 'partial' : all.length ? 'ok' : 'empty',
            items: all.slice(0, limit).map(e => ({ relativePath: path.join(relativePath, e.name), type: e.isDirectory() ? 'directory' : 'file' })),
            truncated: all.length > limit, scope: relativePath || 'Configured source-library root' };
    }
    async search({ query, edition, continuity, limit = 6 }) {
        const words = query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];
        const { value } = await this.catalogue(); const matches = [], gaps = [];
        const availableFilters = { edition: [...new Set(value.entries.map(e => e.edition))], continuity: [...new Set(value.entries.map(e => e.continuity))] };
        const invalid = Object.entries({ edition, continuity }).filter(([key, filter]) => filter && !availableFilters[key].includes(filter));
        if (invalid.length) return { success: false, status: 'invalid_filter', matches: [], availableFilters,
            error: 'Unknown exact catalogue filter. Version ranges are unsupported. Omit filters not requested by the user; otherwise use an available exact label or report the requested edition unavailable.' };
        // Keeper-only service: only authenticated owner calls receive these tools.
        // Public/NPC callers have no access to this service or its results.
        for (const entry of value.entries.filter(e => (!edition || e.edition === edition) && (!continuity || e.continuity === continuity))) {
            try {
                const derived = await this.current(entry);
                for (const page of derived.pages) {
                    const lower = page.text.toLowerCase();
                    const score = words.filter(word => lower.includes(word) || entry.title.toLowerCase().includes(word)).length;
                    if (!score) continue;
                    const first = Math.min(...words.map(w => lower.indexOf(w)).filter(i => i >= 0));
                    const start = Number.isFinite(first) ? Math.max(0, first - 200) : 0;
                    matches.push({ documentId: entry.id, title: entry.title, page: page.page, score,
                        excerpt: page.text.slice(start, start + 1500), sourceUrl: entry.sourceUrl,
                        path: entry.path, sha256: entry.sha256, edition: entry.edition, continuity: entry.continuity });
                }
            } catch (error) { gaps.push({ documentId: entry.id, reason: error.code || 'source_unavailable' }); }
        }
        matches.sort((a, b) => b.score - a.score);
        return { success: true, status: gaps.length ? 'partial' : matches.length ? 'ok' : 'empty', matches: matches.slice(0, limit),
            scope: 'Configured Keeper reference catalogue; not the entire source folder', gaps, truncated: matches.length > limit };
    }
    async webSearch({ query, maxResults = 5 }, signal) {
        if (process.env.SOMA_LOCAL_ONLY === 'true') throw fail('access_denied', 'Local-only mode blocks web search.');
        signal?.throwIfAborted();
        const search = this.searchImpl || (async q => {
            const { BraveSearchAdapter } = require('../../cognitive/BraveSearchAdapter.cjs');
            return new BraveSearchAdapter({ maxResults }).search(q);
        });
        const wrapped = await search(query); signal?.throwIfAborted();
        // BraveSearchAdapter's shared error wrapper nests the result in data.
        const result = wrapped?.data?.results ? wrapped.data : wrapped;
        if (!result?.success || !Array.isArray(result.results)) throw fail('search_failed', result?.error || 'Web search returned no structured results.');
        return { success: true, status: result.results.length ? 'ok' : 'empty', query,
            results: result.results.slice(0, maxResults), warnings: result.warnings || [], coverage: 'Ranked search results, not an exhaustive web search' };
    }
}

/** Named, separately catalogued roots for private owner research. Not a campaign knowledge source. */
export class ReferenceLibraryCollection {
    constructor({ keeper, general }) { this.libraries = { keeper, general }; }
    select(name = 'keeper') {
        if (!Object.hasOwn(this.libraries, name)) throw fail('invalid_library', 'Choose the general or keeper library.');
        return this.libraries[name];
    }
    externalId(name, id) { return name === 'keeper' ? id : `${name}:${id}`; }
    wrap(name, result) {
        return { ...result, library: name,
            ...(result.document ? { document: { ...result.document, id: this.externalId(name, result.document.id), library: name } } : {}),
            ...(result.citation ? { citation: { ...result.citation, documentId: this.externalId(name, result.citation.documentId), library: name } } : {}) };
    }
    async acquire({ library = 'keeper', ...args }, signal) { return this.wrap(library, await this.select(library).acquire(args, signal)); }
    async index({ library = 'keeper', ...args }, signal) { return this.wrap(library, await this.select(library).index(args, signal)); }
    async read({ library, documentId, ...args }) {
        const parts = documentId.split(':');
        const name = parts.length === 2 ? parts[0] : library || 'keeper';
        if (parts.length > 2 || library && library !== name) throw fail('invalid_library', 'Document ID does not belong to the requested library.');
        return this.wrap(name, await this.select(name).read({ ...args, documentId: parts.length === 2 ? parts[1] : documentId }));
    }
    webSearch(args, signal) { return this.select('keeper').webSearch(args, signal); }
    async list({ library, limit = 40, ...args } = {}) {
        const names = library ? [library] : Object.keys(this.libraries);
        const items = [], gaps = [], libraries = []; let truncated = false;
        for (const name of names) {
            const service = this.select(name);
            try {
                const result = await service.list({ ...args, limit });
                items.push(...result.items.map(item => ({ ...item, library: name })));
                truncated ||= result.truncated;
                libraries.push({ library: name, status: result.status, sourceRoot: (await service.settings()).sourceRoot });
            } catch (error) { if (library) throw error; gaps.push({ library: name, reason: error.code || 'library_unavailable' }); }
        }
        return { success: libraries.length > 0, status: !libraries.length ? 'library_unavailable' : gaps.length ? 'partial' : items.length ? 'ok' : 'empty',
            items: items.slice(0, limit), libraries, gaps, truncated: truncated || items.length > limit,
            scope: 'Configured general and Keeper reference roots only; not the entire server share' };
    }
    async search({ library, limit = 6, ...args }) {
        const names = library ? [library] : Object.keys(this.libraries);
        const matches = [], gaps = [], libraries = [], editions = new Set(), continuities = new Set();
        let successes = 0, truncated = false;
        for (const name of names) {
            const service = this.select(name);
            try {
                const result = await service.search({ ...args, limit });
                libraries.push({ library: name, status: result.status });
                for (const label of result.availableFilters?.edition || []) editions.add(label);
                for (const label of result.availableFilters?.continuity || []) continuities.add(label);
                if (result.status === 'invalid_filter') continue;
                if (!result.success) { gaps.push({ library: name, reason: result.status }); continue; }
                successes++; truncated ||= result.truncated;
                matches.push(...result.matches.map(match => ({ ...match, library: name, documentId: this.externalId(name, match.documentId) })));
                gaps.push(...result.gaps.map(gap => ({ ...gap, library: name, documentId: this.externalId(name, gap.documentId) })));
            } catch (error) { if (library) throw error; gaps.push({ library: name, reason: error.code || 'library_unavailable' }); }
        }
        matches.sort((a,b) => b.score - a.score || a.documentId.localeCompare(b.documentId));
        const invalidFilter = !successes && libraries.some(l => l.status === 'invalid_filter');
        return { success: successes > 0, status: invalidFilter ? 'invalid_filter' : gaps.length ? 'partial' : matches.length ? 'ok' : 'empty',
            ...(invalidFilter ? { availableFilters: { edition: [...editions], continuity: [...continuities] }, error: 'No selected library recognizes the requested filter.' } : {}),
            matches: matches.slice(0, limit), libraries, gaps, truncated: truncated || matches.length > limit,
            scope: library || 'Both private owner reference catalogues; unindexed files are not searched' };
    }
}

export function getReferenceLibrary(system = {}) {
    return system.referenceLibrary ||= new ReferenceLibraryCollection({ general: new ReferenceLibrary({ configPath: 'config/general-reference-library.json' }), keeper: new ReferenceLibrary({ searchImpl: async query => {
        if (!system.braveSearch?.search) {
            const { BraveSearchAdapter } = require('../../cognitive/BraveSearchAdapter.cjs');
            system.braveSearch = new BraveSearchAdapter({ maxResults: 5 });
        }
        return system.braveSearch.search(query);
    } }) });
}

export function referenceLibraryTools(library, { authorized = false, signal, libraryScope } = {}) {
    const string = { type: 'string', minLength: 1, maxLength: 2000 };
    const definition = (description, properties, required, action, readOnly = true, scoped = true) => ({ description, readOnly,
        parameters: { type: 'object', properties: { ...properties, ...(!scoped ? {} : {
            library: { type: 'string', ...(libraryScope ? { const: libraryScope } : { enum: ['general', 'keeper'] }),
                description: 'general = Z:\\Library; keeper = Call of Cthulhu. Select for listing, indexing or filing. Omit for search across both catalogues; returned document IDs identify the library.' } }) }, required, additionalProperties: false },
        execute: async (args, context = {}) => {
            if (!(typeof authorized === 'function' ? authorized(context) : authorized)) return { success: false, status: 'access_denied', error: 'Reference library tools require authenticated owner authority.' };
            try { signal?.throwIfAborted();
                if (scoped && libraryScope && args.library && args.library !== libraryScope) throw fail('access_denied', 'This request is scoped to a different library.');
                return await action(scoped && libraryScope ? { ...args, library: libraryScope } : args); }
            catch (error) { return { success: false, status: error.name === 'AbortError' ? 'cancelled' : error.code || 'tool_failed', error: error.message }; }
        } });
    return {
        library_web_search: definition('Search the public web for reference candidates. Snippets are not evidence that a full source was read.', { query: string, maxResults: { type: 'integer', minimum: 1, maximum: 8 } }, ['query'], a => library.webSearch(a, signal), true, false),
        library_acquire: definition('Download a selected public HTML, text or PDF source to a configured library. Choose general for general books or keeper for game material (default). Verify bytes, extract pages and index it. No arbitrary output path; originals are preserved.',
            { url: string, title: string, edition: string, continuity: string }, ['url', 'title'], a => library.acquire(a, signal), false),
        library_index: definition('Read and index an existing file inside the configured library, without changing the original. relativePath is relative to the configured source folder.',
            { relativePath: string, edition: string, continuity: string, title: string }, ['relativePath'], a => library.index(a, signal), false),
        library_read: definition('Read a saved document by ID and PDF page index. Returns a hash-bound citation and extraction limitations.',
            { documentId: string, page: { type: 'integer', minimum: 1 }, maxChars: { type: 'integer', minimum: 100, maximum: 12000 } }, ['documentId'], a => library.read(a)),
        library_list: definition('List files and subfolders in configured general/keeper reference libraries. Copy both library and relativePath into library_index. Bounded, one directory at a time; omit library to discover both roots.',
            { relativePath: { type: 'string', maxLength: 2000 }, limit: { type: 'integer', minimum: 1, maximum: 80 } }, [], a => library.list(a)),
        library_search: definition('Search indexed general and Keeper references, including in a later conversation. Filter edition and continuity before matching. Private owner only; not available to public/NPC callers.',
            { query: string, edition: { ...string, description: 'Exact catalogue edition label, not a version range. Omit unless the user requested an edition.' },
                continuity: { ...string, description: 'Exact catalogue continuity label. Omit unless the user requested a continuity filter.' }, limit: { type: 'integer', minimum: 1, maximum: 12 } }, ['query'], a => library.search(a))
    };
}

export function registerReferenceLibraryTools(registry, system) {
    const definitions = referenceLibraryTools(getReferenceLibrary(system), { authorized: context => context.trustedActionAuthority === true && context.conversationActor?.owner === true && context.conversationActor?.private === true });
    for (const [name, definition] of Object.entries(definitions)) registry.registerTool({ name, ...definition });
}
