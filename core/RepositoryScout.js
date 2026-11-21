import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readGitHubRepository } from './GitHubRepositoryReader.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TOPICS = [
    { id: 'agent-evaluation', query: 'agent evaluation framework language:TypeScript archived:false', component: 'RSI verification and holdout tests' },
    { id: 'durable-workflows', query: 'durable agent workflow language:TypeScript archived:false', component: 'goal execution and receipt lifecycle' },
    { id: 'memory-retrieval', query: 'agent memory retrieval language:TypeScript archived:false', component: 'memory and evidence retrieval' },
    { id: 'research-backtesting', query: 'backtesting framework language:Python archived:false', component: 'research and paper strategy validation' },
];

async function readState(file) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) {
        if (error.code === 'ENOENT') return { runs: [], nextTopic: 0, nextDue: null };
        throw error;
    }
}

async function saveState(file, state) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(state, null, 2));
    await fs.rename(temporary, file);
}

export class RepositoryScout {
    constructor({ fetchImpl = fetch, reader = readGitHubRepository,
        stateFile = path.join(process.cwd(), 'data', 'repository-scout', 'ledger.json'),
        evidenceDir = path.join(process.cwd(), 'data', 'knowledge', 'evidence'),
        intervalMs = DAY_MS, now = () => Date.now() } = {}) {
        this.fetchImpl = fetchImpl;
        this.reader = reader;
        this.stateFile = stateFile;
        this.evidenceDir = evidenceDir;
        this.intervalMs = intervalMs;
        this.now = now;
        this.inFlight = null;
        this.timer = null;
        this.state = null;
    }

    async initialize({ schedule = true } = {}) {
        this.state = await readState(this.stateFile);
        if (schedule) this.schedule();
        return this;
    }

    status() {
        return { active: Boolean(this.timer), running: Boolean(this.inFlight),
            nextDue: this.state?.nextDue || null,
            lastRun: this.state?.runs?.at(-1) || null,
            runCount: this.state?.runs?.length || 0 };
    }

    schedule() {
        if (this.timer) clearTimeout(this.timer);
        const due = Date.parse(this.state?.nextDue || '') || this.now();
        this.timer = setTimeout(async () => {
            this.timer = null;
            try { await this.run(); }
            catch (error) { console.warn(`[RepositoryScout] ${error.message}`); }
            this.schedule();
        }, Math.max(1000, due - this.now()));
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    async run() {
        if (this.inFlight) return this.inFlight;
        this.inFlight = this._run();
        try { return await this.inFlight; }
        finally { this.inFlight = null; }
    }

    async _run() {
        if (!this.state) this.state = await readState(this.stateFile);
        const topic = TOPICS[this.state.nextTopic % TOPICS.length];
        const run = { id: `repository-scout-${randomUUID()}`, startedAt: new Date(this.now()).toISOString(),
            topic: topic.id, query: topic.query, status: 'failed', searchResults: [], repository: null,
            readReceiptId: null, evidencePath: null, finding: null, error: null };
        try {
            const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(topic.query)}&sort=updated&order=desc&per_page=10`;
            const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'SOMA-RepositoryScout/1.0' };
            if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
            const response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
            if (!response.ok) {
                const error = new Error(`GitHub search HTTP ${response.status}`);
                const retryAfter = Number(response.headers?.get('retry-after'));
                const rateReset = Number(response.headers?.get('x-ratelimit-reset'));
                if (retryAfter > 0) error.retryAt = this.now() + retryAfter * 1000;
                else if (response.headers?.get('x-ratelimit-remaining') === '0' && rateReset > 0) error.retryAt = rateReset * 1000;
                throw error;
            }
            const body = await response.text();
            if (body.length > 300_000) throw new Error('GitHub search response exceeds read limit');
            const results = JSON.parse(body).items;
            if (!Array.isArray(results)) throw new Error('GitHub search returned no result list');
            const prior = new Set(this.state.runs.filter(item => item.status === 'read')
                .map(item => item.repository?.toLowerCase()).filter(Boolean));
            const choices = results.filter(item => item?.full_name && item?.html_url && !item.archived && !item.disabled && !item.private);
            run.searchResults = choices.slice(0, 10).map(item => ({ repository: item.full_name, url: item.html_url }));
            const selected = choices.find(item => !prior.has(item.full_name.toLowerCase()));
            if (!selected) {
                run.status = 'no_new_candidate';
            } else {
                run.repository = selected.full_name;
                const { receipt, evidencePath } = await this.reader(selected.html_url, { fetchImpl: this.fetchImpl, evidenceDir: this.evidenceDir, useCache: false });
                if (!receipt?.commitSha || !receipt.files?.some(file => /\.(?:[cm]?[jt]sx?|py)$/.test(file.path))) {
                    throw new Error('No commit-pinned implementation source in read receipt');
                }
                run.readReceiptId = receipt.receiptId;
                run.evidencePath = evidencePath;
                run.status = 'read';
                run.finding = { status: 'research_lead', relevantComponent: topic.component,
                    hypothesis: `Inspect ${receipt.repository} for techniques relevant to ${topic.component}.`,
                    observedDescription: receipt.description || '',
                    observedFiles: (receipt.files || []).map(file => file.path),
                    nextVerification: 'Compare one specific technique with SOMA code, then test it in isolation before any adoption.',
                    adoption: 'none' };
            }
        } catch (error) {
            run.error = error.message;
            if (error.retryAt) run.retryAt = new Date(Math.max(this.now() + 60_000, error.retryAt)).toISOString();
        }
        run.finishedAt = new Date(this.now()).toISOString();
        this.state.runs = [...this.state.runs, run].slice(-100);
        if (run.status !== 'failed') this.state.nextTopic = (this.state.nextTopic + 1) % TOPICS.length;
        this.state.nextDue = run.retryAt || new Date(this.now() + (run.status === 'failed' ? 60 * 60 * 1000 : this.intervalMs)).toISOString();
        await saveState(this.stateFile, this.state);
        return run;
    }
}

export function isRepositoryScoutQuestion(message = '') {
    const text = String(message);
    return /\b(?:repo(?:s|sitor(?:y|ies))?|github)\b/i.test(text)
        && /\b(?:autonomously|automatically|on your own|by yourself|scout(?:ing)?|discover(?:ing|ed)?|search(?:ing)?|looking for|found|find)\b/i.test(text);
}

export function repositoryScoutAnswer(system) {
    const status = system?.repositoryScout?.status();
    if (!status?.active) return 'My repository scout is not running in this runtime. I cannot claim an autonomous repository search.';
    const last = status.lastRun;
    if (!last) return `My repository scout is scheduled. No search receipt exists yet. Next run: ${status.nextDue}.`;
    const outcome = last.status === 'read'
        ? `I read ${last.repository} and saved source receipt ${last.readReceiptId}. It is a research lead, not an adopted improvement.`
        : `The last run (${last.id}) ended ${last.status}${last.error ? `: ${last.error}` : '.'}`;
    return `My repository scout is running on a recurring schedule. ${outcome} Next run: ${status.nextDue}.`;
}
