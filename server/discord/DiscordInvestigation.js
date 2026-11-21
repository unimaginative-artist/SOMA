import { conversationActorFromDiscord } from '../../core/ConversationVoice.js';
import { redactText } from '../../core/RedactionUtils.js';
import { buildDiscordHistory } from './DiscordConversationAdapter.js';
import { preflightDiscordEngineering } from './DiscordWorkspaceFiles.js';
import { isEngineeringTaskRequest } from '../../core/ConversationTaskExecution.js';

export function rememberDiscordInspection(arbiter, msg, text, result, workspace) {
    const tasks = arbiter.system?.cognitiveRuntime?.conversationTasks;
    if (!tasks || !arbiter._isSovereignOperator(msg)) return;
    const actor = conversationActorFromDiscord({ userId: msg.author?.id, channelId: msg.channelId, guildId: msg.guildId, isAdmin: true });
    const input = { message: text, sessionId: `discord:${msg.channelId}:${msg.author?.id}`, options: { conversationActor: actor } };
    const prior = tasks.prior(input);
    if (prior?.phase === 'engineering' && tasks.isLive(prior)) {
        // A supporting source read does not complete or replace an active edit.
        const evidence = (result.observations || []).filter(o => o.outcome?.ok && o.tool !== 'record_observation')
            .map(o => ({ tool: o.tool, args: o.args, path: o.result?.path, receiptId: o.receiptId }));
        tasks.save({ ...prior, evidence: [...prior.evidence, ...evidence].slice(-24) });
        return;
    }
    const task = tasks.resolve(input) || tasks.create(input);
    task.workspace = workspace;
    tasks.save(task);
    tasks.record(input, task, result);
}

// Render receipts directly: conversational draft repair must never replace a
// completed search with an ungrounded answer or execute the request twice.
export function investigationReply(result) {
    const searches = (result.observations || []).filter(o => o.tool === 'computer_search' && o.outcome?.ok);
    const last = searches.at(-1)?.result;
    if (!last) return redactText(String(result.text || result.response || result.summary || result.error || 'No verified inspection result was returned.'));
    const matches = searches.flatMap(o => o.result.matches || []);
    return redactText([
        `Found ${matches.length} matching files for ${JSON.stringify(last.query)}.`,
        ...matches.map(m => `${m.path}${m.line ? `:${m.line}` : ''} (${m.matchType})${m.excerpt ? `\n  ${m.excerpt}` : ''}`),
        `Search roots: ${last.coverage.roots.join(', ')}.`,
        `Inspected ${last.coverage.scannedFiles} filenames and read ${last.coverage.contentFilesRead} text files.`,
        last.coverage.complete ? 'Search finished within the reported eligible scope.' : 'Search is partial; other matches may remain.',
        'Content search covers text files up to 1 MiB. System, credential, binary and generated contents are excluded.',
        last.cursor ? 'Say “keep looking” to continue from where this search stopped.' : '',
        result.state === 'cancelled' ? 'Inspection cancelled.' : '',
    ].filter(Boolean).join('\n'));
}

function chunks(text, limit = 1850) {
    const parts = [];
    while (text.length > limit) {
        const newline = text.lastIndexOf('\n', limit);
        const end = newline > limit / 2 ? newline : limit;
        parts.push(text.slice(0, end)); text = text.slice(end).trimStart();
    }
    if (text) parts.push(text);
    return parts;
}

export async function handleDiscordInvestigation(arbiter, msg, text, context = {}) {
    const system = arbiter.system;
    if (!system?.chatRuntime?.handle || !system?.cognitiveRuntime?.classify) return { handled: false };
    const authorized = arbiter._isSovereignOperator(msg);
    const actor = conversationActorFromDiscord({ userId: msg.author?.id, channelId: msg.channelId,
        guildId: msg.guildId, isAdmin: authorized });
    const input = { message: text, sessionId: `discord:${msg.channelId}:${msg.author?.id}`,
        options: { conversationActor: actor } };
    const classification = system.cognitiveRuntime.classify(input);
    const continuation = system.cognitiveRuntime.conversationTasks?.continuation(input);
    const direct = classification.lane === 'agentic' && (classification.domain === 'inspection' || isEngineeringTaskRequest(text));
    if (!direct && !(continuation && classification.lane !== 'specialist')) return { handled: false };
    if (classification.lane === 'specialist') return { handled: false };
    if (!authorized) {
        await msg.reply({ content: 'Access denied. Computer and source inspection require the configured Discord owner or administrator ID.', allowedMentions: { parse: [] } });
        return { handled: true, authorized: false };
    }
    if (continuation?.kind === 'engineering' || classification.lane === 'agentic' && classification.domain === 'general') {
        const preflight = await preflightDiscordEngineering({ root: continuation?.task.workspace || system.agenticExecutor?.inspectionRoot || process.cwd(), request: text });
        if (!preflight.ok) {
            await msg.reply({ content: preflight.reply, allowedMentions: { parse: [] } });
            return { handled: true, authorized: true, blocked: true };
        }
    }
    const id = msg.id ? `inspect-${msg.channelId}-${msg.author.id}-${msg.id}` : null;
    arbiter._investigationRequests ||= new Map();
    if (id && arbiter._investigationRequests.has(id)) return arbiter._investigationRequests.get(id);
    const run = async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Discord inspection time limit reached')), 60_000);
        arbiter._conversationAbortControllers ||= new Map();
        const requestId = id || `inspect-${Date.now()}`;
        arbiter._conversationAbortControllers.set(requestId, { controller, channelId: msg.channelId, userId: msg.author.id });
        let progress;
        const send = content => msg.reply({ content, allowedMentions: { parse: [] } });
        try {
            const result = await system.chatRuntime.handle({ channel: 'discord', message: text,
                sessionId: input.sessionId, trustedActionAuthority: authorized,
                options: { conversationActor: actor, userId: msg.author.id, sourceMessageId: msg.id, origin: 'interactive', rawMessage: text,
                    history: buildDiscordHistory(context.runningHistory || [], { selfUserId: arbiter.client?.user?.id, currentUserId: msg.author.id }),
                    signal: controller.signal,
                    onProgress: event => {
                        if (!progress) progress = send(event.message || 'Let me check the sources.').catch(() => null);
                    } } });
            const parts = chunks(investigationReply(result));
            const first = await progress;
            if (first?.edit) {
                try { await first.edit({ content: parts[0], allowedMentions: { parse: [] } }); }
                catch { await send(parts[0]); }
            } else await send(parts[0]);
            for (const part of parts.slice(1)) await send(part);
            return { handled: true, authorized: true, result, toolsUsed: result.toolsUsed || result.cognitiveTransaction?.toolsUsed || [] };
        } catch (error) {
            await progress;
            await send(`Inspection could not finish: ${redactText(String(error.message)).slice(0, 700)}. No verified completion is established.`);
            return { handled: true, error: error.message };
        } finally {
            clearTimeout(timer);
            arbiter._conversationAbortControllers.delete(requestId);
        }
    };
    const pending = run();
    if (id) {
        arbiter._investigationRequests.set(id, pending);
        while (arbiter._investigationRequests.size > 128) arbiter._investigationRequests.delete(arbiter._investigationRequests.keys().next().value);
    }
    return pending;
}
