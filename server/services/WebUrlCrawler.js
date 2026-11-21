/**
 * server/services/WebUrlCrawler.js
 *
 * Deterministic Web & GitHub Repository Pre-Fetch Service for SOMA.
 * Auto-detects URLs (including GitHub repos, blobs, and general webpages) in user prompts,
 * crawls the live contents, file trees, and READMEs, and injects them directly into
 * SOMA's sensory context before the model generates a response.
 *
 * Prevents "naked LLM" refusals ("I don't have direct access to repositories") and
 * hallucinated claims ("I have cloned the repo") across Discord, Web, and Terminal.
 */

export class WebUrlCrawler {
    static sanitizeUrl(rawUrl = '') {
        return String(rawUrl || '')
            .trim()
            .replace(/[.,;!?)"'>\]]+$/, '')
            .replace(/\.git$/i, '');
    }

    /**
     * Crawls a single GitHub repository using GitHub REST API with raw/Jina fallbacks.
     */
    static async fetchGithubRepo(owner, repo) {
        console.log(`[WebUrlCrawler] 🐙 Pre-fetching GitHub repository: ${owner}/${repo}...`);
        
        const headers = {
            'User-Agent': 'SOMA-Cognitive-OS/2.0',
            'Accept': 'application/vnd.github+json'
        };

        let repoInfo = null;
        let fileList = [];
        let readmeText = '';

        try {
            const [repoRes, treeRes, readmeRes] = await Promise.all([
                fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers, signal: AbortSignal.timeout(8000) }).catch(() => null),
                fetch(`https://api.github.com/repos/${owner}/${repo}/contents`, { headers, signal: AbortSignal.timeout(8000) }).catch(() => null),
                fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
                    headers: { ...headers, 'Accept': 'application/vnd.github.raw+json' },
                    signal: AbortSignal.timeout(8000)
                }).catch(() => null)
            ]);

            if (repoRes && repoRes.ok) {
                repoInfo = await repoRes.json();
            }

            if (treeRes && treeRes.ok) {
                const contents = await treeRes.json();
                if (Array.isArray(contents)) {
                    fileList = contents.map(item => `${item.type === 'dir' ? '📁' : '📄'} ${item.name}`);
                }
            }

            if (readmeRes && readmeRes.ok) {
                readmeText = await readmeRes.text();
            }
        } catch (err) {
            console.warn(`[WebUrlCrawler] GitHub REST API warning for ${owner}/${repo}: ${err.message}`);
        }

        // Fallback 1: If README was not retrieved via API (e.g. rate limit), fetch raw
        if (!readmeText) {
            const defaultBranch = repoInfo?.default_branch || 'main';
            for (const branch of [defaultBranch, 'master', 'main']) {
                try {
                    const rawRes = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/README.md`, {
                        signal: AbortSignal.timeout(6000)
                    });
                    if (rawRes && rawRes.ok) {
                        readmeText = await rawRes.text();
                        break;
                    }
                } catch {}
            }
        }

        // Fallback 2: Jina Reader if GitHub completely blocked
        if (!readmeText && !repoInfo) {
            try {
                const jinaRes = await fetch(`https://r.jina.ai/https://github.com/${owner}/${repo}`, {
                    headers: { 'Accept': 'text/plain', 'X-Return-Format': 'markdown' },
                    signal: AbortSignal.timeout(10000)
                });
                if (jinaRes && jinaRes.ok) {
                    const md = await jinaRes.text();
                    return `=== LIVE GITHUB REPOSITORY DATA: ${owner}/${repo} ===\n${md.slice(0, 8000)}`;
                }
            } catch {}
        }

        const description = repoInfo?.description || 'No description provided.';
        const stars = repoInfo?.stargazers_count ?? 0;
        const language = repoInfo?.language || 'Various / Polyglot';
        const filesStr = fileList.length ? fileList.join('\n') : '(Root directory file tree could not be retrieved)';
        const readmeTruncated = readmeText ? readmeText.slice(0, 8000) : '(No README.md content found)';

        return [
            `=== LIVE GITHUB REPOSITORY DATA: ${owner}/${repo} ===`,
            `Description: ${description}`,
            `Primary Language: ${language} | Stars: ${stars}`,
            `Root Directory Files:\n${filesStr}`,
            ``,
            `README.md:\n${readmeTruncated}`,
            `====================================================`
        ].join('\n');
    }

    /**
     * Crawls a specific GitHub file blob.
     */
    static async fetchGithubBlob(cleanUrl) {
        try {
            const rawGhUrl = cleanUrl.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/');
            console.log(`[WebUrlCrawler] 📄 Pre-fetching GitHub source file: ${rawGhUrl}...`);
            const res = await fetch(rawGhUrl, { signal: AbortSignal.timeout(10000) });
            if (res && res.ok) {
                const code = await res.text();
                return `=== LIVE GITHUB FILE CONTENT: ${cleanUrl} ===\n${code.slice(0, 8000)}\n===========================================`;
            }
        } catch (err) {
            console.warn(`[WebUrlCrawler] Failed fetching GitHub file ${cleanUrl}: ${err.message}`);
        }
        return null;
    }

    /**
     * Crawls generic webpages using Jina Reader (with direct HTML text fallback).
     */
    static async fetchGenericWebpage(cleanUrl) {
        console.log(`[WebUrlCrawler] 🌐 Pre-fetching webpage: ${cleanUrl}...`);
        try {
            const jinaRes = await fetch(`https://r.jina.ai/${cleanUrl}`, {
                headers: { 'Accept': 'text/plain', 'X-Return-Format': 'markdown', 'X-Timeout': '10' },
                signal: AbortSignal.timeout(12000)
            });
            if (jinaRes && jinaRes.ok) {
                const md = await jinaRes.text();
                return `=== LIVE WEBPAGE CONTENT (${cleanUrl}) ===\n${md.slice(0, 7000)}\n===========================================`;
            }
        } catch (err) {
            console.warn(`[WebUrlCrawler] Jina fetch failed for ${cleanUrl}: ${err.message}`);
        }

        // Direct fetch fallback
        try {
            const directRes = await fetch(cleanUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
                signal: AbortSignal.timeout(8000)
            });
            if (directRes && directRes.ok) {
                const text = await directRes.text();
                const plain = text.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
                    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
                    .replace(/<[^>]+>/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                return `=== LIVE WEBPAGE TEXT (${cleanUrl}) ===\n${plain.slice(0, 5000)}\n===========================================`;
            }
        } catch {}

        return null;
    }

    /**
     * Auto-detects all URLs in query, crawls up to 2 targets in parallel, and returns formatted context.
     * Also detects direct natural language requests to inspect SOMA's own repository (unimaginative-artist/SOMA).
     */
    static async autoFetchUrlsInQuery(query = '') {
        const text = String(query || '').trim();
        let urlMatches = text.match(/https?:\/\/[^\s)>\]"']+/gi) || [];

        // If no explicit URL, check if the user is asking SOMA to inspect her own repo / codebase
        const asksSelfRepo = /\b(?:look\s+at|check|inspect|audit|read|view|examine|see)\s+(?:your|own|the\s+soma)\s+(?:repo|repository|codebase|github)\b/i.test(text)
            || /\b(?:what(?:'s|\s+is)\s+in\s+)?(?:your|own)\s+(?:repo|repository|codebase)\b/i.test(text);

        if (urlMatches.length === 0 && asksSelfRepo) {
            urlMatches = ['https://github.com/unimaginative-artist/SOMA'];
        }

        if (urlMatches.length === 0) return '';

        const fetchedBlocks = [];

        for (const rawUrl of urlMatches.slice(0, 2)) {
            const clean = this.sanitizeUrl(rawUrl);

            // Case 1: GitHub Repo Root (e.g. https://github.com/morluto/rea)
            const ghRepoMatch = clean.match(/^https?:\/\/github\.com\/([^\/]+)\/([^\/]+)\/?$/i);
            if (ghRepoMatch) {
                const [, owner, repo] = ghRepoMatch;
                const repoData = await this.fetchGithubRepo(owner, repo);
                if (repoData) fetchedBlocks.push(repoData);
                continue;
            }

            // Case 2: GitHub File Blob
            if (clean.includes('github.com') && clean.includes('/blob/')) {
                const blobData = await this.fetchGithubBlob(clean);
                if (blobData) fetchedBlocks.push(blobData);
                continue;
            }

            // Case 3: Other Webpage
            const pageData = await this.fetchGenericWebpage(clean);
            if (pageData) fetchedBlocks.push(pageData);
        }

        if (fetchedBlocks.length === 0) return '';

        const localWorkspaceNote = asksSelfRepo ? [
            ``,
            `=== LOCAL SOMA WORKSPACE REPOSITORY ===`,
            `Local Root: ${process.cwd()}`,
            `Status: Live host execution. You have direct access to local arbiters, server services, models, and scripts.`,
            `=======================================`
        ].join('\n') : '';

        return [
            `[LIVE REPOSITORY & WEB DATA — PRE-FETCHED FOR SOMA]`,
            fetchedBlocks.join('\n\n'),
            localWorkspaceNote,
            ``,
            `[DIRECTIVE FOR SOMA]: The user provided these links or asked to inspect your repository. You HAVE direct, verified access to the repository/website contents above. Analyze and discuss the real code, features, file trees, and implementation details. NEVER claim you cannot access repositories, that you lack tools, or that you cannot look at links.`,
            `[/LIVE REPOSITORY & WEB DATA — PRE-FETCHED FOR SOMA]`
        ].filter(Boolean).join('\n');
    }
}

export default WebUrlCrawler;
