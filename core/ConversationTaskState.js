import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { continuityScope } from './ConversationContinuity.js';
import { atomicWriteJson, readJsonWithRecovery } from './AtomicJsonStore.cjs';
import { redactText } from './RedactionUtils.js';

const clean = (value, limit = 4000) => redactText(String(value || '').trim()).slice(0, limit);
const LIVE = new Set(['queued', 'pending', 'proposed', 'active', 'executing', 'continuing', 'delegated', 'awaiting_verification']);
export const isTaskCorrection = text => /^(?:actually\b|correction\b|i meant\b|i use\b|no[, ]|use\b|look in\b|try\b|keep (?:going|looking)\b|continue\b|search (?:the )?rest\b|look further\b|more results\b)/i.test(clean(text));
export function contextualEditRequest(text = '') {
    const value = clean(text);
    if (/\bmake\b/i.test(value) && !/\b(?:changes?|edits?|fixes|adjustments?)\b/i.test(value)) return false;
    if (/\b(?:don['’]?t|do not|never)\s+(?:fix|edit|change|modify|implement|run)\b/i.test(value)) return false;
    const directed = /^(?:(?:okay|ok|yes|please|now|then|so|actually)[,!.]?\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:fix|edit|modify|change|implement|apply|make|run|test|verify)\b/i.test(value)
        || /[.!?]\s*(?:then\s+)?(?:please\s+)?(?:fix|edit|modify|implement|apply|run|test|verify)\b/i.test(value);
    return directed && /\b(?:it|that|this|them|those|what you found|the (?:fix|changes?|issue|bug|tests?|checks?))\b/i.test(value);
}
const statusRequest = text => /^(?:so[, ]+)?(?:what happened|what did you find|did (?:it|that|the (?:tests?|checks?)) (?:pass|work)|is (?:it|that) (?:done|finished)|how is (?:it|that|the (?:task|fix|job)) (?:going|doing)|(?:task|job) status)[?!. ]*$/i.test(clean(text));

/** Conversational index for GoalPlanner and ExecutionJobStore. Historical
 * receipts guide the next attempt; they never verify a new action.
 * Authorization is checked at ingress on every turn, never stored as a grant.
 */
export class ConversationTaskState {
    constructor({ limit = 128, filePath = null, clock = Date.now } = {}) {
        this.tasks = new Map(); this.limit = limit; this.clock = clock;
        this.filePath = filePath ? path.resolve(filePath) : null;
        if (this.filePath) {
            const saved = readJsonWithRecovery(this.filePath, { version: 1, tasks: [] });
            if (saved.error && !saved.source) throw new Error('Conversation task store could not be read safely');
            if (saved.value && (saved.value.version !== 1 || !Array.isArray(saved.value.tasks))) throw new Error('Invalid conversation task store');
            for (const [key, task] of saved.value?.tasks || []) {
                if (/^[a-f0-9]{64}$/.test(key) && task?.id && task.scope === key) this.tasks.set(key, task);
            }
        }
    }
    key(input) {
        const scope = continuityScope(input.options?.conversationActor);
        return scope && input.sessionId ? createHash('sha256').update(JSON.stringify([scope, input.sessionId])).digest('hex') : null;
    }
    prior(input) { return this.tasks.get(this.key(input)); }
    create(input, phase = 'inspection') {
        return { id: 'task-' + randomUUID(), scope: this.key(input), revision: 1, phase,
            objective: clean(input.message), corrections: [], evidence: [], completedSteps: [],
            createdAt: this.clock(), updatedAt: this.clock(), state: 'pending', goalId: null };
    }
    continuation(input) {
        const prior = this.prior(input);
        if (!prior || /^(?:new task|separate (?:task|question)|forget (?:that|the task))\b/i.test(clean(input.message))) return null;
        if (statusRequest(input.message)) return { task: { ...prior }, kind: 'status' };
        if (prior.phase === 'research' && /^(?:please\s+)?(?:cancel|stop)(?:\s+(?:it|that|the research|the task))?[.! ]*$/i.test(clean(input.message))) {
            return { task: { ...prior, revision: prior.revision + 1, cancelRequested: true }, kind: 'research' };
        }
        const edit = contextualEditRequest(input.message);
        if (!edit && !isTaskCorrection(input.message)) return null;
        // Incidental reports and ambiguous mutation wording do not authorize edits.
        if (!edit && /\b(?:edit|modify|delete|deploy|install|execute|run|fix)\b/i.test(input.message)) return null;
        const task = { ...prior, cancelRequested: false, revision: prior.revision + 1,
            corrections: [...prior.corrections, clean(input.message)].slice(-16) };
        return { task, kind: prior.phase === 'research' ? 'research' : edit || prior.phase === 'engineering' ? 'engineering' : 'inspection' };
    }
    resolve(input) {
        const continuation = this.continuation(input);
        return continuation?.kind === 'inspection' ? continuation.task : null;
    }
    save(task) {
        if (!task.scope) return task;
        const current = this.tasks.get(task.scope);
        if (current?.id === task.id && current.revision > task.revision) return current;
        this.tasks.delete(task.scope);
        this.tasks.set(task.scope, { ...task, updatedAt: this.clock() });
        while (this.tasks.size > this.limit) this.tasks.delete(this.tasks.keys().next().value);
        if (this.filePath) atomicWriteJson(this.filePath, { version: 1, tasks: [...this.tasks] });
        return this.tasks.get(task.scope);
    }
    record(input, task, result) {
        if (!this.key(input)) return;
        const current = this.tasks.get(task.scope);
        if (current && (current.id !== task.id || current.revision > task.revision)) return; // Old in-flight receipt.
        const observations = result.observations || [];
        const discovery = [...observations].reverse().find(o => o.tool === 'computer_search' && o.outcome?.ok)?.result;
        const unfinishedSearch = Boolean(discovery?.cursor && discovery.coverage?.complete !== true);
        const evidence = observations.filter(o => o.outcome?.ok && o.tool !== 'record_observation')
            .map(o => ({ tool: o.tool, args: o.args, path: o.result?.path, receiptId: o.receiptId }));
        return this.save({ ...task,
            discovery: discovery ? { query: discovery.query, mode: discovery.mode, cursor: discovery.cursor, coverage: discovery.coverage } : task.discovery || null,
            state: result.queued ? 'queued' : unfinishedSearch ? 'incomplete' : result.state || 'incomplete',
            goalId: result.goalId || task.goalId || null,
            remaining: unfinishedSearch ? 'Continue discovery across the remaining locations using the saved cursor.' : result.done ? null : clean(result.nextStep || result.summary || result.text),
            summary: clean(result.summary || result.text || result.result),
            investigation: task.phase !== 'engineering' ? clean(result.summary || result.text || result.result) : task.investigation,
            completedSteps: result.done ? [...(task.completedSteps || []), { phase: task.phase, revision: task.revision, summary: clean(result.summary || result.text, 1500) }].slice(-12) : task.completedSteps,
            evidence: [...(task.evidence || []), ...evidence].slice(-24),
        });
    }
    findGoal(system, goalId) {
        const planner = system?.goalPlanner;
        return planner?.goals?.get?.(goalId) || [...(planner?.completedGoals || []), ...(planner?.failedGoals || [])].find(g => g.id === goalId);
    }
    beginVerification(input, jobId, testFiles = []) {
        const task = this.prior(input);
        if (!task) return null;
        const ref = { id: task.id, scope: task.scope, revision: task.revision, parentGoalId: task.goalId || null, role: 'verification' };
        if (!(task.checks || []).some(check => check.jobId === jobId)) {
            this.save({ ...task, checks: [...(task.checks || []), { jobId, revision: task.revision, testFiles,
                state: 'queued', passed: false, startedAt: this.clock() }].slice(-16) });
        }
        return ref;
    }
    finishVerification(ref, jobId, result, receiptPath = null) {
        const task = ref?.scope && this.tasks.get(ref.scope);
        if (!task || task.id !== ref.id) return null;
        const existing = (task.checks || []).find(check => check.jobId === jobId && check.revision === ref.revision);
        if (!existing) return null;
        const passed = result.state === 'completed' && result.verification?.passed === true && (result.evidence || []).length > 0;
        const check = { ...existing, state: result.state || 'incomplete', passed, finishedAt: this.clock(),
            summary: clean(result.summary || result.result || result.error, 1600), receiptPath,
            toolsUsed: result.toolsUsed || [], stale: task.revision !== ref.revision };
        return this.save({ ...task,
            checks: task.checks.map(item => item.jobId === jobId ? check : item),
            evidence: [...(task.evidence || []).filter(item => item.jobId !== jobId),
                { tool: 'run_tests', jobId, revision: ref.revision, path: receiptPath, passed }].slice(-24) });
    }
    reconcile(input, system) {
        const task = this.prior(input);
        const goal = task?.goalId && this.findGoal(system, task.goalId);
        if (goal) return this.settleGoal(goal) || task;
        return task;
    }
    settleGoal(goal, { execResult, verification, complete = false, attemptRevision } = {}) {
        const ref = goal.metadata?.conversationTask;
        const task = ref?.scope && this.tasks.get(ref.scope);
        if (!task || task.id !== ref.id || task.goalId !== goal.id || task.revision !== ref.revision) return null;
        if (attemptRevision != null && attemptRevision !== task.revision) return null;
        const verified = goal.status === 'completed' && (complete && verification?.verified === true || goal.metadata?.authoritativeLoop?.verified === true);
        const state = verified ? 'completed' : goal.status === 'completed' ? 'awaiting_verification' : goal.status || task.state;
        return this.save({ ...task, state, remaining: verified ? null : task.remaining,
            summary: clean(execResult?.result || execResult?.summary || goal.metadata?.executionSummary || task.summary),
            verification: { passed: verified, receipt: goal.metadata?.latestExecutionReceipt || null },
            completedSteps: verified && !(task.completedSteps || []).some(step => step.phase === 'engineering' && step.revision === task.revision)
                ? [...(task.completedSteps || []), { phase: 'engineering', revision: task.revision, summary: clean(execResult?.result || task.summary, 1500) }].slice(-12)
                : task.completedSteps,
            ...(execResult ? { execution: { state: execResult.state, toolsUsed: execResult.toolsUsed || [],
                evidence: (execResult.observations || []).slice(-12).map(o => ({ tool: o.tool, receiptId: o.receiptId, path: o.result?.path })) } } : {}),
        });
    }
    isLive(task) { return Boolean(task?.goalId && LIVE.has(task.state)); }
}
