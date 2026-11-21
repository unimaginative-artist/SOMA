import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import deepSeekGateway from '../core/DeepSeekGateway.js';

const TERMINAL = new Set(['verified', 'failed', 'blocked', 'cancelled', 'needs_verification', 'interrupted']);
const MAX_OUTPUT = 48_000;
const MAX_FILES = 8;
const MAX_CONTEXT = 55_000;
const MAX_DIFF = 160_000;
const MAX_QUEUE = 12;
const PROTECTED = /^(?:\.git|\.env(?:\.|$)|data\/|SOMA\/|core\/|server\/|arbiters\/|config\/|node_modules\/|frontend\/dist\/|\.soma\/)/i;
const ALLOWED_ROOT = /^(?:workspace\/projects\/|frontend\/(?:apps|public)\/|docs\/|research\/|tests\/)/i;
const SECRET_NAME = /(?:^|\/)(?:credentials?|secrets?|operator-token|api-key)(?:\.|\/|$)/i;
const FORBIDDEN_SEGMENT = /(?:^|\/)(?:\.git|\.soma|\.env(?:\.[^/]*)?|node_modules|data)(?:\/|$)/i;

function cleanPath(value) {
  const p = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || /[\x00-\x1f]/.test(p) || p.startsWith('/') || /^[a-z]:/i.test(p) || p.split('/').some(part => part === '..' || part === '.' || !part)) {
    throw new Error(`Invalid task path: ${p || '(empty)'}`);
  }
  return p;
}

function permitted(p) {
  return ALLOWED_ROOT.test(p) && !PROTECTED.test(p) && !SECRET_NAME.test(p) && !FORBIDDEN_SEGMENT.test(p);
}

async function confined(root, relative) {
  const p = cleanPath(relative);
  const target = path.resolve(root, p);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path outside task worktree: ${p}`);
  let cursor = target;
  while (cursor !== root) {
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw new Error(`Symlink path denied: ${p}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    cursor = path.dirname(cursor);
  }
  return target;
}

function run(file, args, cwd, { timeoutMs = 60_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // A task's test runner is independent of Pulse's own test runner.
    const child = spawn(file, args, { cwd, windowsHide: true, shell: false, signal, env });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout = (stdout + chunk).slice(-MAX_OUTPUT); });
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_OUTPUT); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
  });
}

export async function propose({ instruction, context, createPaths = [], feedback = '', signal,
  cloudComplete = options => deepSeekGateway.complete(options), localFetch = (...args) => fetch(...args) }) {
  const content = context.map(f => `=== ${f.readOnly ? 'READ ONLY TEST ' : 'EDITABLE FILE '}${f.path} ===\n${f.content}\n=== END ===`).join('\n\n');
  const messages = [
    { role: 'system', content: 'You edit only the supplied editable files. Read-only test files are evidence and must never be edited. Context may be an excerpt from a larger file. Return JSON: {"summary":"...","edits":[{"path":"...","blocks":[{"search":"exact existing text","replace":"replacement"}]}],"creates":[{"path":"...","content":"..."}]}. Search text must occur exactly once. When asked to create a new file, include that exact allowed path and the full content in creates. Never return empty edits and creates for an implementation task. Never invent test results, commands, file contents, or paths. Small edits only.' },
    { role: 'user', content: `Task: ${instruction}\nNew files may be created only at: ${createPaths.join(', ') || '(none)'}\n${feedback ? `Previous verification failed:\n${feedback.slice(-5000)}\n` : ''}\n${content}` },
  ];
  let raw, provider = 'deepseek', model = 'deepseek-flash', fallbackReason;
  try {
    const { data } = await cloudComplete({
    model: 'deepseek-flash', actor: 'PulseTaskService', action: 'isolated_code_task',
    priority: 'human', maxTokens: 8000, temperature: 0.1, timeoutMs: 180_000,
    signal,
    responseFormat: { type: 'json_object' },
    messages,
    });
    raw = data?.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (signal?.aborted || !/(?:insufficient balance|account temporarily unavailable|payment required|quota exceeded|billing|api.key not configured|fetch failed|ECONNREFUSED|ETIMEDOUT|HTTP 5\d\d)/i.test(error.message)) throw error;
    fallbackReason = error.message.slice(0, 400);
    provider = 'ollama';
    model = process.env.SOMA_PULSE_LOCAL_MODEL || 'qwen2.5-coder:7b';
    const endpoint = process.env.SOMA_PULSE_LOCAL_ENDPOINT || 'http://127.0.0.1:11434';
    const response = await localFetch(`${endpoint}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, format: 'json', stream: false,
        options: { temperature: 0.1, num_predict: 4096, num_ctx: 16384 }, keep_alive: '5m' }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    });
    if (!response.ok) throw new Error(`Local coding model HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    const body = await response.json();
    raw = body?.message?.content || '';
  }
  try { return { ...JSON.parse(raw), provider, model, ...(fallbackReason ? { fallbackReason } : {}) }; }
  catch { throw new Error('Coding model did not return valid JSON'); }
}

function replaceBlocks(content, blocks) {
  let next = content;
  if (!Array.isArray(blocks) || !blocks.length) throw new Error('Edit has no blocks');
  for (const block of blocks) {
    const search = String(block?.search ?? '');
    const replacement = String(block?.replace ?? '');
    if (!search || next.indexOf(search) < 0 || next.indexOf(search) !== next.lastIndexOf(search)) {
      throw new Error('Search block must match exactly once');
    }
    next = next.replace(search, replacement);
  }
  return next;
}

export class PulseTaskService {
  constructor({ repoRoot = process.cwd(), ledgerDir, worktreeBase, proposer = propose, runner = run, browserCheck, testMode = 'docker' } = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.ledgerDir = ledgerDir || path.join(this.repoRoot, 'data', 'pulse', 'tasks');
    this.worktreeBase = worktreeBase || path.join(os.tmpdir(), 'soma-pulse-worktrees');
    this.proposer = proposer;
    this.runner = runner;
    this.testMode = testMode;
    this.browserCheck = browserCheck || this._browserCheck.bind(this);
    this.tasks = new Map();
    this.controllers = new Map();
    this.queue = [];
    this.active = 0;
    this.maxActive = 2;
    this.schedules = [];
    this.ready = this._restore();
    this.timer = setInterval(() => this._tick().catch(() => {}), 30_000);
    this.timer.unref?.();
  }

  async _restore() {
    await fs.mkdir(this.ledgerDir, { recursive: true });
    for (const name of await fs.readdir(this.ledgerDir)) {
      if (!/^pulse-[a-f0-9-]+\.json$/.test(name)) continue;
      try {
        const task = JSON.parse(await fs.readFile(path.join(this.ledgerDir, name), 'utf8'));
        if (!TERMINAL.has(task.status)) {
          task.status = 'interrupted'; task.phase = 'interrupted';
          task.error = 'Server restarted before a terminal receipt was recorded';
          task.finishedAt = new Date().toISOString();
          task.receiptId = task.id;
          task.receiptPath = path.join(this.ledgerDir, `${task.id}.json`);
          await this._persist(task);
        }
        this.tasks.set(task.id, task);
      } catch { /* A damaged receipt is never presented as success. */ }
    }
    try { this.schedules = JSON.parse(await fs.readFile(path.join(this.ledgerDir, 'schedules.json'), 'utf8')); }
    catch { this.schedules = []; }
  }

  async _persist(task) {
    task.updatedAt = new Date().toISOString();
    const target = path.join(this.ledgerDir, `${task.id}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(task, null, 2));
    await fs.rename(temporary, target);
  }

  async _event(task, phase, detail = {}) {
    task.phase = phase;
    task.events.push({ at: new Date().toISOString(), phase, ...detail });
    await this._persist(task);
  }

  async submit(input = {}) {
    await this.ready;
    const instruction = String(input.instruction || '').trim();
    if (instruction.length < 8 || instruction.length > 4000) throw new Error('Task instruction must be 8–4000 characters');
    if (this.queue.length >= MAX_QUEUE) throw new Error('Pulse task queue is full');
    const files = [...new Set((Array.isArray(input.files) ? input.files : []).map(cleanPath))].slice(0, MAX_FILES);
    const createPaths = [...new Set((Array.isArray(input.createPaths) ? input.createPaths : []).map(cleanPath))].slice(0, MAX_FILES);
    const tests = [...new Set((Array.isArray(input.tests) ? input.tests : []).map(cleanPath))].slice(0, 8);
    if ([...files, ...createPaths, ...tests].some(p => !permitted(p))) throw new Error('Task includes a protected or off-scope path');
    if (tests.some(p => !p.startsWith('tests/') || !/\.test\.(?:mjs|cjs|js)$/.test(p))) throw new Error('Only tests/*.test.js|mjs|cjs may run');
    if (tests.some(p => files.includes(p) || createPaths.includes(p))) throw new Error('A verification test cannot also be an editable task file');
    const id = `pulse-${crypto.randomUUID()}`;
    const task = { id, instruction, files, createPaths, tests, status: 'queued', phase: 'queued',
      createdAt: new Date().toISOString(), events: [], checks: [], changes: [], comparison: null,
      baseHash: null, worktreePath: null, scheduleId: input.scheduleId || null };
    this.tasks.set(id, task);
    await this._event(task, 'queued');
    this.queue.push(id);
    queueMicrotask(() => this._drain());
    return this._public(task);
  }

  _public(task) {
    if (!task) return null;
    const { events, ...summary } = task;
    return { ...summary, events: events.slice(-100) };
  }

  async list() {
    await this.ready;
    return [...this.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 40).map(t => ({
      id: t.id, instruction: t.instruction, status: t.status, phase: t.phase, createdAt: t.createdAt,
      updatedAt: t.updatedAt, baseHash: t.baseHash, worktreePath: t.worktreePath,
      changes: t.changes, error: t.error || null, receiptId: TERMINAL.has(t.status) ? t.id : null,
    }));
  }
  async get(id) { await this.ready; return this._public(this.tasks.get(id)); }

  async cancel(id) {
    await this.ready;
    const task = this.tasks.get(id);
    if (!task || TERMINAL.has(task.status)) return false;
    task.cancelRequested = true;
    this.controllers.get(id)?.abort();
    if (task.status === 'queued') {
      this.queue = this.queue.filter(item => item !== id);
      task.status = 'cancelled'; task.finishedAt = new Date().toISOString();
      task.receiptId = task.id;
      task.receiptPath = path.join(this.ledgerDir, `${task.id}.json`);
      await this._event(task, 'cancelled');
    } else await this._event(task, 'cancellation_requested');
    return true;
  }

  async applyToWorkspace(id) {
    await this.ready;
    const task = this.tasks.get(id);
    if (!task || task.status !== 'verified' || task.appliedAt) throw new Error('Only an unapplied verified task can be applied');
    const head = await this._git(['rev-parse', 'HEAD']);
    if (head !== task.baseHash) throw new Error('Repository HEAD changed since task verification');
    const paths = task.changes.map(change => change.path);
    if (!paths.length || paths.some(p => !permitted(p))) throw new Error('Task has no eligible changes');
    const dirty = await this._git(['status', '--porcelain', '--', ...paths]);
    if (dirty) throw new Error(`Target files have uncommitted changes: ${dirty.slice(0, 500)}`);
    const pending = [];
    for (const p of paths) {
      const source = await confined(task.worktreePath, p);
      const target = await confined(this.repoRoot, p);
      const bytes = await fs.readFile(source);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (hash !== task.candidateHashes?.[p]) throw new Error(`Candidate changed after verification: ${p}`);
      const original = await fs.readFile(target).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      pending.push({ p, target, bytes, original });
    }
    const written = [];
    try {
      for (const item of pending) {
        await fs.mkdir(path.dirname(item.target), { recursive: true });
        await fs.writeFile(item.target, item.bytes);
        written.push(item);
      }
      task.appliedAt = new Date().toISOString();
      await this._event(task, 'applied_to_workspace', { files: paths });
      return this._public(task);
    } catch (error) {
      for (const item of written.reverse()) {
        if (item.original == null) await fs.unlink(item.target).catch(() => {});
        else await fs.writeFile(item.target, item.original).catch(() => {});
      }
      task.applyError = error.message;
      await this._event(task, 'apply_failed', { error: error.message });
      throw error;
    }
  }

  _drain() {
    while (this.active < this.maxActive && this.queue.length) {
      const id = this.queue.shift();
      const task = this.tasks.get(id);
      if (!task || task.status !== 'queued') continue;
      this.active++;
      this._execute(task).catch(error => console.error('[PulseTask]', error)).finally(() => { this.active--; this._drain(); });
    }
  }

  async _git(args, cwd = this.repoRoot, timeoutMs = 120_000) {
    const result = await this.runner('git', args, cwd, { timeoutMs });
    if (result.code !== 0 || result.timedOut) throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).slice(-2000)}`);
    return result.stdout.trim();
  }

  async _discover(task) {
    if (task.files.length) return task.files;
    const tracked = (await this._git(['ls-files', '--cached', '--full-name'], task.worktreePath)).split(/\r?\n/).filter(Boolean);
    const common = new Set(['fix', 'the', 'this', 'that', 'with', 'from', 'into', 'file', 'code', 'test', 'tests', 'build', 'create', 'implement', 'please', 'issue', 'error', 'bug']);
    const words = [...new Set((String(task.instruction).match(/[a-zA-Z_][a-zA-Z0-9_]{3,}/g) || [])
      .map(word => word.toLowerCase()).filter(word => !common.has(word)))].sort((a, b) => b.length - a.length).slice(0, 4);
    const score = new Map(tracked.filter(p => permitted(p) && (!task.tests.length || !p.startsWith('tests/'))).map(p => [p, 0]));
    for (const word of words) {
      for (const p of score.keys()) if (p.toLowerCase().includes(word)) score.set(p, score.get(p) + 3);
      const matches = await this.runner('git', ['grep', '-I', '-l', '-i', '-e', word, '--'], task.worktreePath, { timeoutMs: 20_000 });
      if (matches.code === 0) {
        for (const p of matches.stdout.split(/\r?\n/).filter(Boolean)) if (score.has(p)) score.set(p, score.get(p) + 1);
      }
    }
    const ranked = [...score].map(([p, value]) => ({ p, score: value }))
      .filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.p.length - b.p.length);
    return ranked.slice(0, MAX_FILES).map(row => row.p);
  }

  async _context(task) {
    const files = task.files.length ? task.files : task.createPaths.length ? [] : await this._discover(task);
    if (!files.length && !task.createPaths.length) throw new Error('No eligible files found; name files or createPaths in the task');
    let remaining = MAX_CONTEXT;
    const context = [];
    for (const p of files) {
      const target = await confined(task.worktreePath, p);
      const fullContent = await fs.readFile(target, 'utf8').catch(() => null);
      if (fullContent == null || !remaining) continue;
      let content = fullContent;
      if (content.length > remaining) {
        const terms = String(task.instruction).match(/[a-zA-Z_][a-zA-Z0-9_]{3,}/g) || [];
        const hit = terms.map(term => content.toLowerCase().indexOf(term.toLowerCase())).find(index => index >= 0) ?? 0;
        const start = Math.max(0, hit - Math.floor(remaining / 3));
        content = content.slice(start, start + remaining);
      }
      remaining -= content.length;
      context.push({ path: p, content, fullContent, readOnly: false });
    }
    for (const p of task.tests) {
      const content = await fs.readFile(await confined(task.worktreePath, p), 'utf8').catch(() => null);
      if (content != null && content.length <= remaining) {
        remaining -= content.length;
        context.push({ path: p, content, readOnly: true });
      }
    }
    task.contextFiles = context.filter(f => !f.readOnly).map(f => f.path);
    await this._event(task, 'context_read', { files: task.contextFiles });
    return context;
  }

  async _apply(task, proposal, context) {
    const allowed = new Set(context.filter(f => !f.readOnly).map(f => f.path));
    const creations = new Set(task.createPaths);
    const staged = [];
    const seen = new Set();
    const edits = Array.isArray(proposal?.edits) ? proposal.edits : [];
    const creates = Array.isArray(proposal?.creates) ? proposal.creates : [];
    if (!edits.length && !creates.length) throw new Error('Model proposed no changes');
    if (edits.length + creates.length > MAX_FILES) throw new Error('Proposal exceeds file limit');
    for (const item of edits) {
      const p = cleanPath(item.path);
      if (!permitted(p) || !allowed.has(p) || seen.has(p)) throw new Error(`Protected or off-scope edit rejected: ${p}`);
      seen.add(p);
      const source = context.find(f => f.path === p);
      const original = source.fullContent ?? source.content;
      const modified = replaceBlocks(original, item.blocks);
      if (modified !== original) staged.push({ path: p, original, modified });
    }
    for (const item of creates) {
      const p = cleanPath(item.path);
      if (!permitted(p) || !creations.has(p) || seen.has(p)) throw new Error(`Protected or off-scope creation rejected: ${p}`);
      seen.add(p);
      const target = await confined(task.worktreePath, p);
      if (await fs.stat(target).then(() => true, () => false)) throw new Error(`Create target already exists: ${p}`);
      staged.push({ path: p, original: null, modified: String(item.content ?? '') });
    }
    if (!staged.length) throw new Error('Proposal made no effective changes');
    // Validate every path and syntax before the first write. A model's text cannot expand task authority.
    for (const change of staged) {
      await confined(task.worktreePath, change.path);
      if (/\.json$/i.test(change.path)) JSON.parse(change.modified);
      if (/\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(change.path)) {
        const { transformSync } = await import('esbuild');
        const ext = path.extname(change.path).slice(1);
        transformSync(change.modified, { loader: ['ts', 'tsx', 'jsx'].includes(ext) ? ext : 'jsx', logLevel: 'silent' });
      }
    }
    for (const change of staged) {
      const target = await confined(task.worktreePath, change.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, change.modified, 'utf8');
    }
    task.summary = String(proposal.summary || '').slice(0, 2000);
    task.appliedPaths = [...new Set([...(task.appliedPaths || []), ...staged.map(change => change.path)])];
    await this._event(task, 'changes_applied_in_worktree', { files: staged.map(c => c.path) });
    return staged;
  }

  async _test(task) {
    const results = [];
    for (const test of task.tests) {
      await confined(task.worktreePath, test);
      let result;
      if (this.testMode === 'local') {
        result = await this.runner(process.execPath, ['--test', test], task.worktreePath, { timeoutMs: 120_000, signal: this.controllers.get(task.id)?.signal });
      } else {
        const containerName = `${task.id}-test`;
        const args = ['run', '--rm', '--name', containerName, '--network', 'none', '--read-only', '--cap-drop', 'ALL',
          '--security-opt', 'no-new-privileges', '--memory', '512m', '--cpus', '1', '--pids-limit', '128',
          '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--user', 'node', '-e', 'HOME=/tmp',
          '-e', 'SOMA_ISOLATED_TEST=true', '-v', `${task.worktreePath}:/workspace:ro`];
        const modules = path.join(this.repoRoot, 'node_modules');
        if (await fs.stat(modules).then(s => s.isDirectory(), () => false)) args.push('-v', `${modules}:/workspace/node_modules:ro`);
        args.push('-w', '/workspace', 'node:22-bookworm-slim', 'node', '--test', test);
        try {
          result = await this.runner('docker', args, task.worktreePath, { timeoutMs: 150_000, signal: this.controllers.get(task.id)?.signal });
        } catch (error) {
          await this.runner('docker', ['rm', '-f', containerName], task.worktreePath, { timeoutMs: 10_000 }).catch(() => {});
          throw error;
        }
        if (result.timedOut) await this.runner('docker', ['rm', '-f', containerName], task.worktreePath, { timeoutMs: 10_000 }).catch(() => {});
      }
      results.push({ command: `node --test ${test}`, isolation: this.testMode, ...result });
      await this._event(task, 'test_finished', { test, code: result.code, timedOut: result.timedOut });
    }
    return results;
  }

  async _browserCheck(task) {
    const html = task.changes.find(c => /\.html?$/i.test(c.path));
    if (!html) return { status: 'not_applicable' };
    const target = await confined(task.worktreePath, html.path);
    try {
      const puppeteer = (await import('puppeteer')).default;
      const browser = await puppeteer.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const errors = [], blockedRequests = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.setRequestInterception(true);
        const allowedUrl = pathToFileURL(task.worktreePath + path.sep).href;
        page.on('request', request => {
          if (request.url().startsWith(allowedUrl)) request.continue();
          else { blockedRequests.push(request.url()); request.abort(); }
        });
        await page.goto(pathToFileURL(target).href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        const screenshot = path.join(this.ledgerDir, `${task.id}.png`);
        await page.screenshot({ path: screenshot, fullPage: true });
        return { status: errors.length || blockedRequests.length ? 'failed' : 'passed', errors, blockedRequests, screenshot };
      } finally { await browser.close(); }
    } catch (error) { return { status: 'unavailable', error: error.message }; }
  }

  async _execute(task) {
    task.status = 'running';
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    try {
      await this._event(task, 'preparing');
      task.baseHash = await this._git(['rev-parse', 'HEAD']);
      if (task.files.length || task.createPaths.length || task.tests.length) {
        const dirtyTargets = await this._git(['status', '--porcelain', '--', ...task.files, ...task.createPaths, ...task.tests]);
        if (dirtyTargets) throw new Error(`Uncommitted target files cannot be copied implicitly into an isolated task: ${dirtyTargets.slice(0, 500)}`);
      }
      await fs.mkdir(this.worktreeBase, { recursive: true });
      const container = await fs.mkdtemp(path.join(this.worktreeBase, `${task.id}-`));
      task.worktreePath = path.join(container, 'repo');
      await this._git(['worktree', 'add', '--detach', task.worktreePath, task.baseHash]);
      await this._event(task, 'worktree_ready', { baseHash: task.baseHash, worktreePath: task.worktreePath });
      const sourceModules = path.join(this.repoRoot, 'node_modules');
      if (this.testMode === 'local' && await fs.stat(sourceModules).then(s => s.isDirectory(), () => false)) {
        await fs.symlink(sourceModules, path.join(task.worktreePath, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => {});
      }
      let context = await this._context(task);
      if (task.contextFiles.length) {
        const dirtyDiscovered = await this._git(['status', '--porcelain', '--', ...task.contextFiles]);
        if (dirtyDiscovered) throw new Error(`Uncommitted target files cannot be copied implicitly into an isolated task: ${dirtyDiscovered.slice(0, 500)}`);
      }
      task.baseline = await this._test(task);
      if (task.cancelRequested) throw new Error('Task cancelled');
      let feedback = '';
      for (let attempt = 1; attempt <= 2; attempt++) {
        await this._event(task, 'model_proposing', { attempt });
        const proposal = await this.proposer({ instruction: task.instruction, context, createPaths: task.createPaths, feedback, signal: controller.signal });
        if (proposal?.provider) {
          task.model = { provider: proposal.provider, name: proposal.model, fallbackReason: proposal.fallbackReason || null };
          await this._event(task, 'model_returned', { attempt, ...task.model });
        }
        if (task.cancelRequested) throw new Error('Task cancelled');
        if (!proposal?.edits?.length && !proposal?.creates?.length && attempt === 1) {
          feedback = 'Your previous JSON response contained no edits or creates. Return the requested concrete file change.';
          await this._event(task, 'empty_proposal_retry', { attempt });
          continue;
        }
        await this._apply(task, proposal, context);
        const diff = await this._git(['diff', '--no-ext-diff', '--', ...new Set([...task.contextFiles, ...task.createPaths])], task.worktreePath);
        const changed = await this._git(['diff', '--name-only'], task.worktreePath);
        const untracked = await this._git(['ls-files', '--others', '--exclude-standard'], task.worktreePath);
        task.untracked = untracked.split(/\r?\n/).filter(Boolean).filter(p => p !== 'node_modules');
        const addedDiffs = [];
        for (const p of (task.appliedPaths || []).filter(p => task.createPaths.includes(p))) {
          const body = await fs.readFile(await confined(task.worktreePath, p), 'utf8');
          addedDiffs.push(`diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${body.split('\n').length} @@\n${body.split('\n').map(line => `+${line}`).join('\n')}`);
        }
        task.diff = [diff, ...addedDiffs].join('\n').slice(0, MAX_DIFF);
        task.changes = [...new Set(task.appliedPaths || [])].filter(p => permitted(p)).map(p => ({ path: p }));
        task.checks = await this._test(task);
        if (task.checks.every(check => check.code === 0 && !check.timedOut)) break;
        feedback = task.checks.map(check => `${check.command}\n${check.stderr}\n${check.stdout}`).join('\n').slice(-5000);
        if (attempt === 2) break;
        context = await this._context(task);
      }
      task.browser = await this.browserCheck(task);
      task.candidateHashes = {};
      for (const change of task.changes) {
        const bytes = await fs.readFile(await confined(task.worktreePath, change.path));
        task.candidateHashes[change.path] = crypto.createHash('sha256').update(bytes).digest('hex');
      }
      task.comparison = { baseline: task.baseline.map(c => ({ command: c.command, code: c.code })),
        candidate: task.checks.map(c => ({ command: c.command, code: c.code })), browser: task.browser.status };
      const testsPassed = task.checks.length > 0 && task.checks.every(c => c.code === 0 && !c.timedOut);
      const browserPassed = task.browser.status === 'passed';
      const browserRequired = task.changes.some(c => /\.html?$/i.test(c.path));
      const staticPageOnly = browserRequired && task.changes.every(c => /\.(?:html?|css)$/i.test(c.path))
        && !(await Promise.all(task.changes.filter(c => /\.html?$/i.test(c.path)).map(async c =>
          /<script\b|\bon\w+\s*=/i.test(await fs.readFile(await confined(task.worktreePath, c.path), 'utf8'))))).some(Boolean);
      task.status = task.cancelRequested ? 'cancelled' : !task.changes.length ? 'failed'
        : task.checks.some(c => c.code !== 0 || c.timedOut) || task.browser.status === 'failed' ? 'failed'
        : browserRequired && !browserPassed ? 'needs_verification'
        : testsPassed || (browserPassed && staticPageOnly) ? 'verified' : 'needs_verification';
      task.finishedAt = new Date().toISOString();
      task.receiptId = task.id;
      task.receiptPath = path.join(this.ledgerDir, `${task.id}.json`);
      await this._event(task, task.status, { receiptId: task.id, changedFiles: task.changes.map(c => c.path) });
    } catch (error) {
      task.error = error.message;
      task.status = task.cancelRequested ? 'cancelled' : /protected|off-scope|invalid task path|uncommitted target/i.test(error.message) ? 'blocked' : 'failed';
      task.finishedAt = new Date().toISOString();
      task.receiptId = task.id;
      task.receiptPath = path.join(this.ledgerDir, `${task.id}.json`);
      await this._event(task, task.status, { error: task.error, receiptId: task.id });
    } finally {
      this.controllers.delete(task.id);
    }
  }

  async schedule(input = {}) {
    await this.ready;
    const intervalMinutes = Number(input.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 60 || intervalMinutes > 10080) throw new Error('Schedule interval must be 60–10080 minutes');
    if (['files', 'createPaths', 'tests'].some(key => input[key] != null && !Array.isArray(input[key]))) throw new Error('Schedule paths must be arrays');
    const template = { instruction: input.instruction, files: input.files || [], createPaths: input.createPaths || [], tests: input.tests || [] };
    if (String(template.instruction || '').trim().length < 8) throw new Error('Schedule needs a task instruction');
    for (const p of [...template.files, ...template.createPaths, ...template.tests].map(cleanPath)) {
      if (!permitted(p)) throw new Error(`Schedule includes protected or off-scope path: ${p}`);
    }
    const schedule = { id: `pulse-schedule-${crypto.randomUUID()}`, template, intervalMinutes, enabled: true,
      nextRunAt: new Date(Date.now() + intervalMinutes * 60_000).toISOString(), runs: 0 };
    this.schedules.push(schedule);
    await fs.writeFile(path.join(this.ledgerDir, 'schedules.json'), JSON.stringify(this.schedules, null, 2));
    return schedule;
  }

  async listSchedules() { await this.ready; return this.schedules; }

  async disableSchedule(id) {
    await this.ready;
    const schedule = this.schedules.find(s => s.id === id);
    if (!schedule) return false;
    schedule.enabled = false;
    await fs.writeFile(path.join(this.ledgerDir, 'schedules.json'), JSON.stringify(this.schedules, null, 2));
    return true;
  }

  async _tick() {
    await this.ready;
    let changed = false;
    for (const schedule of this.schedules.filter(s => s.enabled && Date.parse(s.nextRunAt) <= Date.now())) {
      changed = true;
      schedule.nextRunAt = new Date(Date.now() + schedule.intervalMinutes * 60_000).toISOString();
      try { await this.submit({ ...schedule.template, scheduleId: schedule.id }); schedule.runs++; }
      catch (error) { schedule.lastError = error.message; }
    }
    if (changed) await fs.writeFile(path.join(this.ledgerDir, 'schedules.json'), JSON.stringify(this.schedules, null, 2));
  }

  close() { clearInterval(this.timer); }
}

export { cleanPath, permitted, confined, replaceBlocks };
