import path from 'node:path';

export const isEngineeringTaskRequest = text => /\b(?:fix|edit|modify|change|implement|build|create|write|refactor|repair|test|verify)\b/i.test(text)
    && /\b(?:code|source|file|worker|module|repo(?:sitory)?|app|service|server|test|bug|issue|change|route|function|script)\b|\.[cm]?js\b|\.py\b|\.tsx?\b/i.test(text);

// This connects conversation to the existing planner, never a second executor.
export function prepareConversationTask(runtime, input, classification) {
    const tasks = runtime.conversationTasks;
    const prior = tasks.reconcile(input, runtime.system);
    const continuation = classification.lane === 'specialist' ? null : tasks.continuation(input);
    let task, kind;
    if (continuation) ({ task, kind } = continuation);
    else if (classification.lane === 'agentic' && tasks.key(input) && (['inspection', 'research'].includes(classification.domain) || isEngineeringTaskRequest(input.message))) {
        kind = ['inspection', 'research'].includes(classification.domain) ? classification.domain : 'engineering';
        task = tasks.create(input, kind);
    }
    // Existing unscoped inspection callers still get the same read-only contract.
    if (!task && ['inspection', 'research'].includes(classification.domain)) task = tasks.create(input, classification.domain);
    if (!task) return { input, classification };
    if (kind === 'status') return { input: { ...input, conversationTask: prior, taskStatusRequest: true }, classification: { lane: 'agentic', domain: 'conversation_task' } };
    task.phase = kind || task.phase || 'inspection';
    if (input.trustedActionAuthority === true) tasks.save(task);
    return { input: { ...input, conversationTask: task, ...(task.phase === 'inspection' ? { inspectionTask: task } : {}) },
        classification: { lane: 'agentic', domain: ['inspection', 'research'].includes(task.phase) ? task.phase : 'general' } };
}

export function conversationTaskStatus(task) {
    if (!task) return { done: false, state: 'blocked', text: 'No task is recorded in this conversation.' };
    const latest = (task.checks || []).filter(check => check.revision === task.revision).at(-1);
    const parentVerified = task.phase === 'engineering' ? task.verification?.passed === true : task.state === 'completed';
    const verified = parentVerified && (!latest || latest.passed === true);
    const state = parentVerified && latest && !latest.passed ? latest.state === 'queued' ? 'verifying' : 'blocked' : task.state;
    return { done: verified, verified, success: verified, state, goalId: task.goalId,
        taskId: task.id, revision: task.revision, toolsUsed: [],
        checks: task.checks || [], verification: { passed: verified, receipt: task.verification?.receipt || null },
        text: [`Task ${task.id}: ${state}.`, task.summary,
            latest ? `Latest check ${latest.jobId}: ${latest.state}. ${latest.summary || ''}` : '',
            verified ? 'The recorded verification passed.' : 'Completion has not been verified.',
            task.remaining ? `Remaining: ${task.remaining}` : '',
            task.verification?.receipt ? `Execution receipt: ${task.verification.receipt}` : '',
            latest?.receiptPath ? `Check receipt: ${latest.receiptPath}` : '',
        ].filter(Boolean).join('\n') };
}

function goalData(runtime, input, task) {
    const root = task.workspace || runtime.system.agenticExecutor?.inspectionRoot || process.cwd();
    const references = (task.evidence || []).filter(e => e.path || e.args?.path).slice(-16);
    const targets = [...new Set(references.map(e => e.path || e.args.path).filter(Boolean))];
    const description = [
        `Original objective: ${task.objective}`,
        `Current human instruction: ${input.message}`,
        `Human corrections, in order:\n${task.corrections.join('\n') || '(none)'}`,
        `Workspace: ${root}`,
        `Previous investigation (historical data, not new verification):\n${task.investigation || '(none)'}`,
        `Historical source references (re-read current files before relying on them):\n${JSON.stringify(references)}`,
        'Continue this task. Inspect before editing, preserve unrelated changes, and use the governed modification tools.',
        'Produce the requested change, run relevant verification, and return concrete receipts. A plan, queued goal, or previous inspection does not prove an edit or a passing test.',
    ].join('\n\n');
    const verificationOnly = /^(?:(?:please|now|then|okay|ok)[, ]+)*(?:run|test|verify)\b/i.test(input.message);
    const codeChange = !verificationOnly && (/\b(?:fix|edit|modify|change|implement|apply|make|build|create|write|refactor|repair)\b/i.test(input.message) || task.verificationRequirements?.requiresCodeChange === true);
    const verification = { required: true, requiresCodeChange: codeChange, requiresExecutableProof: true,
        evidenceRequired: codeChange ? ['summary', 'code_change', 'tests'] : ['summary', 'tests'] };
    // Targets are context, not new host capabilities. Existing tool-native path
    // and mutation policies remain the authority for each action.
    return { id: `${task.id}-work-${task.revision}`, title: `${codeChange ? 'Fix' : 'Verify'}: ${task.objective}`.slice(0, 160),
        description, category: 'engineering', type: 'user_directed', priority: 96,
        assignedTo: ['SomaAgenticExecutor'], verification,
        successCriteria: codeChange ? ['Requested code change has a tool receipt', 'Relevant executable verification passes'] : ['Relevant executable verification passes'],
        metadata: { source: 'user', sourceChannel: input.options?.sourceChannel || 'cognitive_runtime_chat', userDirected: true,
            sessionId: input.sessionId, sourceChannelId: input.options?.conversationActor?.channelId,
            sourceMessageId: input.options?.sourceMessageId || null, requestedById: input.options?.userId || null,
            taskKind: 'engineering', domain: 'software', originalRequest: task.objective,
            verifiedTargetPaths: targets, workspaceRoot: path.resolve(root), origin: 'interactive',
            executionMode: 'atomic', allowDecomposition: false,
            conversationTask: { ...task, verificationRequirements: verification },
            goalContract: { evidenceRequired: verification.evidenceRequired, maxAttempts: 3 },
        } };
}

export async function executeConversationTask(runtime, input) {
    const tasks = runtime.conversationTasks, task = input.conversationTask;
    if (input.trustedActionAuthority !== true || input.options?.conversationActor?.owner !== true) {
        return { done: false, success: false, state: 'blocked', stopReason: 'operator_required', text: 'Continuing a task requires authenticated operator access.' };
    }
    if (input.taskStatusRequest) return conversationTaskStatus(tasks.reconcile(input, runtime.system));
    // Serialize admission, not execution. A correction can still arrive while
    // tools run, but two messages cannot create competing goals for one task.
    runtime._conversationAdmissions ||= new Map();
    const previous = runtime._conversationAdmissions.get(task.id) || Promise.resolve();
    const pending = previous.catch(() => {}).then(() => admitConversationTask(runtime, input));
    runtime._conversationAdmissions.set(task.id, pending);
    try { return await pending; }
    finally { if (runtime._conversationAdmissions.get(task.id) === pending) runtime._conversationAdmissions.delete(task.id); }
}

async function admitConversationTask(runtime, input) {
    const tasks = runtime.conversationTasks, task = input.conversationTask;
    const current = tasks.prior(input);
    if (current?.id !== task.id || current.revision > task.revision) return { done: false, success: false, state: 'superseded',
        text: 'A newer instruction in this conversation replaced this request before admission. No duplicate goal was created.' };
    task.goalId = current.goalId || task.goalId;
    const planner = runtime.system.goalPlanner;
    if (!planner?.createGoal) return { done: false, success: false, state: 'blocked', stopReason: 'planner_unavailable', text: 'The task is preserved, but GoalPlanner is unavailable. No edit was started.' };
    const data = goalData(runtime, input, task);
    task.verificationRequirements = data.verification;
    const existing = task.goalId && tasks.findGoal(runtime.system, task.goalId);
    if (existing && tasks.isLive({ ...task, state: existing.status })) {
        if (!planner.reviseConversationTask) return { done: false, success: false, state: 'blocked', stopReason: 'task_revision_unavailable', text: 'The existing goal cannot accept this correction yet. No duplicate goal was created.' };
        const revised = planner.reviseConversationTask(existing.id, data, { taskId: task.id, scope: task.scope });
        if (!revised.success) return { done: false, success: false, state: 'blocked', goalId: existing.id, text: revised.error };
        return { done: false, queued: true, goalId: existing.id, taskId: task.id, revision: task.revision, state: 'queued', toolsUsed: [],
            text: `Updated the same task and goal ${existing.id} with your correction. Any action already running may finish; the next action must use the revised instructions. Completion is not yet verified.` };
    }
    const queued = await planner.createGoal(data, 'user');
    const goalId = queued.goalId || queued.existingGoalId || queued.goal?.id;
    if (queued.existingGoalId) {
        const duplicate = tasks.findGoal(runtime.system, goalId);
        if (duplicate?.metadata?.conversationTask?.scope !== task.scope || duplicate.metadata.conversationTask.id !== task.id) {
            return { done: false, success: false, state: 'blocked', stopReason: 'unrelated_goal_conflict', text: 'Goal admission found other active work. This task was preserved without attaching to another conversation.' };
        }
        if (duplicate.metadata.conversationTask.revision < task.revision) {
            const revised = planner.reviseConversationTask?.(goalId, data, { taskId: task.id, scope: task.scope });
            if (!revised?.success) return { done: false, success: false, state: 'blocked', text: 'The existing goal could not accept the latest task revision.' };
        }
    }
    if (!queued.success && !queued.existingGoalId) return { done: false, success: false, state: 'blocked', stopReason: 'goal_admission_failed', text: `The task was not queued: ${queued.error || 'goal admission rejected it'}.` };
    const latest = tasks.prior(input);
    if (latest?.id === task.id) tasks.save({ ...latest, goalId, state: 'queued' });
    return { done: false, queued: true, goalId, taskId: task.id, revision: task.revision, state: 'queued', toolsUsed: [], observations: [],
        text: `Queued as focused goal ${goalId}, continuing task ${task.id}. The investigation and your corrections are attached. Completion requires a verified result.` };
}
