import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const REPOSITORY_URL = /https?:\/\/[^\s<>"'`]+/gi;
const FOLLOWUP = /\b(?:repo(?:sitory)?|github|code|read|look|feature|implement|reverse.engineer|tell me|access|what does it|what needs|can you see)\b/i;
const COMPARISON = /\b(?:compare|comparison|side.by.side|deep dive)\b/i;
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function parseGitHubRepositoryUrl(text = '') {
    for (const candidate of String(text).match(REPOSITORY_URL) || []) {
        let url;
        try { url = new URL(candidate.replace(/[.,!?;:)\]]+$/, '')); } catch { continue; }
        if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') continue;
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.length < 2) continue;
        const owner = parts[0];
        const repo = parts[1].replace(/\.git$/i, '');
        if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner) || !/^[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(repo)
            || repo.includes('..')) continue;
        return { owner, repo, fullName: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo}` };
    }
    return null;
}

function previousRepository(history = []) {
    for (const item of (Array.isArray(history) ? history : []).slice(-16).reverse()) {
        if (item?.bot || item?.isSelf || item?.role === 'assistant') continue;
        const found = parseGitHubRepositoryUrl(item?.content || item?.text || item?.message || '');
        if (found) return found;
    }
    return null;
}

export function resolveRepositoryTurn(message = '', history = []) {
    const direct = parseGitHubRepositoryUrl(message);
    if (direct) return direct;
    if (!FOLLOWUP.test(String(message)) && !COMPARISON.test(String(message))) return null;
    return previousRepository(history);
}

export function isRepositoryComparisonRequest(message = '') {
    return COMPARISON.test(String(message));
}

export function isRepositoryCapabilityQuestion(message = '') {
    const text = String(message);
    return /\b(?:can|could|do|are|how)\b.{0,85}\b(?:read|inspect|access|see)\b.{0,50}\b(?:repo(?:sitory|s)?|github|codebase)\b/i.test(text)
        || /\bgithub\b.{0,80}\b(?:look|read|inspect|access)\b/i.test(text);
}

export function isReaCapabilityQuestion(message = '') {
    const text = String(message);
    return /\b(?:reverse[ -]?engineer(?:ing)?|REA)\b/i.test(text)
        && /\b(?:anything|able|ability|access|implemented|tools?|how(?:'s| is)|capabilit(?:y|ies))\b/i.test(text);
}

export function reaCapabilityStatement(system) {
    if (system?.reverseEngineeringArbiter?.ready) {
        return 'My REA CLI is ready for local app directories, supported binaries, .NET assemblies, and saved captures. For a small JavaScript app with an existing test, I can edit a staged copy and verify it in isolated Docker. That does not mean every target is automatically repairable.';
    }
    return 'I have a REA integration, but its CLI is not ready in this runtime. A repository read does not prove that I inspected or changed a local app.';
}

async function boundedText(fetchImpl, url, { accept = 'application/vnd.github+json', limit = 2_000_000 } = {}) {
    const headers = { 'User-Agent': 'SOMA-repository-reader', Accept: accept };
    if (url.startsWith('https://api.github.com/') && process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
    if (Number(response.headers?.get?.('content-length') || 0) > limit) throw new Error('GitHub response exceeds read limit');
    const body = await response.text();
    if (body.length > limit) throw new Error('GitHub response exceeds read limit');
    return body;
}

function sourceChoices(tree, limit = 4) {
    const files = (tree || []).filter(item => item.type === 'blob' && item.size <= 40_000
        && !/(?:^|\/)(?:node_modules|dist|build|test|tests|__tests__)\//i.test(item.path)
        && !/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(item.path));
    const wanted = ['package.json', 'pyproject.toml', 'setup.py', 'src/cli.ts', 'src/main.ts', 'src/index.ts', 'src/index.js',
        'src/cli.js', 'src/main.js', 'index.ts', 'index.js', 'src/main.py', 'src/__init__.py', 'main.py'];
    const selected = wanted.map(name => files.find(item => item.path === name)).filter(Boolean);
    if (limit > 4) {
        for (const expression of [
            /^src\/cli\/.*Commands\.[cm]?[jt]s$/i,
            /^src\/composition\/.*\.[cm]?[jt]s$/i,
            /^src\/server\/.*\.[cm]?[jt]s$/i,
            /^src\/application\/.*\.[cm]?[jt]s$/i,
            /^src\/domain\/.*\.[cm]?[jt]s$/i,
            /^src\/process\/.*\.[cm]?[jt]s$/i,
            /^bridge\/.*\.(?:py|java|swift)$/i
        ]) {
            const item = files.find(file => expression.test(file.path));
            if (item && !selected.some(found => found.path === item.path)) selected.push(item);
        }
    }
    for (const item of files.filter(item => /^(?:src|lib)\/.*\.[cm]?[jt]sx?$/.test(item.path))) {
        if (selected.length >= limit) break;
        if (!selected.some(found => found.path === item.path)) selected.push(item);
    }
    for (const item of files.filter(item => /^(?:src|lib)\/.*\.py$/.test(item.path))) {
        if (selected.length >= limit) break;
        if (!selected.some(found => found.path === item.path)) selected.push(item);
    }
    // Monorepos commonly keep the actual implementation under packages/*/src.
    for (const item of files.filter(item => /(?:^|\/)src\/.*\.(?:[cm]?[jt]sx?|py)$/.test(item.path))
        .sort((a, b) => a.path.length - b.path.length)) {
        if (selected.length >= limit) break;
        if (!selected.some(found => found.path === item.path)) selected.push(item);
    }
    return selected.slice(0, limit);
}

export async function readGitHubRepository(repository, { fetchImpl = fetch,
    evidenceDir = path.join(process.cwd(), 'data', 'knowledge', 'evidence'), useCache = true, maxSourceFiles = 4 } = {}) {
    const repo = parseGitHubRepositoryUrl(typeof repository === 'string' ? repository : repository?.url);
    if (!repo?.owner || !repo?.repo) throw new Error('A public github.com owner/repository URL is required');
    const sourceLimit = Math.max(1, Math.min(12, Number(maxSourceFiles) || 4));
    const cacheKey = `${repo.fullName.toLowerCase()}:${sourceLimit}`;
    const cached = cache.get(cacheKey);
    if (useCache && cached && Date.now() - cached.at < CACHE_MS) return cached.value;
    const api = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
    const metadata = JSON.parse(await boundedText(fetchImpl, api));
    if (metadata.private || !metadata.default_branch) throw new Error('Repository is private or has no readable default branch');
    const commit = JSON.parse(await boundedText(fetchImpl, `${api}/commits/${encodeURIComponent(metadata.default_branch)}`));
    if (!/^[0-9a-f]{40}$/i.test(commit.sha || '')) throw new Error('GitHub returned no verifiable commit');
    const tree = JSON.parse(await boundedText(fetchImpl, `${api}/git/trees/${commit.sha}?recursive=1`, { limit: 4_000_000 }));
    if (!Array.isArray(tree.tree)) throw new Error('GitHub returned no repository tree');
    const readme = await boundedText(fetchImpl, `${api}/readme?ref=${commit.sha}`, { accept: 'application/vnd.github.raw+json', limit: 250_000 })
        .catch(() => '');
    const files = [];
    for (const item of sourceChoices(tree.tree, sourceLimit)) {
        const encoded = item.path.split('/').map(encodeURIComponent).join('/');
        const url = `https://raw.githubusercontent.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/${commit.sha}/${encoded}`;
        const content = await boundedText(fetchImpl, url, { accept: 'text/plain', limit: 50_000 }).catch(() => null);
        if (content === null) continue;
        files.push({ path: item.path, bytes: Buffer.byteLength(content), sha256: sha256(content),
            excerpt: content.slice(0, 1200), ...(item.path === 'package.json' ? { manifest: (() => {
                try { const parsed = JSON.parse(content); return { name: parsed.name, bin: parsed.bin, scripts: Object.keys(parsed.scripts || {}).slice(0, 12) }; }
                catch { return null; }
            })() } : {}) });
    }
    if (!readme && !files.length) throw new Error('GitHub provided no readable README or source files');
    const receiptId = `repo-read-${randomUUID()}`;
    const evidencePath = path.join(evidenceDir, `${receiptId}.json`);
    const receipt = { receiptId, repository: repo.fullName, url: repo.url, commitSha: commit.sha,
        defaultBranch: metadata.default_branch, description: metadata.description || '',
        readme: { read: Boolean(readme), bytes: Buffer.byteLength(readme), sha256: readme ? sha256(readme) : null,
            title: readme.match(/^#\s+(.+)$/m)?.[1]?.trim() || null, excerpt: readme.slice(0, 3000) },
        treeEntries: tree.tree.length, treeTruncated: Boolean(tree.truncated), files,
        architecturePaths: tree.tree.filter(item => item.type === 'blob'
            && /(?:^|\/)(?:src|packages|docs|bridge|mcp|native|scripts)\//i.test(item.path)
            && /(?:cli|server|tool|bridge|provider|analy|inspect|binary|network|contract|runtime)/i.test(item.path))
            .slice(0, 60).map(item => item.path),
        fetchedAt: new Date().toISOString() };
    await fs.mkdir(evidenceDir, { recursive: true });
    await fs.writeFile(evidencePath, JSON.stringify(receipt, null, 2));
    const value = { receipt, evidencePath };
    if (useCache) cache.set(cacheKey, { at: Date.now(), value });
    return value;
}

const SOMA_ARCHITECTURE_FILES = [
    'arbiters/ReverseEngineeringArbiter.js',
    'server/loaders/tools.js',
    'core/GitHubRepositoryReader.js',
    'core/InteractiveAgenticBridge.js',
    '.agents/skills/rea-reverse-engineering/SKILL.md'
];

export async function compareRepositoryArchitecture(repository, { fetchImpl, evidenceDir = path.join(process.cwd(), 'data', 'knowledge', 'evidence'),
    workspaceRoot = process.cwd(), useCache = true } = {}) {
    const { receipt: source, evidencePath: sourceReceiptPath } = await readGitHubRepository(repository,
        { fetchImpl, evidenceDir, useCache, maxSourceFiles: 12 });
    const localFiles = [];
    for (const relativePath of SOMA_ARCHITECTURE_FILES) {
        const content = await fs.readFile(path.join(workspaceRoot, relativePath), 'utf8').catch(() => null);
        if (content !== null) localFiles.push({ path: relativePath, bytes: Buffer.byteLength(content), sha256: sha256(content),
            markers: ['analyze-javascript-application', 'inspect-binary-layout', 'inspect-managed-artifact',
                'inspect-web-network-capture', 'shell: false', 'windowsHide: true', 'answerRepositoryTurn',
                'handleDiscordDirective', 'reverse_engineer_app', 'inspect_binary_layout',
                'inspect_managed_artifact', 'inspect_network_capture', 'inspect_wasm_artifact',
                'registerWasmCommands', 'registerFridaCommands'].filter(marker => content.includes(marker)) });
    }
    if (!localFiles.length) throw new Error('No SOMA architecture files were readable; comparison was not created');
    const local = name => localFiles.find(file => file.path === name);
    const readme = source.readme.excerpt.toLowerCase();
    const upstreamCli = source.files.find(file => file.path === 'src/cli.ts')?.excerpt || '';
    const upstreamMain = source.files.find(file => file.path === 'src/main.ts')?.excerpt || '';
    const upstreamManifest = source.files.find(file => file.path === 'package.json')?.manifest;
    const toolMarkers = local('server/loaders/tools.js')?.markers || [];
    const findings = [
        { topic: 'Architecture', finding: 'REA is a separate repository with its own CLI and tool surface; SOMA has a local REA adapter and tool registration.',
            evidence: [sourceReceiptPath, local('arbiters/ReverseEngineeringArbiter.js')?.path, local('server/loaders/tools.js')?.path].filter(Boolean) },
        { topic: 'Supported inspections', finding: `SOMA's checked adapter exposes ${[
            'analyze-javascript-application', 'inspect-binary-layout', 'inspect-managed-artifact',
            'inspect-web-network-capture'].filter(marker => local('arbiters/ReverseEngineeringArbiter.js')?.markers.includes(marker)).join(', ') || 'no verified REA command markers'}. The upstream README excerpt ${/binary|electron|javascript|network/.test(readme) ? 'describes broader inspection targets' : 'does not establish a broader capability from this bounded read'}.`,
            evidence: [sourceReceiptPath, local('arbiters/ReverseEngineeringArbiter.js')?.path].filter(Boolean) },
        { topic: 'Execution boundary', finding: local('arbiters/ReverseEngineeringArbiter.js')?.markers.includes('shell: false')
            ? 'SOMA invokes the local REA CLI without a shell; repository reading and local target inspection are separate operations.'
            : 'The checked files do not establish how the REA CLI is launched.',
            evidence: [local('arbiters/ReverseEngineeringArbiter.js')?.path, local('core/GitHubRepositoryReader.js')?.path].filter(Boolean) },
        { topic: 'Integration gap', finding: 'A GitHub source read establishes repository contents, but does not install REA, inspect another application, or prove that every upstream tool is registered in SOMA.',
            evidence: [sourceReceiptPath, ...localFiles.map(file => file.path)] }
    ];
    if (upstreamCli.includes('registerWasmCommands') && !toolMarkers.includes('inspect_wasm_artifact')) {
        findings.push({ topic: 'Capability coverage',
            finding: 'The checked upstream CLI imports WebAssembly commands; the checked SOMA tool registry has no inspect_wasm_artifact registration. This is a specific integration gap, not proof the whole REA capability is absent.',
            evidence: [sourceReceiptPath, local('server/loaders/tools.js')?.path].filter(Boolean) });
    }
    if (upstreamManifest?.bin?.rea && upstreamManifest?.bin?.['rea-agents']) {
        findings.push({ topic: 'Packaging', finding: 'The pinned package manifest exposes both rea and rea-agents executable names; SOMA resolves a locally installed REA CLI path before invoking it.',
            evidence: [sourceReceiptPath, local('arbiters/ReverseEngineeringArbiter.js')?.path].filter(Boolean) });
    }
    if (upstreamMain.includes('serveStdio') && local('arbiters/ReverseEngineeringArbiter.js')?.markers.includes('shell: false')) {
        findings.push({ topic: 'Transport', finding: 'The checked upstream entry point imports MCP stdio serving. SOMA’s checked adapter invokes individual CLI commands as child processes, so MCP tool coverage is not implied by installing the package.',
            evidence: [sourceReceiptPath, local('arbiters/ReverseEngineeringArbiter.js')?.path].filter(Boolean) });
    }
    const receiptId = `repo-comparison-${randomUUID()}`;
    const report = { receiptId, status: 'completed', repository: source.repository, commitSha: source.commitSha,
        sourceReceiptId: source.receiptId, sourceReceiptPath, scope: 'Pinned README, selected source files, upstream tree paths, and listed SOMA files',
        limits: 'This is a bounded source comparison, not a full clone or execution of the upstream repository.',
        upstreamFiles: source.files.map(({ path: filePath, sha256: hash }) => ({ path: filePath, sha256: hash })),
        upstreamArchitecturePaths: source.architecturePaths || [], localFiles, findings, completedAt: new Date().toISOString() };
    await fs.mkdir(evidenceDir, { recursive: true });
    const evidencePath = path.join(evidenceDir, `${receiptId}.json`);
    await fs.writeFile(evidencePath, JSON.stringify(report, null, 2));
    return { report, evidencePath };
}

export async function answerRepositoryTurn({ message, history = [], system, fetchImpl, evidenceDir, useCache } = {}) {
    const repo = resolveRepositoryTurn(message, history);
    if (!repo) return null;
    try {
        const { receipt, evidencePath } = await readGitHubRepository(repo, { fetchImpl, evidenceDir, useCache });
        const fileNames = receipt.files.map(file => `\`${file.path}\``).join(', ') || 'no source files';
        const about = receipt.description || receipt.readme.title || 'No repository description was provided.';
        const manifest = receipt.files.find(file => file.path === 'package.json')?.manifest;
        const rea = repo.fullName.toLowerCase() === 'morluto/rea'
            ? `\n${manifest?.bin?.rea && manifest?.bin?.['rea-agents'] ? 'The fetched package manifest exposes the `rea` and `rea-agents` CLI commands. ' : ''}${receipt.readme.read ? 'Its README describes analysis of JavaScript/Electron apps, native binaries, .NET assemblies, and network behavior. ' : ''}${reaCapabilityStatement(system)} The REA repository is the tool's source; analyzing a different app requires that app's local path or saved artifact.` : '';
        const response = `I read ${repo.fullName} on GitHub at commit ${receipt.commitSha.slice(0, 12)}. Its description says: ${about} I read ${receipt.readme.read ? 'README.md and ' : ''}${fileNames}. Saved read receipt: ${receipt.receiptId}.${rea}\nI have not cloned, executed, or edited this repository.`;
        return { handled: true, response, receiptId: receipt.receiptId, evidencePath, repository: repo.fullName };
    } catch (error) {
        return { handled: true, response: `I could not read ${repo.fullName} from GitHub: ${error.message}. I have no source receipt for this turn.`, error: error.message, repository: repo.fullName };
    }
}
