import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { redactText } from './RedactionUtils.js';
import { normalizeFilesystemEntry, readFilesystemEntries } from './FilesystemEntries.js';

const execFileAsync = promisify(execFile);
const TEXT = /\.(?:[cm]?js|jsx|tsx?|py|md|txt|html?|css|jsonl?|ya?ml|toml|ini|cfg|csv|tsv|xml|sql|sh|ps1|bat|c|cpp|h|rs|go|java|cs|log)$/i;
const SYSTEM = new Set(process.platform === 'win32'
    ? ['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information']
    : ['proc', 'sys', 'dev']);
const GENERATED = new Set(['node_modules', '.git', '.cache', '__pycache__', 'site-packages', '.venv', 'venv', 'appdata']);
const PRIVATE_DIRS = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.kube']);
const SECRET = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|[^\\/]*(?:credentials|private[-_]?key|auth[-_]?secret|sessions|password|cookie|api[-_]?keys?)[^\\/]*\.(?:json|txt|env|key|pem)|\.ssh|\.aws|\.azure|\.gnupg|\.kube)(?:[\\/]|$)|\.(?:pem|key|p12|pfx)$/i;
const MAX_BYTES = 1024 * 1024;
const key = filename => process.platform === 'win32' ? path.resolve(filename).toLowerCase() : path.resolve(filename);
const within = (root, filename) => { const rel = path.relative(key(root), key(filename)); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
const bounded = (value, fallback, maximum) => Math.max(1, Math.min(maximum, Math.floor(Number(value) || fallback)));

function decode(buffer) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
    if (buffer.subarray(0, 4096).includes(0)) return null;
    return buffer.toString('utf8');
}

/** Read-only host discovery. Roots come from the host; no shell text is model-generated.
 * Search cursors retain traversal position and are bound to the calling principal/chat.
 */
export class ComputerFileDiscovery {
    constructor({ roots = null, projectRoot = process.cwd(), home = os.homedir(), pageMs = 12000, maxFilesPerPage = 50000, clock = Date.now } = {}) {
        this.configuredRoots = roots;
        this.projectRoot = path.resolve(projectRoot);
        this.home = path.resolve(home);
        this.pageMs = pageMs;
        this.maxFilesPerPage = maxFilesPerPage;
        this.clock = clock;
        this.sessions = new Map();
        this.ready = null;
    }

    async listRoots() {
        this.ready ||= (async () => {
            let volumes = [];
            if (!this.configuredRoots && process.platform === 'win32') {
                try {
                    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
                        'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3 } | Select-Object -ExpandProperty DeviceID | ConvertTo-Json -Compress'],
                    { timeout: 4000, windowsHide: true, maxBuffer: 16000 });
                    const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
                    volumes = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean).map(drive => `${drive}\\`);
                } catch { volumes = [path.parse(this.home).root]; }
            } else if (!this.configuredRoots) volumes = ['/'];
            const candidates = this.configuredRoots || [this.projectRoot, ...['Desktop', 'Documents', 'Downloads'].map(d => path.join(this.home, d)), this.home, ...volumes];
            const roots = [];
            for (const candidate of candidates) {
                try {
                    const absolute = path.resolve(candidate), real = await fs.realpath(absolute);
                    if ((await fs.stat(real)).isDirectory() && !roots.some(r => key(r.real) === key(real))) roots.push({ path: absolute, real });
                } catch { /* Only mounted, readable directories become capabilities. */ }
            }
            return roots;
        })();
        const roots = await this.ready;
        return { success: true, roots: roots.map(r => r.path), scope: this.configuredRoots ? 'configured_roots' : 'local_computer',
            exclusions: { systemDirectories: [...SYSTEM], generatedDirectories: [...GENERATED], privateDirectories: [...PRIVATE_DIRS],
                content: 'Text files up to 1 MiB; credential contents, binary files, and document containers are excluded. Network drives are not automatically included.' } };
    }

    async _path(candidate, { content = false } = {}) {
        await this.listRoots();
        if (!path.isAbsolute(String(candidate || ''))) throw new Error('Computer path must be absolute. Use an observed absolute path.');
        const roots = await this.ready;
        const absolute = path.resolve(candidate);
        if (!roots.some(r => within(r.path, absolute))) throw new Error('Computer path is outside the host discovery roots.');
        const real = await fs.realpath(absolute);
        if (!roots.some(r => within(r.real, real))) throw new Error('Computer path escapes discovery roots through a link.');
        const parts = real.split(/[\\/]/).map(p => p.toLowerCase());
        if (parts.some(p => SYSTEM.has(p) || PRIVATE_DIRS.has(p)) || content && SECRET.test(real)) throw new Error('Sensitive or system content is excluded from computer discovery.');
        return real;
    }

    async list({ directory, maxResults = 100 }) {
        const real = await this._path(directory);
        const entries = await readFilesystemEntries(real);
        const files = entries.filter(e => !e.isSymbolicLink() && !PRIVATE_DIRS.has(e.name.toLowerCase()))
            .map(e => ({ name: e.name, path: path.join(real, e.name), type: e.isDirectory() ? 'dir' : 'file' }));
        const cap = bounded(maxResults, 100, 200);
        return { success: true, path: real, files: files.slice(0, cap), status: files.length > cap ? 'partial' : files.length ? 'ok' : 'empty', truncated: files.length > cap };
    }

    async read({ path: filename, startLine = 1, maxLines = 120 }, { signal } = {}) {
        const real = await this._path(filename, { content: true });
        const stat = await fs.stat(real);
        if (!stat.isFile() || !TEXT.test(real) || stat.size > MAX_BYTES) throw new Error('Computer reads support text files up to 1 MiB.');
        const buffer = await fs.readFile(real, { signal });
        const text = decode(buffer);
        if (text === null) throw new Error('Binary content is excluded from text reads.');
        const lines = text.split(/\r?\n/), first = bounded(startLine, 1, Number.MAX_SAFE_INTEGER), cap = bounded(maxLines, 120, 300);
        if (first > lines.length) throw new Error('Invalid line range.');
        const last = Math.min(lines.length, first + cap - 1);
        return { success: true, path: real, startLine: first, endLine: last, totalLines: lines.length,
            content: redactText(lines.slice(first - 1, last).join('\n')).slice(0, 16000),
            truncated: first > 1 || last < lines.length || lines.slice(first - 1, last).join('\n').length > 16000,
            sha256: createHash('sha256').update(buffer).digest('hex') };
    }

    async search(args = {}, { ownerId, signal } = {}) {
        if (!ownerId) throw new Error('Authenticated owner discovery context is required.');
        signal?.throwIfAborted();
        const rootInfo = await this.listRoots();
        const now = this.clock();
        for (const [id, s] of this.sessions) if (!s.busy && now - s.updatedAt > 30 * 60_000) this.sessions.delete(id);
        let session;
        if (args.cursor) {
            session = this.sessions.get(args.cursor);
            if (!session || session.ownerId !== ownerId) throw new Error('Search cursor is expired or belongs to a different conversation.');
            if (args.query && args.query !== session.query || args.mode && args.mode !== session.mode || args.root && key(args.root) !== session.requestedRoot) throw new Error('Search cursor arguments do not match the original search.');
        } else {
            const query = String(args.query || args.namePattern || '').trim();
            if (!query || query.length > 200 || query === '*') throw new Error('A specific search phrase of 1–200 characters is required.');
            const mode = args.mode || 'both';
            if (!['name', 'content', 'both'].includes(mode)) throw new Error('Search mode must be name, content, or both.');
            const roots = args.root ? [await this._path(args.root)] : rootInfo.roots;
            session = { id: randomUUID(), ownerId, query, mode, requestedRoot: args.root ? key(args.root) : null,
                roots, queue: [...roots], current: null, visited: new Set(), includeGenerated: args.includeGenerated === true,
                scannedFiles: 0, scannedDirectories: 0, readFiles: 0, pages: 0, errors: [],
                skipped: { directories: 0, links: 0, binary: 0, oversized: 0, protectedContent: 0, unreadable: 0 }, updatedAt: now };
            while (this.sessions.size >= 32) {
                const oldest = [...this.sessions].find(([, s]) => !s.busy);
                if (!oldest) throw new Error('Computer search capacity is busy.');
                this.sessions.delete(oldest[0]);
            }
            this.sessions.set(session.id, session);
        }
        if (session.busy) throw new Error('This computer search is already running.');
        session.busy = true;
        const matches = [], needle = session.query.toLowerCase(), started = this.clock(), initialFiles = session.scannedFiles;
        const limit = bounded(args.maxResults, 30, 100);
        let reason = 'scope_exhausted';
        try {
            while (session.current || session.queue.length) {
                signal?.throwIfAborted();
                if (matches.length >= limit) { reason = 'result_limit'; break; }
                if (this.clock() - started >= this.pageMs || session.scannedFiles - initialFiles >= this.maxFilesPerPage) { reason = 'page_budget'; break; }
                if (!session.current) {
                    const directory = session.queue.shift();
                    try {
                        const real = await this._path(directory);
                        if (session.visited.has(key(real))) continue;
                        session.visited.add(key(real));
                        session.current = { directory: real, entries: await fs.readdir(real, { withFileTypes: true }), index: 0 };
                        session.scannedDirectories++;
                    } catch (error) { session.skipped.unreadable++; if (session.errors.length < 10) session.errors.push({ path: directory, code: error.code || 'access_denied' }); continue; }
                }
                const frame = session.current;
                if (frame.index >= frame.entries.length) { session.current = null; continue; }
                const entry = await normalizeFilesystemEntry(frame.directory, frame.entries[frame.index++]);
                const filename = path.join(frame.directory, entry.name), lower = entry.name.toLowerCase();
                if (entry.isSymbolicLink()) { session.skipped.links++; continue; }
                if (entry.isDirectory()) {
                    if (SYSTEM.has(lower) || PRIVATE_DIRS.has(lower) || !session.includeGenerated && GENERATED.has(lower)) { session.skipped.directories++; continue; }
                    session.queue.push(filename);
                    continue;
                }
                if (!entry.isFile()) continue;
                session.scannedFiles++;
                const nameMatch = session.mode !== 'content' && (lower.includes(needle) || /[\\/]/.test(needle) && filename.replace(/\\/g, '/').toLowerCase().includes(needle.replace(/\\/g, '/')));
                if (nameMatch) matches.push({ path: filename, matchType: 'filename' });
                if (session.mode === 'name' || nameMatch) continue;
                if (SECRET.test(filename)) { session.skipped.protectedContent++; continue; }
                if (!TEXT.test(filename)) { session.skipped.binary++; continue; }
                try {
                    const real = await this._path(filename, { content: true });
                    if ((await fs.stat(real)).size > MAX_BYTES) { session.skipped.oversized++; continue; }
                    const content = decode(await fs.readFile(real, { signal }));
                    if (content === null) { session.skipped.binary++; continue; }
                    session.readFiles++;
                    const lines = content.split(/\r?\n/), index = lines.findIndex(line => line.toLowerCase().includes(needle));
                    if (index >= 0) matches.push({ path: filename, matchType: 'content', line: index + 1, excerpt: redactText(lines[index].trim()).slice(0, 240) });
                } catch (error) {
                    if (signal?.aborted) { frame.index--; throw error; }
                    session.skipped.unreadable++;
                    if (session.errors.length < 10) session.errors.push({ path: filename, code: error.code || 'read_failed' });
                }
            }
            const pending = Boolean(session.current || session.queue.length);
            session.pages++; session.updatedAt = this.clock();
            if (!pending) this.sessions.delete(session.id);
            const incomplete = pending || session.skipped.unreadable > 0;
            matches.sort((a, b) => Number(b.matchType === 'filename') - Number(a.matchType === 'filename'));
            return { success: true, status: incomplete ? 'partial' : matches.length ? 'ok' : 'empty', query: session.query, mode: session.mode,
                matches, results: matches.map(m => m.path), count: matches.length, cursor: pending ? session.id : null, stopReason: reason,
                coverage: { roots: session.roots, complete: !incomplete, pendingDirectories: session.queue.length + (session.current ? 1 : 0),
                    scannedFiles: session.scannedFiles, scannedDirectories: session.scannedDirectories, contentFilesRead: session.readFiles, pages: session.pages },
                skipped: { ...session.skipped }, errors: [...session.errors], exclusions: rootInfo.exclusions,
                nextStep: pending ? 'Continue this search with its cursor to inspect the remaining locations.' : null };
        } finally { session.busy = false; session.updatedAt = this.clock(); }
    }
}

export function getComputerFileDiscovery(system) {
    return system.computerFileDiscovery ||= new ComputerFileDiscovery();
}
