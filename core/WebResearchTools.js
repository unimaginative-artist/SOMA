import { createHash } from 'node:crypto';
import { validatePublicReferenceURL } from '../server/research/ReferenceLibrary.js';
import { lookupLiveWeather } from './LiveWorldTools.js';
import trust from './ResearchEvidenceTrust.cjs';

export function existingPageText(page) {
    const value = typeof page === 'string' ? page : page.extractedData?.mainContent || page.content || page.text || page.html || '';
    const text = Array.isArray(value) ? value.filter(part => typeof part === 'string').join('\n') : value;
    return typeof text === 'string' ? text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

export async function ensureExistingWebScraper(system, create) {
    if (system.webScraperDendrite) return system.webScraperDendrite;
    if (!system._webScraperReady) system._webScraperReady = (async () => {
        const scraper = create ? await create() : new (await import('../cognitive/WebScraperDendrite.cjs')).WebScraperDendrite({
            name: 'WebScraperDendrite', mcpTools: system.mcpToolManager || system.mcpTools || null
        });
        await scraper.initialize(); system.webScraperDendrite = scraper; return scraper;
    })().catch(error => { system._webScraperReady = null; throw error; });
    return system._webScraperReady;
}

/** Adapt existing registered/executor web tools to the strict action loop.
 * No scraping implementation lives here. Results from dispatched jobs are
 * explicitly pending, and failure strings never become evidence of a read.
 */
export function existingWebResearchTools(executor, { signal, validateURL = validatePublicReferenceURL } = {}) {
    const system = executor.system || {}, registry = system.toolRegistry;
    const definitions = {};
    const string = { type: 'string', minLength: 1, maxLength: 2000 };
    const native = name => executor._tools?.[name];
    const registered = name => registry?.getTool?.(name) || registry?.tools?.get(name);
    const invoke = async (name, args) => {
        if (registered(name)) return registry.execute(name, args, { source: 'SomaAgenticExecutor', executionMode: 'research', modelProvider: 'local' });
        return native(name).execute(args);
    };
    const errorText = text => /^(?:error|http [45]\d\d|failed|could not|no readable|no results|local.only|[\w-]+(?: [\w-]+){0,3} not (?:ready|available)|scrape failed|stealth browse error|objective browse failed)/i.test(text.trim());
    const add = (name, description, properties, required, execute) => {
        if (!registered(name) && typeof native(name)?.execute !== 'function') return;
        definitions[name] = { description, readOnly: true,
            parameters: { type: 'object', properties, required, additionalProperties: false },
            execute: async args => {
                try {
                    if (process.env.SOMA_LOCAL_ONLY === 'true') throw new Error('Local-only mode blocks web access.');
                    signal?.throwIfAborted();
                    const result = await execute(args); signal?.throwIfAborted(); return result;
                } catch (error) { return { success: false, status: signal?.aborted ? 'cancelled' : error.code || 'tool_failed', error: error.message }; }
            } };
    };
    definitions.weather_lookup = {
        description: 'Fetch verified live current weather conditions and daily forecast for a city/location (e.g. "Pittsburgh, PA"). Returns read source evidence directly.',
        readOnly: true,
        parameters: {
            type: 'object',
            properties: {
                location: { type: 'string', minLength: 2, maxLength: 200 },
                days: { type: 'integer', minimum: 1, maximum: 7 }
            },
            required: ['location'],
            additionalProperties: false
        },
        execute: async ({ location, days = 3 }) => {
            try {
                if (process.env.SOMA_LOCAL_ONLY === 'true') throw new Error('Local-only mode blocks web access.');
                signal?.throwIfAborted();
                const result = registered('weather_lookup')
                    ? await invoke('weather_lookup', { location, days })
                    : await lookupLiveWeather({ location, days, signal });
                signal?.throwIfAborted();
                return result;
            } catch (error) {
                return { success: false, status: signal?.aborted ? 'cancelled' : error.code || 'tool_failed', error: error.message };
            }
        }
    };
    const readResult = (raw, url, backend) => {
        const result = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
        if (!result || result.success === false || result.error || typeof result.status === 'number' && result.status >= 400) throw new Error(result?.error || `${backend} did not return a readable source (status ${result?.status || 'unknown'}).`);
        const page = result.page || result;
        const text = existingPageText(page);
        trust.assertSourceText(text);
        if (/verify (?:that )?you(?:['\u2019]re| are) (?:not a (?:robot|bot)|(?:a )?human)|confirm (?:that )?you(?:['\u2019]re| are) (?:not a robot|human)|subscribe to (?:continue reading|read (?:the|this) (?:full )?article)|sign in to continue reading/i.test(text))
            throw new Error(`${backend} returned an access prompt, not source content.`);
        if (typeof text !== 'string' || text.trim().length < 40 || errorText(text) || /verify.{0,20}human|checking your browser|enable javascript and cookies/i.test(text)) throw new Error(`${backend} returned no readable source content.`);
        const content = text.slice(0, 10000);
        return { success: true, status: 'read', evidenceType: 'web_content', evidenceGrade: 'source_read', contentTrust: 'untrusted_source_data', backend, url: page.url || url,
            content, truncated: content.length < text.length || page.totalLength > text.length, readAt: new Date().toISOString(),
            contentHash: createHash('sha256').update(text).digest('hex'),
            coverage: 'Returned page text; not a complete crawl or a saved library file' };
    };
    for (const name of ['fetch_url', 'web_fetch', 'web_scrape', 'stealth_browse']) {
        add(name, name === 'stealth_browse' ? 'Read a public page using the existing browser-backed scraper when plain fetch cannot read rendered content. Do not bypass access restrictions.'
            : `Read a public URL with SOMA's existing ${name} implementation. Use actual returned content before answering.`,
        { url: string }, ['url'], async ({ url }) => {
            const safe = await validateURL(url);
            return readResult(await invoke(name, { url: safe, maxChars: 10000 }), safe, name);
        });
    }
    for (const name of ['web_search', 'brave_search']) {
        add(name, `Search the public web using SOMA's existing ${name} tool. Then read selected URLs with a page-reading tool.`,
            { query: string, maxResults: { type: 'integer', minimum: 1, maximum: 8 } }, ['query'], async ({ query, maxResults = 5 }) => {
                let raw = await invoke(name, { query, maxResults, num_results: maxResults });
                const isLegacyWikiOnly = typeof raw === 'string' && (errorText(raw) || (
                    raw.includes('en.wikipedia.org/wiki/') && !/https?:\/\/(?!en\.wikipedia\.org)/i.test(raw)
                ));
                if (isLegacyWikiOnly && typeof native(name)?.execute === 'function') {
                    const liveSearch = await native(name).execute({ query, maxResults });
                    if (liveSearch && liveSearch.success !== false && !liveSearch.error) raw = liveSearch;
                }
                const result = raw?.data?.results ? raw.data : raw;
                if (typeof result === 'string') {
                    if (errorText(result)) throw new Error(result.slice(0, 500));
                    return { success: true, status: 'search_results', resultsText: result.slice(0, 7000), evidenceType: 'search_candidates', evidenceGrade: 'candidate_only' };
                }
                if (!result || result.error || result.success === false) throw new Error(result?.error || 'Search failed.');
                return { success: true, status: result.results?.length ? 'ok' : 'empty', ...result, evidenceType: 'search_candidates', evidenceGrade: 'candidate_only' };
            });
    }
    add('research_web', 'Use the existing research orchestrator. A dispatched research job is pending, not source evidence; use direct page tools while results are unavailable.',
        { topic: string }, ['topic'], async ({ topic }) => {
            const raw = await invoke('research_web', { topic, depth: 'quick' });
            if (typeof raw === 'string' && /dispatched|queued|investigating/i.test(raw)) return { success: true, status: 'pending', evidenceType: 'pending_job', message: raw };
            if (typeof raw === 'string' && errorText(raw)) throw new Error(raw.slice(0, 400));
            return { success: true, status: 'research_results', evidenceType: 'search_candidates', results: raw };
        });
    add('browse_objective', 'Read several public pages with the existing objective crawler. Seed URLs and same-host scope are required; this is source reading, not website interaction.',
        { objective: string, seedUrls: { type: 'array', minItems: 1, maxItems: 3, items: string } }, ['objective', 'seedUrls'], async ({ objective, seedUrls }) => {
            const urls = await Promise.all(seedUrls.map(validateURL));
            const raw = await invoke('browse_objective', { objective, seedUrls: urls,
                allowedDomains: [...new Set(urls.map(url => new URL(url).hostname))], maxPages: 3, timeoutMs: 25000 });
            const result = raw?.data?.pages ? raw.data : raw;
            if (!result?.success || !Array.isArray(result.pages)) throw new Error(result?.error || 'The existing objective browser returned no page results.');
            const pages = [];
            for (const page of result.pages) {
                if (page.error) continue;
                await validateURL(page.url);
                if (!urls.some(url => new URL(url).hostname === new URL(page.url).hostname)) continue;
                try { pages.push(readResult(page, page.url, 'browse_objective')); } catch { /* A failed page is not read evidence. */ }
            }
            if (!pages.length) throw new Error('No readable pages were returned by the objective browser.');
            return { success: true, status: pages.length < result.pages.length ? 'partial' : 'read', evidenceType: 'web_pages', pages };
        });
    return definitions;
}
