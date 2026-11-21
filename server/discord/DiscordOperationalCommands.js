import { createHash } from 'node:crypto';
import { classifyPersistentTask, extractFileSearchRequest, taskOutputHint } from './DiscordTaskRouter.js';
import { extractDiscordPaths, preflightDiscordEngineering } from './DiscordWorkspaceFiles.js';
import { isContextualFollowup, workflowForTask } from './TypedGoalWorkflow.js';
import { redactText } from '../../core/RedactionUtils.js';
import { interactiveAgenticBridge } from '../../core/InteractiveAgenticBridge.js';
import comparison from '../../core/DiscordComparisonReport.cjs';
import architecture from '../../core/DiscordArchitectureResearch.cjs';

const TERMINAL = new Set(['completed', 'failed', 'blocked', 'rejected', 'broken', 'deferred', 'verification_failed', 'abandoned', 'archived', 'cancelled', 'incomplete']);
const snippet = (value, limit = 1500) => redactText(typeof value === 'string' ? value : JSON.stringify(value ?? null)).slice(0, limit);
const goalReply = (msg, content) => msg.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
const REPLY_REASON = 'You asked me to save the supplied-list comparison as a report.';
const REPLY_CHECK = 'I will read the report back and check that it contains the exact shared and unique IDs, counted once.';
export const GOAL_CORRECTION = /^(?:please\s+)?(?:correct|revise|update)\s+goal\s+`?(discord-[a-f0-9]{32})`?\s*:\s*([\s\S]+)$/i;

function comparisonInput(task, { history = [], userId, referenceId } = {}) {
    const inline = comparison.parseLists(task.request);
    if (inline) return { lists: inline, inRequest: true };
    // Do not substitute older inputs when this turn supplies malformed or partial lists.
    if (/\b(?:study|list)\s+[ab]\s*(?::|cites?\b|lists?\b|includes?\b|references?\b)/i.test(task.request)) return null;
    const ownTurns = history.filter(row => !row.bot && !row.isSelf && row.authorId === userId
        && (!referenceId || row.id === referenceId));
    const latest = ownTurns.at(-1);
    const lists = latest && comparison.parseLists(latest.content);
    return lists ? { lists, sourceMessageId: latest.id || null } : null;
}

function comparisonDescription(lists) {
    return `Save a short comparison of the supplied references. List A: ${lists.A.join(', ')}; List B: ${lists.B.join(', ')}. No external sources or other mutations.`;
}

async function reviseComparison(arbiter, msg, [, id, correction]) {
    const planner = arbiter.goalPlanner || arbiter.system?.goalPlanner;
    const goal = planner?.goals?.get(id);
    const handoff = goal?.metadata?.discordHandoff;
    const prior = goal?.metadata?.conversationTask;
    if (!prior || !goal.metadata.discordComparisonReport || handoff?.destination?.channelId !== msg.channelId
        || handoff.destination.userId !== msg.author?.id) {
        return 'I could not find a matching comparison goal owned by you here. Nothing changed.';
    }
    if (prior.corrections?.some(row => row.messageId === msg.id)) return `That correction is already recorded on goal \`${id}\`.`;
    const lists = comparison.parseLists(correction);
    if (!lists) return 'Send both corrected lists as “List A: R-14, R-21; List B: R-21, R-35”. Nothing changed.';
    const proof = { ...goal.metadata.discordComparisonReport, lists, sourceMessageId: msg.id };
    const next = { ...prior, revision: prior.revision + 1, objective: comparisonDescription(lists),
        corrections: [...(prior.corrections || []), { messageId: msg.id, request: snippet(correction), revision: prior.revision + 1 }] };
    const result = planner.reviseConversationTask?.(id, { description: next.objective, verification: goal.metadata.verification,
        metadata: { conversationTask: next, discordComparisonReport: proof } }, { taskId: prior.id, scope: prior.scope });
    if (!result?.success) return `I did not revise that goal: ${result?.error || 'revision service unavailable'}.`;
    return `I updated goal \`${id}\` to revision ${next.revision} with your corrected lists. The original reply destination and file stay the same. ${REPLY_CHECK} The new revision is not verified yet.`;
}

export async function handleDailyReview(arbiter, msg, text) {
    if (!/\bdaily (?:review|summary)\b/i.test(text) ||
        !/\b(?:cancel|stop|disable|schedule|set|enable|start|try|go ahead|status)\b/i.test(text)) return { handled: false };
    if (!arbiter._isSovereignOperator(msg)) {
        await msg.reply('Only the configured Discord owner or administrator can change the daily review schedule.');
        return { handled: true, blocked: true };
    }
    const service = arbiter.notificationService || arbiter.system?.notificationService ||
        (await import('../services/NotificationService.js')).default;
    try {
        if (/\bstatus\b/i.test(text)) {
            const state = service.getDailySummaryScheduleStatus();
            await msg.reply(state.enabled && state.timerScheduled
                ? `Daily review scheduled for ${state.nextRunAt} (${state.timezone}). This is not a delivered review.`
                : 'No daily review timer is currently scheduled.');
            return { handled: true, schedule: state };
        }
        const disabled = /\b(?:cancel|stop|disable)\b/i.test(text);
        const time = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
        if (!disabled && !time) {
            await msg.reply('What local time should the daily review run? No schedule was changed.');
            return { handled: true, needsClarification: true };
        }
        let hour = Number(time?.[1] || 9);
        const minute = Number(time?.[2] || 0);
        if (time?.[3]) {
            if (hour < 1 || hour > 12) throw new Error('AM/PM hours must be between 1 and 12');
            hour = hour % 12 + (time[3].toLowerCase() === 'pm' ? 12 : 0);
        }
        const schedule = service.configureDailySummary({ enabled: !disabled, hour, minute, requestedBy: String(msg.author.id) });
        const displayHour = hour % 12 || 12;
        const reply = disabled ? 'Daily review schedule disabled and persisted. No review was sent.'
            : `Daily review scheduled for ${schedule.nextRunAt}; local ${displayHour}:${String(minute).padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'} (${schedule.timezone}). The schedule is persisted, not a delivered review.`;
        await msg.reply(reply);
        await arbiter._recordDiscordInteraction({ msg, content: text, reply,
            action: disabled ? 'daily_review_cancel' : 'daily_review_schedule', status: 'posted',
            metadata: { ...schedule, deliveryVerified: false } });
        return { handled: true, schedule };
    } catch (error) {
        await msg.reply(`Daily review schedule was not confirmed: ${error.message}`);
        return { handled: true, error: error.message };
    }
}

export function isFileListingRequest(text = '') {
    if (/\b(?:execute|run|implement|modify|edit|update|fix|refactor|write|delete)\b/i.test(text)) return false;
    return /^(?:please\s+)?(?:list|show|display|enumerate)\s+(?:all\s+|me\s+|the\s+|your\s+)*(?:files?|director(?:y|ies)|repo(?:sitory)?|markdown|md\s+files?)\b/i.test(text)
        || /\b(?:what|which)\s+(?:other\s+)?files\s+(?:do you have|are (?:there|available)|exist)\b/i.test(text);
}

export function contextualPersistentTask(arbiter, text, channelId, userId) {
    if (!isContextualFollowup(text)) return null;
    const goals = [...((arbiter.goalPlanner || arbiter.system?.goalPlanner)?.goals?.values?.() || [])];
    return goals.filter(goal => !TERMINAL.has(goal.status) && goal.metadata?.taskKind
        && goal.metadata.sourceChannelId === channelId
        && (!userId || goal.metadata.requestedById === userId)
        && Date.now() - Number(goal.updatedAt || goal.createdAt) <= 2 * 60 * 60_000)
        .sort((a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt))[0] || null;
}

export async function queuePersistentTask(arbiter, task, channelId, { messageId, userId, pathCandidate, history, referenceId } = {}) {
    const root = process.cwd();
    const report = task.kind === 'comparison_report';
    const research = task.kind === 'research' && task.domain === 'soma_architecture';
    const bounded = report ? comparison : research ? architecture : null;
    const preflight = bounded ? { ok: true, paths: [] } : await preflightDiscordEngineering({ root, request: task.request, filename: pathCandidate });
    if (!preflight.ok) return preflight.reply;
    const planner = arbiter.goalPlanner || arbiter.system?.goalPlanner;
    if (!planner?.createGoal) return 'GoalPlanner is unavailable. No background job was created.';
    const goalId = channelId && messageId && userId ? `discord-${createHash('sha256').update(`${channelId}:${userId}:${messageId}`).digest('hex').slice(0, 32)}` : null;
    const existing = goalId && (planner.goals?.get?.(goalId) || planner.completedGoals?.find(goal => goal.id === goalId)
        || planner.failedGoals?.find(goal => goal.id === goalId) || arbiter.system?.executionJobStore?.getJob?.(goalId));
    if (existing) return `Existing background job: \`${existing.id || existing.jobId}\`. State: ${existing.status}. No second job was queued.`;
    arbiter._taskIntake ||= new Map();
    if (goalId && arbiter._taskIntake.has(goalId)) return arbiter._taskIntake.get(goalId);
    const run = async () => {
        if (bounded && !goalId) return 'I need a Discord message and owner to bind this report to. No goal was queued.';
        const inputs = report ? comparisonInput(task, { history, userId, referenceId }) : null;
        if (report && !inputs) return 'I need the two lists before I can save the comparison. Send “List A: R-14, R-21; List B: R-21, R-35”. No goal was queued.';
        const requestsFile = task.kind === 'app_build' || /\b(?:(?:as|into)\s+(?:a\s+)?(?:short\s+)?|(?:save|write|prepare|produce|generate)\s+(?:me\s+)?(?:a\s+)?(?:short\s+)?)(?:report|paper|manuscript|artifact)\b/i.test(task.request);
        const outputHint = bounded ? bounded.reportPath(goalId) : requestsFile ? taskOutputHint(task) : null;
        const rationale = report ? REPLY_REASON : research ? "I'm interpreting architecture as SOMA's software architecture, specifically how it finishes and recovers work."
            : 'You asked me to do this work, so I saved it for the background executor.';
        const check = report ? REPLY_CHECK : research ? 'I will check three selected primary sources and read back the saved comparison.'
            : 'I will report verified tool results or tell you what blocked the work.';
        const verification = { required: true, evidenceRequired: outputHint ? ['summary', 'artifact'] : ['summary'],
            ...(outputHint ? { filesExist: [outputHint] } : {}),
            ...(bounded ? { profile: 'operational', allowStopReason: false } : {}) };
        const handoff = goalId ? { version: 1, request: snippet(task.request), rationale, check, outputHint,
            destination: { channelId, messageId, userId } } : null;
        const result = await planner.createGoal({
            ...(goalId ? { id: goalId } : {}), type: 'operational', category: task.category || 'engineering',
            title: report ? 'Discord supplied-list comparison report' : `Discord ${task.kind}: ${task.request.slice(0, 100)}`,
            description: report ? comparisonDescription(inputs.lists) : [task.request, `Task class: ${task.kind}; domain: ${task.domain}.`,
                preflight.paths.length ? `Resolved/requested paths: ${preflight.paths.join(', ')}.` : '',
                'Use real tools, stay within the request, and verify the result. Do not invent a deliverable.',
                ['engineering', 'app_build'].includes(task.kind) ? 'Inspect before editing and use the governed source-modification pipeline.' : '',
                task.kind === 'trading_diagnostic' ? 'Paper diagnostics only. Do not enable live trading, promise profit, or weaken risk/promotion gates.' : '',
                outputHint ? `Required output: ${outputHint}` : 'Return the verified outcome without requiring a separate file.'].filter(Boolean).join('\n'),
            priority: 96, requireQuality: true, assignedTo: ['SomaAgenticExecutor'],
            successCriteria: bounded ? [bounded.CRITERION] : ['Requested outcome is supported by concrete tool evidence'],
            verification,
            metadata: { source: 'discord_admin', sourceChannelId: channelId, sourceMessageId: messageId || null,
                requestedById: userId || null, taskKind: task.kind, domain: task.domain, originalRequest: task.request,
                pathCandidate: preflight.paths[0] || null, verifiedTargetPaths: preflight.paths,
                ...(report ? {
                    discordComparisonReport: { version: 1, lists: inputs.lists, sourceMessageId: inputs.inRequest ? messageId : inputs.sourceMessageId },
                    conversationTask: { id: goalId, scope: `discord:${channelId}:${userId}`, revision: 1, objective: comparisonDescription(inputs.lists), corrections: [] }
                } : { workflow: workflowForTask(task) }),
                ...(handoff ? { discordHandoff: handoff, jobManaged: true } : {}),
                ...(outputHint ? { outputHint, expectedArtifact: outputHint } : {}),
                executionMode: 'atomic', allowDecomposition: false,
                goalContract: { maxAttempts: 2, evidenceRequired: verification.evidenceRequired, verification,
                    ...(bounded ? { strict: true, allowedTools: [...bounded.TOOLS], allowedWritePaths: [outputHint],
                        maxSteps: research ? architecture.URLs.length + 2 : 2 } : {}) } }
        }, 'user');
        if (!result?.success) {
            if (result?.existingGoalId) return `The same work is already tracked as \`${result.existingGoalId}\`. No second job was queued.`;
            return `I did not queue the job: ${snippet(result?.error || 'GoalPlanner did not confirm admission', 450)}.`;
        }
        return [
            task.combined ? comparison.comparisonAnswer(inputs.lists) : '',
            `I queued \`${result.goalId}\`${report ? ' for the comparison report' : `: ${snippet(task.request, 220)}`}.`,
            rationale, outputHint ? `Planned output: \`${outputHint}\`.` : '', check,
            handoff ? 'Nothing is verified yet. I will reply to your original request with the outcome.' : 'Nothing is verified yet.'
        ].filter(Boolean).join('\n');
    };
    const pending = run();
    if (goalId) arbiter._taskIntake.set(goalId, pending);
    try { return await pending; } finally { if (goalId) arbiter._taskIntake.delete(goalId); }
}

export async function handleOperationalAction(arbiter, msg, text, context = {}) {
    const configAudit = /^(?:(?:please|can you)\s+)?(?:run|check)\s+(?:kevin(?:'s)?\s+configuration\s+audit|(?:the\s+)?host\s+security\s+configuration)[.!?]*$/i.test(text.trim());
    const correction = GOAL_CORRECTION.exec(text.trim());
    const search = extractFileSearchRequest(text);
    const prior = contextualPersistentTask(arbiter, text, msg.channelId, msg.author?.id);
    const task = classifyPersistentTask(text) || (/^(?:please\s+)?(?:update|modify|edit|change|replace|delete|rename)\b/i.test(text) && extractDiscordPaths(text).length
        ? { kind: 'engineering', category: 'engineering', domain: 'software', request: text } : null);
    const listing = isFileListingRequest(text);
    if (!search && !task && !listing && !prior && !correction && !configAudit) return { handled: false };
    if (!arbiter._isSovereignOperator(msg)) {
        await msg.reply('Access denied. Computer searches and background jobs require the configured Discord owner ID.');
        return { handled: true, authorized: false };
    }
    try {
        if (configAudit) {
            const audit = arbiter.system?.kevinArbiter?.securityAudit;
            if (!audit?.runAudit) {
                await goalReply(msg, "Kevin's configuration checker is unavailable. No checks ran.");
                return { handled: true };
            }
            const { summary, coverage, findings } = await audit.runAudit();
            const gaps = Object.values(coverage).filter(check => check.status === 'not_checked').map(check => check.reason);
            const lines = [
                summary.status === 'incomplete' ? "I checked Kevin's configuration, but some checks could not run."
                    : summary.passed ? 'No issues found in the checked configuration.' : "I found items to review in Kevin's configuration.",
                `Findings: ${summary.critical} critical, ${summary.warnings} warnings.`,
                ...gaps.map(reason => `Not checked: ${reason}`),
                ...findings.filter(finding => finding.severity !== 'info').slice(0, 4).map(finding => finding.title),
                'This was a configuration check, not a malware scan.'
            ];
            await goalReply(msg, snippet(lines.join('\n'), 1800));
            return { handled: true };
        }
        if (correction) {
            await goalReply(msg, await reviseComparison(arbiter, msg, correction));
            return { handled: true, goalId: correction[1] };
        }
        if (prior) {
            await msg.reply(`The existing goal \`${prior.id}\` is ${prior.status}. I have not created a duplicate. Use its recorded result or explicitly cancel it before replacing it.`);
            return { handled: true, goalId: prior.id };
        }
        if (search?.error) {
            await msg.reply(`${search.error} Nothing ran yet; I need a search target.`);
            await arbiter._recordDiscordInteraction({ status: 'needs_input', content: text, authorId: msg.author?.id });
            return { handled: true };
        }
        if (search || listing) {
            const name = search ? 'computer_search' : 'list_files';
            const args = search ? { root: search.root, namePattern: search.query, maxResults: 40 } : { path: '.' };
            const result = await arbiter._executeRegistryTool(name, args);
            if (result?.success === false || result?.error) throw new Error(result.error || 'Tool failed');
            await msg.reply(`${search ? `Filename search for ${search.query}` : 'Live top-level file listing'}:\n${snippet(result)}`);
            return { handled: true, toolsUsed: [name] };
        }
        // The persistent planner is the normal lane. The interactive bridge is a
        // fallback only when no planner exists, not a second executor for one turn.
        if (task.kind !== 'comparison_report' && task.domain !== 'soma_architecture'
            && !arbiter.goalPlanner?.createGoal && !arbiter.system?.goalPlanner?.createGoal) return { handled: false };
        const reply = await queuePersistentTask(arbiter, task, msg.channelId, { messageId: msg.id, userId: msg.author?.id,
            history: context.runningHistory, referenceId: msg.reference?.messageId });
        await goalReply(msg, reply);
        return { handled: true };
    } catch (error) {
        await msg.reply(`I could not carry out that request: ${snippet(error.message, 500)}. No verified completion is established.`);
        return { handled: true, error: error.message };
    }
}

export async function handleCancellation(arbiter, msg, text) {
    // Anchor the complete command: "stop asking ... do it" is not cancellation.
    const match = text.match(/^(?:please\s+)?(?:cancel|terminate|abort|stop|kill)\s+(?:(?:the|that|this|my)\s+)?(?:goal|task|job)(?:\s+([a-zA-Z0-9_-]+))?[.!?]*$/i);
    if (!match) return { handled: false };
    if (!arbiter._isSovereignOperator(msg)) {
        await msg.reply('Access denied. Cancellation requires the configured Discord owner ID.');
        return { handled: true };
    }
    const conversation = [...arbiter._conversationAbortControllers || []].find(([id, session]) => (!match[1] || id === match[1])
        && session.channelId === msg.channelId && session.userId === msg.author?.id);
    if (conversation) {
        conversation[1].controller.abort(new Error('Discord owner requested cancellation'));
        arbiter.conversationJobs?.cancel?.(conversation[0]);
        await msg.reply(`Cancelled conversation request \`${conversation[0]}\`. No completed action is claimed.`);
        return { handled: true };
    }
    const interactiveId = interactiveAgenticBridge.cancelSession({ channelId: msg.channelId, userId: msg.author?.id, jobId: match[1] });
    if (interactiveId) {
        await msg.reply(`Cancellation requested for job \`${interactiveId}\`. An in-flight tool may still finish; the final receipt will report cancellation, not completion.`);
        return { handled: true };
    }
    const planner = arbiter.goalPlanner || arbiter.system?.goalPlanner;
    const goals = [...(planner?.goals?.values?.() || [])].filter(goal => !TERMINAL.has(goal.status)
        && goal.metadata?.sourceChannelId === msg.channelId
        && (!goal.metadata?.requestedById || goal.metadata.requestedById === msg.author?.id))
        .sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    const goal = match[1] ? goals.find(item => item.id === match[1]) : goals[0];
    if (!goal || !planner?.cancelGoal) {
        await msg.reply('There is no cancellable goal from this channel. No task state was changed.');
        return { handled: true };
    }
    const result = await planner.cancelGoal(goal.id, 'Discord owner requested cancellation');
    const current = arbiter.system?.agenticExecutor?._currentGoal;
    await msg.reply(result?.success ? `Cancelled goal \`${goal.id}\`: ${goal.title}.${current?.id === goal.id ? ' The scheduler is cancelled; an already-running tool may still finish. This is not proof of process termination.' : ''}`
        : `Cancellation failed: ${snippet(result?.error || 'unknown error', 500)}`);
    return { handled: true, success: result?.success === true };
}

export async function ownWorkReply(arbiter, text, msg = {}) {
    const planner = arbiter.goalPlanner || arbiter.system?.goalPlanner;
    const goals = [...(planner?.goals?.values?.() || [])]
        .filter(goal => !msg.channelId || goal.metadata?.sourceChannelId === msg.channelId)
        .sort((a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)).slice(0, 5);
    const store = arbiter.system?.executionJobStore;
    const jobs = (store?.listJobs?.({ limit: 100 }) || []).filter(job => !msg.channelId || job.metadata?.sourceChannelId === msg.channelId).slice(0, 5);
    const lines = ['Recorded work status:'];
    for (const goal of goals) lines.push(`Goal ${goal.id}: ${goal.status}; ${snippet(goal.title, 120)}; reason: ${snippet(goal.metadata?.lastTransition?.reason || goal.failureReason || goal.error || 'not recorded', 180)}.`);
    const verified = jobs.filter(job => job.status === 'completed' && job.verification?.passed === true && job.evidence?.length);
    if (!verified.length) lines.push('No recent verified completion receipts in this scope.');
    for (const job of jobs) lines.push(`Job ${job.jobId}: ${job.status}; ${snippet(job.summary || job.stopReason || '', 180)}; verified=${verified.includes(job)}.`);
    if (/blocked|blocking|fail/i.test(text)) lines.push('A blocked state does not prove a DeepSeek, network, or memory-corruption cause unless the receipt says so.');
    return lines.join('\n').slice(0, 1850);
}

export async function handleSocialReview(arbiter, msg, text) {
    let command;
    if (/^!?review(?:\s+(?:queue|drafts?|social))?$/i.test(text)) command = { action: 'list' };
    else {
        const match = text.match(/^!?(approve|reject|inspect|review|edit)\s+#?(\d+)(?:\s+([\s\S]+))?$/i);
        if (!match) return { handled: false };
        command = { action: match[1].toLowerCase() === 'review' ? 'inspect' : match[1].toLowerCase(), id: Number(match[2]), text: match[3] || '' };
    }
    if (!arbiter._isSovereignOperator(msg)) {
        await msg.reply('Access denied. Social review requires the configured Discord owner ID.');
        return { handled: true };
    }
    const service = arbiter.blueskyReviewService;
    if (!service) { await msg.reply('Social review service is unavailable. Nothing was posted.'); return { handled: true }; }
    const context = { source: 'discord_operator', actorId: msg.author.id, reason: command.text };
    try {
        let reply;
        if (command.action === 'list') {
            const rows = (await service.getStatus()).queuedReview || [];
            reply = rows.length ? rows.slice(0, 10).map(row => `#${row.id} @${row.handle}: ${snippet(row.text, 120)}`).join('\n') : 'No pending Bluesky drafts.';
        } else if (command.action === 'inspect') {
            const row = await service.getReview(command.id);
            reply = row ? `Draft #${row.id}: ${snippet(row.text, 1000)}\nStatus: ${row.status}` : 'That draft does not exist.';
        } else if (command.action === 'edit') {
            const row = await service.edit(command.id, command.text, context);
            reply = `Draft #${row.id} updated and still pending. ${snippet(row.text, 1000)}`;
        } else if (command.action === 'reject') {
            const row = await service.reject(command.id, context);
            reply = `Draft #${row.id} rejected. Nothing was posted.`;
        } else {
            const row = await service.approve(command.id, context);
            if (row?.status !== 'approved' || !row.responseUri) throw new Error('Shared review service did not verify publication');
            reply = `Draft #${row.id} posted and verified: ${row.responseUri}`;
        }
        await msg.reply(reply);
        return { handled: true };
    } catch (error) {
        await msg.reply(`Social review failed: ${snippet(error.message, 500)}. No new publication is confirmed.`);
        return { handled: true, error: error.message };
    }
}
