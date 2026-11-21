/**
 * core/InteractiveAgenticBridge.js
 * 
 * Interactive ReAct Execution Bridge for SOMA.
 * Connects conversational user channels (Discord, Web Chat, CLI) directly to
 * SomaAgenticExecutor, turning user directives into autonomous multi-step actions
 * (Devin / Manus / Warp / Antigravity parity).
 */

import crypto from 'node:crypto';
import { somaRsiInspection, runSomaRsiInspection } from '../server/discord/DiscordOperationalEvidence.js';
import { isDelegatedWebLookup, publicLookupTools } from './DelegatedWebLookup.js';
import path from 'path';
import { redactText } from './RedactionUtils.js';
import { isExplicitGoalAuthorization, classifyPersistentTask } from '../server/discord/DiscordTaskRouter.js';
import { isContextualFollowup } from '../server/discord/TypedGoalWorkflow.js';
import { preflightDiscordEngineering } from '../server/discord/DiscordWorkspaceFiles.js';
import { parseTestExecutionRequest, testFilesInText, verificationTask, isTestFileTarget } from './TestExecutionRequest.js';
import { conversationActorFromDiscord } from './ConversationVoice.js';
import { isReferenceResearchRequest, isLiveWeatherRequest, createReferenceResearchGoal } from './ReferenceResearch.js';
import { isDiscordTopicLookup, isTargetlessExecute, resolveDiscordTopicLookup } from '../server/discord/DiscordTopicLookup.js';
import { isInvestigationRequest, createInspectionGoal } from './ExecutionProtocol.js';

const EXPLICIT_COMMAND_PATTERN = /^(?:\/(?:build|act|fix|code|task|run|dev)|!(?:build|code|fix|task|run))\s+(.+)/i;
const DIRECT_BUILD_PATTERN = /^(?:(?:please\s+)?(?:build|create|develop|code|make|write|scaffold))\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+)?([a-z0-9_\-\s]+)/i;
const DIRECT_FIX_PATTERN = /^(?:(?:please\s+)?(?:fix|repair|patch|optimi[sz]e|refactor|update|increase|decrease))\s+(?:the\s+)?([a-z0-9_\-\s]+)/i;
const BARE_EXECUTION_IMPERATIVE = /^(?:(?:ok(?:ay)?|yes|yeah|yep|sure|alright)[,! ]+)?(?:(?:go\s+ahead(?:\s+and)?|just|please)\s+)*(?:execute|run|do|fetch|look\s+up)\s+(?:it|that|this)(?:\s+now)?[.!]*$/i;

function ungroundedClarificationTask(cleaned) {
    return {
        kind: 'clarification',
        category: 'clarification',
        domain: 'general',
        title: 'Execution target required',
        description: cleaned,
        rawRequest: cleaned,
        needsClarification: true,
        clarificationError: 'execution_target_required',
        clarificationReply: 'What should I execute? Name the lookup, file, or task—there is no active proposal on the prior turn. No task was started.'
    };
}

export class InteractiveAgenticBridge {
    constructor(deps = {}) {
        this.system = deps.system || null;
        this.name = 'InteractiveAgenticBridge';
        this._activeSessions = new Map();
    }

    initialize(system) {
        this.system = system;
        console.log(`[${this.name}] ✅ Interactive Agentic Bridge active`);
    }

    /**
     * Inspects if an incoming message is an action directive or a confirmation to proceed.
     */
    isDirective(text = '', context = {}) {
        const cleaned = String(text || '').trim();
        if (!cleaned) return false;
        if (isDiscordTopicLookup(cleaned) || isTargetlessExecute(cleaned) || isDelegatedWebLookup(cleaned)) return true;

        if (EXPLICIT_COMMAND_PATTERN.test(cleaned)) return true;
        if (parseTestExecutionRequest(cleaned)) return true;

        // A continuation has no task of its own. Bind it to the most recent,
        // still-current proposal; if the user explicitly commanded "execute it" /
        // "do it now" with no proposal in scope, surface a fast clarification
        // instead of guessing or falling into tool-less inference.
        if (isContextualFollowup(cleaned)) {
            if (this._extractPriorProposal(context.runningHistory || [], context)) return true;
            return BARE_EXECUTION_IMPERATIVE.test(cleaned);
        }

        if (isExplicitGoalAuthorization(cleaned)) return true;

        const persistent = classifyPersistentTask(cleaned);
        if (persistent) return true;

        return false;
    }

    /**
     * Resolves the actionable task specification from input and conversational context.
     */
    resolveTask(text = '', context = {}) {
        const cleaned = String(text || '').trim();
        const lookup = resolveDiscordTopicLookup(cleaned, context);
        if (lookup) return lookup;
        const explicitCmd = cleaned.match(EXPLICIT_COMMAND_PATTERN);
        const inputToParse = explicitCmd ? explicitCmd[1].trim() : cleaned;
        const testRequest = parseTestExecutionRequest(explicitCmd && /^[/!]run\s/i.test(cleaned) ? `run ${inputToParse}` : inputToParse);
        if (testRequest) {
            const prior = testRequest.testFiles.length ? null : this._extractPriorProposal(context.runningHistory || [], context);
            return verificationTask(testRequest.testFiles.length ? testRequest.testFiles : prior?.testFiles || [], cleaned);
        }
        if (!explicitCmd && isContextualFollowup(cleaned)) {
            const prior = this._extractPriorProposal(context.runningHistory || [], context);
            if (!prior) {
                return BARE_EXECUTION_IMPERATIVE.test(cleaned) ? ungroundedClarificationTask(cleaned) : null;
            }
            const preserveRawObjective = prior.kind === 'research' || prior.kind === 'inspection';
            return {
                ...prior,
                rawObjective: prior.rawObjective || prior.description,
                description: preserveRawObjective ? (prior.rawObjective || prior.description) : `${cleaned}: ${prior.description}`,
                rawRequest: cleaned,
                isContinuation: true
            };
        }

        // 1. Direct command or explicit build/fix pattern
        const buildMatch = inputToParse.match(DIRECT_BUILD_PATTERN);
        if (buildMatch && !/^(?:it|that|this|them|those)(?:\s+now)?$/i.test(buildMatch[1].trim())) {
            const subject = buildMatch[1].trim();
            const slug = this._slugify(subject);
            return {
                kind: 'app_build',
                category: 'software_engineering',
                domain: 'software',
                title: `Develop ${subject}`,
                description: inputToParse,
                targetDir: `workspace/projects/${slug}`,
                expectedArtifact: `workspace/projects/${slug}/index.html`,
                rawRequest: cleaned
            };
        }

        const fixMatch = inputToParse.match(DIRECT_FIX_PATTERN);
        if (fixMatch && !/^(?:it|that|this|them|those)(?:\s+now)?$/i.test(fixMatch[1].trim())) {
            const subject = fixMatch[1].trim();
            return {
                kind: 'engineering',
                category: 'software_engineering',
                domain: 'system_repair',
                title: `Fix/Optimize ${subject}`,
                description: inputToParse,
                rawRequest: cleaned
            };
        }

        // 2. Persistent task classification
        const persistent = classifyPersistentTask(inputToParse);
        if (persistent) {
            const slug = this._slugify(persistent.request).slice(0, 30);
            const recentContext = this._extractRecentContext(context.runningHistory || [], context);
            const title = (persistent.kind === 'engineering' && recentContext?.title)
                ? recentContext.title
                : `${persistent.kind === 'app_build' ? 'Build' : 'Execute'}: ${persistent.request.slice(0, 60)}`;
            const description = recentContext
                ? `${persistent.request}\n\n[Context from conversation]:\n${recentContext.description}`
                : persistent.request;

            return {
                kind: persistent.kind,
                category: persistent.category || 'engineering',
                domain: persistent.domain || 'software',
                title,
                description,
                targetDir: persistent.kind === 'app_build' ? `workspace/projects/${slug}` : undefined,
                expectedArtifact: persistent.kind === 'app_build' ? `workspace/projects/${slug}/index.html` : undefined,
                rawRequest: cleaned
            };
        }

        // 3. Fallback explicit goal authorization
        if (isExplicitGoalAuthorization(cleaned)) {
            const recentContext = this._extractRecentContext(context.runningHistory || [], context);
            if (!recentContext && BARE_EXECUTION_IMPERATIVE.test(cleaned)) {
                return ungroundedClarificationTask(cleaned);
            }
            if (recentContext?.kind === 'research' || recentContext?.kind === 'inspection') {
                return {
                    kind: recentContext.kind,
                    category: recentContext.kind,
                    domain: recentContext.kind,
                    title: recentContext.title,
                    description: recentContext.description,
                    rawObjective: recentContext.description,
                    rawRequest: cleaned
                };
            }
            const title = recentContext?.title || `Autonomous Task: ${cleaned.slice(0, 60)}`;
            const description = recentContext
                ? `${cleaned}\n\n[Context from conversation]:\n${recentContext.description}`
                : cleaned;

            return {
                kind: 'engineering',
                category: 'software_engineering',
                domain: 'software',
                title,
                description,
                rawRequest: cleaned
            };
        }

        return null;
    }

    /**
     * Synthesizes a goal object with a valid contract for SomaAgenticExecutor.
     */
    createGoal(task, context = {}) {
        const id = `agentic-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const isAppBuild = task.kind === 'app_build';
        const expectedArtifact = task.expectedArtifact || (isAppBuild ? `${task.targetDir}/index.html` : undefined);
        const isAdmin = context.isAdmin === true;
        const source = isAdmin ? 'discord_admin' : (context.source || 'discord');
        if (task.kind === 'verification') {
            return { id, title: task.title, description: task.description, source, priority: isAdmin ? 95 : 50,
                category: 'verification', assignedTo: ['SomaAgenticExecutor'],
                metadata: { source, sourceChannelId: context.channelId || null, sourceMessageId: context.messageId || null,
                    isAdmin, isInteractiveSession: true, executionMode: 'general',
                    verificationRequest: { testFiles: [...task.testFiles] },
                    goalContract: { strict: true, allowedTools: ['run_tests'], allowedWritePaths: [] } } };
        }
        if (task.kind === 'research') {
            const goal = createReferenceResearchGoal({
                id,
                objective: task.rawObjective || task.description,
                corrections: []
            });
            goal.title = task.title || goal.title;
            if (task.conversationalLookup) {
                goal.metadata.publicLookupOnly = true;
                goal.metadata.lookupQuery = task.lookupQuery;
                goal.metadata.goalContract.allowedTools = publicLookupTools();
                if (task.curiosityThread) goal.metadata.curiosityThread = task.curiosityThread;
            }
            goal.priority = isAdmin ? 95 : 50;
            goal.source = source;
            goal.metadata = {
                ...goal.metadata,
                source,
                sourceChannelId: context.channelId || null,
                sourceMessageId: context.messageId || null,
                author: context.author || 'Owner',
                isAdmin,
                isInteractiveSession: true
            };
            return goal;
        }
        if (task.kind === 'inspection') {
            const goal = createInspectionGoal(task.rawObjective || task.description, source);
            goal.id = id;
            goal.title = task.title || goal.title;
            goal.priority = isAdmin ? 95 : 50;
            goal.metadata = {
                ...goal.metadata,
                source,
                sourceChannelId: context.channelId || null,
                sourceMessageId: context.messageId || null,
                author: context.author || 'Owner',
                isAdmin,
                isInteractiveSession: true
            };
            return goal;
        }

        const allowedWritePaths = isAdmin && (task.kind === 'engineering' || !task.targetDir)
            ? [
                'core/**',
                'server/**',
                'arbiters/**',
                'tests/**',
                'workspace/**',
                'workspace/projects/**',
                'data/**',
                'docs/**'
            ]
            : [
                task.targetDir ? `${task.targetDir}/**` : 'workspace/projects/**',
                'workspace/projects/**',
                'data/**',
                'docs/**',
                'research/**'
            ];

        const goalDescription = `[ACTION FIRST DIRECTIVE]: Ground locally first. Inspect local repository files (search_code, read_file, list_files) and run syntax or unit tests before attempting web searches. Make surgical edits to fulfill the task, verify with tests, and do not perform narrative busywork.\n\n${task.description}`;

        return {
            id,
            title: task.title,
            description: goalDescription,
            priority: isAdmin ? 95 : 50,
            source,
            category: task.category || 'software_engineering',
            assignedTo: ['SomaAgenticExecutor'],
            metadata: {
                source,
                sourceChannelId: context.channelId || null,
                sourceMessageId: context.messageId || null,
                author: context.author || 'Owner',
                isAdmin,
                targetDir: task.targetDir,
                isInteractiveSession: true,
                executionMode: 'active',
                expectedArtifact,
                goalContract: {
                    evidenceProfile: 'code',
                    evidenceRequired: ['summary', 'artifact'],
                    proof: ['changed file', 'syntax or build', 'tests'],
                    allowedTools: [
                        'read_file',
                        'write_file',
                        'modify_code',
                        'run_tests',
                        'verify_syntax',
                        'shell_exec',
                        'list_files',
                        'search_code',
                        'enter_worktree',
                        'exit_worktree',
                        'todo_write',
                        'web_fetch',
                        'web_search',
                        'web_scrape',
                        'browse_objective',
                        'browser',
                        'pulse_stage_code',
                        'record_observation',
                        'save_progress',
                        'launch_project_server'
                    ],
                    allowedWritePaths
                }
            }
        };
    }

    /**
     * Executes the task interactively in Discord, delivering progress and the final receipt.
     */
    async handleDiscordDirective(msg, text, context = {}, boundLookup = null) {
        // Enforce verified administrator authorization
        if (context.isAdmin !== true) {
            await msg.reply('⚠️ **Access Denied:** Autonomous execution directives require verified administrator authorization.').catch(() => {});
            return { handled: true, error: 'admin_required', authorized: false };
        }

        const rsiRead = boundLookup === somaRsiInspection;
        const task = rsiRead || (boundLookup?.conversationalLookup && boundLookup.kind === 'research') ? boundLookup : this.resolveTask(text, context);
        if (!task) return { handled: false };
        if (task.needsClarification) {
            const reply = task.clarificationReply || 'Which test should I run? Name the test file, or reply to a current proposal naming it. No task was started.';
            await msg.reply(reply);
            return { handled: true, error: task.clarificationError || 'test_target_required', task };
        }

        const system = context.system || this.system;
        const executor = system?.agenticExecutor;
        if (!executor && !rsiRead) {
            await msg.reply('⚠️ **Agentic Executor Offline:** The autonomous ReAct execution engine is not initialized.').catch(() => {});
            return { handled: true, error: 'executor_offline' };
        }
        const store = system?.executionJobStore;
        if (!store?.createJob || !store?.getJob || !msg.id || !msg.author?.id) {
            await msg.reply('A durable execution store and message/owner identity are required. No task was started.');
            return { handled: true, error: 'durable_execution_unavailable' };
        }
        const isReadOnlyTask = task.kind === 'research' || task.kind === 'inspection';
        if (!isReadOnlyTask) {
            let preflight;
            try { preflight = await preflightDiscordEngineering({ root: store.root || process.cwd(), request: task.description }); }
            catch (error) {
                await msg.reply(`Target validation failed: ${error.message}. No task was started.`);
                return { handled: true, error: 'target_preflight_failed' };
            }
            if (!preflight.ok) { await msg.reply(preflight.reply); return { handled: true, error: 'target_preflight_failed' }; }
        }
        const jobId = `discord-action-${crypto.createHash('sha256').update(`${msg.channelId}:${msg.author.id}:${msg.id}`).digest('hex').slice(0, 32)}`;
        const existing = store.getJob(jobId);
        if (existing) {
            if (existing.metadata?.conversationTask?.role === 'verification') {
                system.conversationTasks?.finishVerification(existing.metadata.conversationTask, jobId,
                    { ...existing, state: existing.status }, store.jobsDir ? path.join(store.jobsDir, `${jobId}.json`) : null);
            }
            await msg.reply(`Existing job \`${jobId}\`: ${existing.status}. This message was not executed twice.`);
            return { handled: true, job: existing, deduplicated: true };
        }

        const goal = this.createGoal(task, {
            channelId: msg.channelId,
            messageId: msg.id,
            author: msg.author?.username || 'user',
            isAdmin: true
        });
        goal.id = jobId;
        goal.metadata.jobManaged = true;
        if (rsiRead) Object.assign(goal.metadata, {inspectionScope:'soma_rsi_source', inspectionOfferId:context.inspectionOfferId || null});
        if (task.conversationalLookup && context.lookupOfferId) goal.metadata.lookupOfferId = context.lookupOfferId;
        goal.metadata.requestedById = msg.author.id;
        const tasks = system.cognitiveRuntime?.conversationTasks || system.conversationTasks;
        const input = { message: text, sessionId: `discord:${msg.channelId}:${msg.author.id}`,
            options: { conversationActor: conversationActorFromDiscord({ userId: msg.author.id, guildId: msg.guildId,
                channelId: msg.channelId, isAdmin: context.isAdmin === true }) } };
        if (task.kind === 'verification') {
            const parent = tasks?.beginVerification(input, jobId, task.testFiles);
            if (parent) goal.metadata.conversationTask = parent;
        }
        const jobMode = task.kind === 'verification' ? 'general' : isReadOnlyTask ? 'inspect' : 'modify';
        store.createJob({ jobId, goalId: goal.id, task: task.description, mode: jobMode, source: 'discord',
            metadata: { ...goal.metadata, interactiveExecution: true } });
        const controller = new AbortController();
        const forwardAbort = () => controller.abort(context.signal.reason);
        if (context.signal?.aborted) forwardAbort();
        else context.signal?.addEventListener('abort', forwardAbort, { once: true });
        this._activeSessions.set(jobId, { controller, channelId: msg.channelId, userId: msg.author.id });

        // Send initial acknowledgment in Discord
        const targetLabel = task.kind === 'research'
            ? 'Live Web & Reference Sources'
            : task.kind === 'inspection'
                ? 'Read-Only Workspace Inspection'
                : (task.targetDir || 'SOMA System Codebase');
        try {
            await msg.reply(rsiRead ? "I'll read the self-improvement entry points and bring the relevant lines back here." : task.curiosityThread ? `I picked this question: ${task.topic} ${task.curiosityThread.why} I'll look for a source.` : task.conversationalLookup ? `I’m looking up ${task.topic}. I’ll bring the source back here.` : [
                `⚡ **Autonomous Agentic Task Initiated**`,
                `> **Task**: ${goal.title}`,
                `> **Job**: ${jobId}`,
                `> **Target**: ${targetLabel}`,
                `> **Engine**: SomaAgenticExecutor (ReAct Loop)`,
                `*Reasoning and executing step-by-step...*`
            ].join('\n'));
        } catch {}

        const startTime = Date.now();
        let result = null;
        const heartbeat = setInterval(() => { try { store.touchHeartbeat(jobId); } catch (error) { controller.abort(error); } }, 15000);
        heartbeat.unref?.();

        try {
            store.updateJob(jobId, { status: 'executing' });
            if (rsiRead) {
                result = await runSomaRsiInspection(store.root || process.cwd(), controller.signal);
            } else {
                const executionHost = task.kind === 'research' && typeof executor.forkReferenceResearch === 'function'
                ? executor.forkReferenceResearch()
                : task.kind === 'inspection' && typeof executor.forkReadOnlyInspection === 'function'
                    ? executor.forkReadOnlyInspection()
                    : executor;
                result = await executionHost.execute(goal, { interactive:true, signal:controller.signal });
            }
        } catch (err) {
            result = {
                state: 'failed',
                error: err.message
            };
        } finally { clearInterval(heartbeat); }
        result ||= { state: 'incomplete', error: 'Executor returned no result' };

        this._activeSessions.delete(jobId);
        context.signal?.removeEventListener('abort', forwardAbort);

        const durationSec = Math.round((Date.now() - startTime) / 1000);
        const completed = !controller.signal.aborted && !result.error && result.state === 'completed'
            && result.verification?.passed === true && result.evidence?.length > 0;
        const status = controller.signal.aborted ? 'cancelled' : completed ? 'completed'
            : ['blocked', 'failed', 'cancelled', 'incomplete'].includes(result.state) ? result.state : 'incomplete';
        const summary = !completed && result.state === 'completed'
            ? 'The executor reported completion without sufficient verified evidence. No completed repair is established.'
            : String(result.summary || result.result || result.error || 'No verified completion.');
        result = { ...result, state: status, success: completed,
            summary, result: summary,
            stopReason: controller.signal.aborted ? 'operator_cancelled' : result.stopReason || (completed ? 'verified' : 'missing_completion_evidence') };
        const toolsUsed = result.toolsUsed || [];

        // Build completion receipt card
        const responseLines = [
            completed ? `✅ **Task Completed** (${durationSec}s)` : `⚠️ **Task ${result.state || 'Finished'}** (${durationSec}s)`,
            `> **Task**: ${goal.title}`,
            `> **Job**: ${jobId}`,
            `> **Status**: \`${result.state || (completed ? 'completed' : 'failed')}\``,
        ];

        if (toolsUsed.length > 0) {
            responseLines.push(`> **Tools Executed**: ${toolsUsed.map(t => `\`${t}\``).join(', ')}`);
        }

        if (result.result) {
            responseLines.push(`\n**Outcome:**\n${String(result.result).slice(0, 1200)}`);
        } else if (result.error) {
            responseLines.push(`\n**Details:**\n${String(result.error).slice(0, 800)}`);
        }

        if (task.targetDir) {
            responseLines.push(`\n📁 **Project Workspace**: \`${task.targetDir}\``);
        }

        const readUrl = task.conversationalLookup && (result.evidence?.find(e => e.result?.evidenceType === 'web_content' && e.result.url === result.curiositySourceUrl)
            || result.evidence?.find(e => e.result?.evidenceType === 'web_content'))?.result.url;
        const lookupText = summary.split('\n\nRead web sources:')[0];
        const lookupSteps = task.conversationalLookup && Array.isArray(result.observations) ? result.observations : [];
        const failedReads = lookupSteps.filter(o => ['web_fetch','fetch_url','web_scrape'].includes(o.tool) && o.outcome?.ok === false).length;
        const searchFailed = lookupSteps.some(o => ['web_search','brave_search','library_web_search'].includes(o.tool) && o.outcome?.ok === false);
        const partialRead = lookupSteps.find(o => o.outcome?.ok && o.result?.evidenceType === 'web_content' && o.result?.contentHash && /^https?:\/\//.test(o.result.url));
        const blocker = partialRead ? (result.stopReason === 'model_unavailable' ? ' I read the page, but the model was unavailable to summarize it.' : ' I read a page but could not verify a final answer.') + '\nPage read: ' + partialRead.result.url
            : failedReads ? ` I tried ${failedReads} page ${failedReads === 1 ? 'read' : 'reads'} without getting readable content.`
            : searchFailed ? ' The search provider returned an error.' : '';
        const recordedTools = [...new Set([...toolsUsed, ...(result.toolResults || []).map(step => step.tool),
            ...(result.observations || []).map(step => step.tool)].filter(Boolean))];
        const stopped = result.stopReason === 'tests_failed' ? 'The test ran and failed.'
            : result.stopReason === 'executor_busy' ? 'The executor was busy, so this attempt stopped.'
            : status === 'cancelled' ? 'This attempt was cancelled.'
            : recordedTools.length ? "This attempt stopped before I could verify the result."
            : "I stopped before I could verify any work.";
        const next = status === 'cancelled' ? '' : result.continuationFile ? ' A progress record is available for a deliberate retry.'
            : result.stopReason === 'tests_failed' ? ' The next step is to inspect the failing assertion before changing code.'
            : !recordedTools.length && /^(?:(?:ok(?:ay)?|yes)[, ]+)?(?:execute|run|do)(?: (?:then|it|that|now))*[.!]?$/i.test(text.trim())
                ? ' What did you want me to look up or run? Name the topic or test so I can start the right job.'
            : result.stopReason === 'executor_busy' ? ' Retry once the current job finishes.'
            : task.kind === 'verification' ? ' The next step is to check the test output.'
            : recordedTools.length ? ' Check the recorded tool results before retrying; some work may already have happened.'
            : ' The next step is to check why the executor stopped before its first tool call.';
        const terminal = rsiRead && !controller.signal.aborted ? (result.error ? 'I could not finish reading the self-improvement files. No inspection was verified.' : summary) : task.conversationalLookup
            ? (completed && typeof readUrl === 'string' && readUrl.length < 1800
                ? lookupText.slice(0, 1980 - readUrl.length) + '\n\nSource: ' + readUrl
                : status === 'cancelled' ? 'Lookup cancelled.' : "I couldn't bring back a source-backed answer for that lookup." + blocker)
            : completed ? responseLines.join('\n')
            : `${stopped} ${recordedTools.length ? 'Recorded tools: ' + recordedTools.join(', ') + '.' : 'No tool call was recorded.'}${next}`;
        const finalContent = redactText(terminal).slice(0,2000);
        const eventType = completed ? 'execution_complete' : 'execution_' + status;
        const nonce = crypto.createHash('sha256').update(jobId + '_' + eventType).digest('hex').slice(0,24);
        store.updateJob(jobId, { ...result, status, verification:{...(result.verification || {}),passed:completed},
            discordFinal:{ content:finalContent, eventType, nonce } });
        if (goal.metadata.conversationTask?.role === 'verification') {
            tasks?.finishVerification(goal.metadata.conversationTask, jobId, result,
                store.jobsDir ? path.join(store.jobsDir, `${jobId}.json`) : null);
        }
        let sent;
        try {
            sent = await msg.reply({content:finalContent, allowedMentions:{parse:[],repliedUser:true}, nonce, enforceNonce:true});
        } catch { /* Retry delivery, never execution. */ }
        if (!sent?.id) store.queueNotification(jobId,eventType,{status});
        else store.updateJob(jobId, { reporting: { ...store.getJob(jobId).reporting, discord:'delivered', discordMessageId:sent.id } });

        return { handled: true, goal, result };
    }

    cancelSession({ channelId, userId, jobId } = {}) {
        const active = [...this._activeSessions].filter(([id, session]) => session.channelId === channelId
            && session.userId === userId && (!jobId || id === jobId));
        if (active.length !== 1) return null;
        const [id, session] = active[0];
        session.controller.abort(new Error('Discord owner requested cancellation'));
        return id;
    }

    _extractPriorProposal(history = [], context = {}) {
        if (!Array.isArray(history) || history.length === 0) return null;
        const msg = history.at(-1);
        if (!msg?.bot && !msg?.isSelf) return null;
        if (context.selfUserId && msg.authorId !== context.selfUserId) return null;
        const human = history.slice(0, -1).reverse().find(row => !row.bot && !row.isSelf);
        if (context.userId && human?.authorId !== context.userId) return null;
        const createdAt = Number(msg.createdAt);
        if ((context.selfUserId || context.userId) && (!Number.isFinite(createdAt) || createdAt <= 0)) return null;
        if (Number.isFinite(createdAt) && createdAt > 0 && (Date.now() - createdAt > 10 * 60_000 || createdAt - Date.now() > 2 * 60_000)) return null;
        {
            const content = String(msg.content || '');
            if (!/\b(?:shall we|would you like|want to|should i|i can|let['’]?s|let us|i['’]?ll|i will|we can|propos(?:e|ed)|suggest|hold on)\b/i.test(content)) return null;
            const testFiles = testFilesInText(content).filter(isTestFileTarget);
            if (testFiles.length && /\b(?:run|execute|rerun)\b/i.test(content)) return verificationTask(testFiles, content);

            // Live research / weather / web lookup proposal
            const recentHumans = history.slice(-8).reverse().filter(row => !row.bot && !row.isSelf
                && (!context.userId || row.authorId === context.userId)
                && (!Number.isFinite(Number(row.createdAt)) || Number(row.createdAt) <= 0
                    || (Date.now() - Number(row.createdAt) <= 10 * 60_000 && Number(row.createdAt) <= Date.now() + 2 * 60_000)));
            const researchHuman = recentHumans.find(row => isReferenceResearchRequest(row.content));
            const botOffersLiveLookup = /\b(?:weather|forecast|temperature|weather api|fetch (?:that|the latest) (?:info|data)|search the web|look (?:that|it) up|check (?:the )?(?:current |local |today['’]?s )?(?:weather|forecast|news|price|score))\b/i.test(content)
                || isLiveWeatherRequest(content);
            if ((researchHuman && (botOffersLiveLookup || !/\b(?:fix|edits?|changes?|refactor|build|create|cache)\b/i.test(content))) || botOffersLiveLookup) {
                const rawObjective = String(researchHuman?.content || (human?.content ? `${human.content} (${content})` : content)).trim();
                const shortLabel = String(researchHuman?.content || content).replace(/\s+/g, ' ').trim().slice(0, 56);
                return {
                    kind: 'research',
                    category: 'research',
                    domain: 'research',
                    title: `Live Lookup: ${shortLabel}`,
                    description: rawObjective,
                    rawObjective
                };
            }

            // Read-only workspace inspection proposal
            if (human?.content && isInvestigationRequest(human.content)
                && !/\b(?:fix|edits?|changes?|step budget|attachment|adapter|scheduler|refactor|optimi[sz]|build|create|cache)\b/i.test(content)) {
                const rawObjective = String(human.content).trim();
                return {
                    kind: 'inspection',
                    category: 'inspection',
                    domain: 'inspection',
                    title: `Inspect: ${rawObjective.slice(0, 56)}`,
                    description: rawObjective,
                    rawObjective
                };
            }

            // Cache size proposal
            if (/\b(?:increas(?:e|ing)|adjust(?:ing)?|optimi[sz](?:e|ing))\s+(?:the\s+)?cache(?:\s+size)?\b/i.test(content)) {
                return {
                    kind: 'engineering',
                    category: 'software_engineering',
                    domain: 'system_optimization',
                    title: 'Optimize and Increase Cache Size',
                    description: 'Adjust and optimize internal cache settings for faster data access and lower latency.'
                };
            }

            // Build proposal
            const buildMatch = content.match(/\b(?:build|create|develop|code)\s+(?:a\s+|an\s+)?([a-z0-9_\-\s]{3,30})/i);
            if (buildMatch) {
                const subject = buildMatch[1].trim();
                const slug = this._slugify(subject);
                return {
                    kind: 'app_build',
                    category: 'software_engineering',
                    domain: 'software',
                    title: `Develop ${subject}`,
                    description: `Develop ${subject} as proposed in conversation`,
                    targetDir: `workspace/projects/${slug}`,
                    expectedArtifact: `workspace/projects/${slug}/index.html`
                };
            }

            // General proposal: "I'll queue up the task to..."
            const queueMatch = content.match(/queue\s+(?:up\s+)?(?:the\s+task\s+to\s+)?(.+?)(?:\.|$|\n)/i);
            if (queueMatch) {
                const desc = queueMatch[1].trim();
                return {
                    kind: 'engineering',
                    category: 'software_engineering',
                    domain: 'software',
                    title: `Autonomous Task: ${desc.slice(0, 50)}`,
                    description: desc
                };
            }

            // Architectural / engineering plan proposal (e.g. "First we'll increase step budget... Then adjust prompt...")
            if (/\b(?:fix|edits?|changes?|step budget|attachment|adapter|scheduler|refactor|optimi[sz]|queue|grounding)\b/i.test(content)) {
                const summary = content.length > 70 ? `${content.slice(0, 65).trim()}...` : content;
                return {
                    kind: 'engineering',
                    category: 'software_engineering',
                    domain: 'software',
                    title: `Implement Proposed Engineering Fix: ${summary.slice(0, 50)}`,
                    description: `Implement proposed changes from prior turn:\n${content}`
                };
            }
        }

        return null;
    }

    _extractRecentContext(history = [], context = {}) {
        if (!Array.isArray(history) || history.length === 0) return null;
        for (let i = history.length - 1; i >= 0 && i >= history.length - 6; i--) {
            const msg = history[i];
            if (msg.bot || msg.isSelf) continue;
            if (context.userId && (msg.authorId !== context.userId
                || !Number.isFinite(Number(msg.createdAt)) || Date.now() - Number(msg.createdAt) > 10 * 60_000
                || Number(msg.createdAt) > Date.now() + 2 * 60_000)) continue;
            const content = String(msg.content || '').trim();
            if (content.length < 12) continue;
            if (isReferenceResearchRequest(content)) {
                return {
                    kind: 'research',
                    title: `Live Lookup: ${content.slice(0, 56)}`,
                    description: content.slice(0, 1000)
                };
            }
            if (isInvestigationRequest(content)) {
                return {
                    kind: 'inspection',
                    title: `Inspect: ${content.slice(0, 56)}`,
                    description: content.slice(0, 1000)
                };
            }
            if (content.length < 20) continue;
            // Look for technical discussion about codebase, architecture, bugs, adapters, or fixes
            if (/\b(?:attachment|adapter|discord|step budget|governor|scheduler|queue|thought-network|q-learning|ledger|drift|refactor|error|bug|issue|fail|broken)\b/i.test(content)) {
                return {
                    kind: 'engineering',
                    title: `Execute: Resolve ${content.slice(0, 50).replace(/[^a-zA-Z0-9_\-\s]/g, '').trim()}`,
                    description: content.slice(0, 1000)
                };
            }
        }
        return null;
    }

    _slugify(text = '') {
        return String(text || 'project')
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'project';
    }
}

export const interactiveAgenticBridge = new InteractiveAgenticBridge();
export default interactiveAgenticBridge;
