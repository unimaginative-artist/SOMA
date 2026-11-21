import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { classifyAuroraIntent } from './aurora/IntentSchema.js';
import { auroraRoutingEnabled, creativeCloudAllowed } from './aurora/PolicyPreRouter.js';
import { GOVERNED_AURORA_REPLY } from './aurora/ReplyAuthority.js';
import { createInspectionGoal, simpleInspectionAction, isPastedCode, isInvestigationRequest } from './ExecutionProtocol.js';
import { ConversationTaskState } from './ConversationTaskState.js';
import { prepareConversationTask, executeConversationTask } from './ConversationTaskExecution.js';
import { fileDiscoveryRequest } from './FileDiscoveryRequest.js';
import { getComputerFileDiscovery } from './ComputerFileDiscovery.js';
import { continuityScope } from './ConversationContinuity.js';
import { isReferenceResearchRequest, createReferenceResearchGoal, referenceResearchRequirements } from './ReferenceResearch.js';

const EXTERNAL_ACTION_INTENT = /\b(build|implement|fix|change|modify|edit|run|execute|install|deploy|test|research|investigate|organize)\b/i;
const ACTION_TARGET = /\b(file|folder|code|change|repo(?:sitory)?|project|app|service|server|test|script|command|terminal|browser|dataset|document|spreadsheet|system|bug|issue|workspace)\b/i;
const EXPLICIT_WRITE_TARGET = /\b(write|create)\b[\s\S]{0,40}\b(file|code|script|test|document|spreadsheet|email|report)\b/i;
const TRADING_INTENT = /\b(trad(?:e|ing)|stock|crypto|forex|option|portfolio|position|order|ticker|market|backtest|alpaca|buy|sell|stop[- ]?loss|take[- ]?profit)\b/i;
const EMBODIMENT_INTENT = /\b(robot|motor|servo|actuator|sensor|lidar|camera|body|physical|move forward|turn left|turn right|emergency stop)\b/i;
const GRAPH_RETRIEVAL_TIMEOUT_MS = Math.max(100, Number(process.env.SOMA_GRAPH_RETRIEVAL_TIMEOUT_MS || 1500));

function requestsAction(message = '') {
    const value = String(message || '').trim();
    return /^(?:please\s+)?(?:build|implement|fix|change|modify|edit|run|execute|install|deploy|test|research|investigate|organize|write|create)\b/i.test(value)
        || /^(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:build|implement|fix|change|modify|edit|run|execute|install|deploy|test|research|investigate|organize|write|create)\b/i.test(value)
        || /\bI\s+(?:want|need|would like)\s+you\s+to\s+(?:build|implement|fix|change|modify|edit|run|execute|install|deploy|test|research|investigate|organize|write|create)\b/i.test(value);
}

function textOf(value) {
    if (typeof value === 'string') return value;
    return value?.text || value?.response || value?.result || value?.output || '';
}

function resumedDiscovery(task, correction) {
    return task.discovery?.cursor && /^(?:keep (?:going|looking)|continue|search (?:the )?rest|look further|more results)\b/i.test(correction)
        ? { cursor: task.discovery.cursor } : null;
}

/**
 * The authoritative perceive -> decide -> act -> observe transaction boundary.
 * Models may propose; only tool receipts and external checks establish outcomes.
 */
export class CognitiveRuntime {
    constructor({ ledgerPath = 'SOMA/cognitive-transactions.jsonl', logger = console } = {}) {
        this.ledgerPath = path.resolve(ledgerPath);
        this.logger = logger;
        this.system = null;
        this.conversationTasks = new ConversationTaskState({ filePath: path.join(path.dirname(this.ledgerPath), 'conversation-tasks.json') });
    }

    initialize(system) {
        this.system = system;
        system.conversationTasks = this.conversationTasks;
        return this;
    }

    classify(input = {}) {
        const message = String(input.message || '').replace(/^(?:new task|separate task)\s*:\s*/i, '');
        if (isPastedCode(message) && !input.forceAgentic) return { lane: 'inference', domain: 'general' };
        const creative=classifyAuroraIntent(message);
        const explicitFileTarget=/\b(?:to|into|as)\s+(?:the\s+)?(?:file\s+)?(?:[\w.-]+[/\\])*[\w.-]+\.(?:js|cjs|mjs|ts|py|md|txt|json)\b|\b(?:save|modify|edit|delete)\s+(?:the\s+)?file\b/i.test(message);
        if(auroraRoutingEnabled()&&!input.forceAgentic&&!explicitFileTarget&&(creative.confidence>=.85||creative.clarification)
            &&['creative_writing','story_editing','continuity_audit','roleplay'].includes(creative.domain)) {
            return {lane:'inference',domain:creative.domain};
        }
        if (isReferenceResearchRequest(message)) return { lane: 'agentic', domain: 'research' };
        if (fileDiscoveryRequest(message)) return { lane: 'agentic', domain: 'inspection' };
        if (simpleInspectionAction(message)) return { lane: 'agentic', domain: 'inspection' };
        if (input.domain === 'trading' || TRADING_INTENT.test(message)) return { lane: 'specialist', domain: 'trading' };
        if (input.domain === 'embodiment' || EMBODIMENT_INTENT.test(message)) return { lane: 'specialist', domain: 'embodiment' };
        if (isInvestigationRequest(message)) return { lane: 'agentic', domain: 'inspection' };
        const groundedAction = requestsAction(message) && (
            (EXTERNAL_ACTION_INTENT.test(message) && ACTION_TARGET.test(message)) ||
            EXPLICIT_WRITE_TARGET.test(message)
        );
        if (input.forceAgentic || groundedAction) return { lane: 'agentic', domain: 'general' };
        return { lane: 'inference', domain: 'general' };
    }

    async run(input = {}) {
        if (!this.system) throw new Error('CognitiveRuntime is not initialized');
        const startedAt = Date.now();
        const id = crypto.randomUUID();
        const preparedTask = prepareConversationTask(this, input, this.classify(input));
        input = preparedTask.input;
        const classification = preparedTask.classification;
        const conversationOnly = Boolean(input.options?.conversationVoice && classification.lane === 'inference');
        await this.system.beingKernel?.beginTurn?.({
            message: conversationOnly || input.options?.personalContinuity ? `Conversation on ${input.options.sourceChannel || 'chat'}` : input.message,
            channel: input.options?.sourceChannel || 'cognitive_runtime',
            userId: input.userId || input.options?.userId || null
        });
        const environmentBefore = classification.lane !== 'inference'
            ? await this.system.desktopWorldModel?.observe?.({ reason: `before:${classification.domain}` }).catch(() => null)
            : null;
        const before = await this._snapshot();
        const transaction = { id, startedAt, classification, input: this._safeInput(input), before, environmentBefore };

        if (!conversationOnly && !input.options?.personalContinuity && classification.domain !== 'research') this.system.workingMemory?.setPreoccupation?.(String(input.message || '').slice(0, 200));

        try {
            const decision = await this._decide(input, classification, before);
            if (input.conversationTask && !input.taskStatusRequest && input.trustedActionAuthority === true) this.conversationTasks.record(input, input.conversationTask, decision.result);
            if (input.conversationTask && decision.result && typeof decision.result === 'object') {
                const task = this.conversationTasks.prior(input) || input.conversationTask;
                decision.result.conversationTask = { id: task.id, revision: task.revision, phase: task.phase, state: task.state, goalId: task.goalId || null };
            }
            const observed = this._observe(decision, classification);
            const after = await this._snapshot();
            Object.assign(transaction, { decision, observed, after, finishedAt: Date.now(), durationMs: Date.now() - startedAt });
            await this._record(transaction);
            const integrate = async () => {
                // Source passages may contain Keeper secrets. Keep them in the
                // scoped chat receipts, out of shared learning and self-narration.
                if (classification.domain === 'research' || input.options?.personalContinuity) {
                    await this._publishState(transaction).catch(() => {});
                    return;
                }
                await this._learn(transaction);
                await this.system.beingKernel?.recordTransaction?.(transaction);
                await this.system.agencyMetrics?.record?.(transaction).catch(() => {});
                await this._publishState(transaction).catch(() => {});
            };
            // Keep the durable transaction and authority boundary on the request path.
            // Conversational learning can finish after speaking; action transactions still await it.
            if (input.options?.conversationVoice && decision.kind === 'inference') {
                setImmediate(() => integrate().catch(error => this.logger.warn(`[CognitiveRuntime] Conversation integration: ${error.message}`)));
            } else await integrate();
            return this._toBrainResult(transaction);
        } catch (error) {
            Object.assign(transaction, { error: error.message, finishedAt: Date.now(), durationMs: Date.now() - startedAt });
            await this._record(transaction).catch(() => {});
            await this.system.beingKernel?.recordTransaction?.(transaction).catch(() => {});
            await this.system.agencyMetrics?.record?.(transaction).catch(() => {});
            await this._publishState(transaction).catch(() => {});
            throw error;
        }
    }

    async _decide(input, classification, state) {
        if (classification.lane === 'agentic' && input.trustedActionAuthority !== true) {
            return { kind: 'agentic', result: { done: false, success: false, state: 'blocked', stopReason: 'operator_required',
                text: 'Tool execution requires authenticated operator access.' } };
        }
        if (input.taskStatusRequest || input.conversationTask?.phase === 'engineering') {
            return { kind: 'agentic', result: await executeConversationTask(this, input) };
        }
        if (classification.domain === 'research') {
            if (input.options?.conversationActor?.owner !== true) return { kind: 'agentic', result: { done: false, success: false, state: 'blocked', stopReason: 'operator_required', text: 'Reference library access requires authenticated owner access.' } };
            if (referenceResearchRequirements(input.conversationTask || { objective: input.message }).saved && input.options?.conversationActor?.private !== true) return { kind: 'agentic', result: { done: false, success: false, state: 'blocked', stopReason: 'private_library_required', text: 'Reference-library research requires the owner’s private chat.' } };
            const host = this.system.agenticExecutor?.forkReferenceResearch?.();
            if (!host) return { kind: 'agentic', result: { done: false, state: 'blocked', text: 'Reference research execution is unavailable.' } };
            const task = input.conversationTask || this.conversationTasks.create(input, 'research');
            this._referenceRuns ||= new Map();
            const key = task.scope || task.id;
            this._referenceRuns.get(key)?.abort();
            if (task.cancelRequested) return { kind: 'agentic', result: { done: false, state: 'cancelled', text: 'Research cancelled. Files already saved remain in the library.' } };
            const controller = new AbortController(); this._referenceRuns.set(key, controller);
            const signal = input.options?.signal ? AbortSignal.any([controller.signal, input.options.signal]) : controller.signal;
            const goal = createReferenceResearchGoal(task, this.system.curiosityMind);
            try {
                const result = await host.execute(goal, { signal, onProgress: input.options?.onProgress });
                return { kind: 'agentic', goal, result: { ...result, text: result.summary || result.result, taskId: task.id } };
            } finally { if (this._referenceRuns.get(key) === controller) this._referenceRuns.delete(key); }
        }
        if (classification.lane === 'specialist' && this.system.specialistRegistry?.has(classification.domain)) {
            const specialist = await this.system.specialistRegistry.run(classification.domain, input, {
                state,
                actionAuthorized: input.trustedActionAuthority === true,
                domainStatus: classification.domain === 'trading' ? this.system.tradingPerformanceGuard?.getStatus?.() || null : null,
                infer: runtimeContext => this._infer(input, runtimeContext).then(decision => decision.result)
            });
            return { kind: specialist.kind, result: specialist.result, specialistReceipt: specialist.receipt };
        }

        // Trading remains owned by its purpose-built market/risk/execution stack.
        if (classification.domain === 'trading') {
            return this._infer(input, { state, specialistDomain: 'trading' });
        }

        if (classification.domain === 'embodiment') {
            // Natural language never directly becomes motor commands. Only a typed
            // action from a trusted caller reaches the embodiment boundary.
            if (input.embodimentAction) {
                const result = await this.system.embodimentRuntime?.execute(input.embodimentAction);
                return { kind: 'agentic', result: { ...result, toolsUsed: ['embodiment_execute'], observations: [result] } };
            }
            return this._infer(input, { state, specialistDomain: 'embodiment', embodiment: this.system.embodimentRuntime?.getStatus?.() || null });
        }

        if (classification.lane === 'agentic') {
            if (classification.domain === 'inspection') {
                if (input.trustedActionAuthority !== true) return { kind: 'agentic', result: { done: false, success: false, state: 'blocked', stopReason: 'operator_required', text: 'Workspace inspection requires authenticated operator access.' } };
                if (!this.system.agenticExecutor?.execute) return { kind: 'agentic', result: { done: false, success: false, state: 'blocked', stopReason: 'executor_unavailable', text: 'The execution service is unavailable; no inspection ran.' } };
                // Read-only work must not inherit the mutable state or busy lock
                // of an unrelated engineering run. The fork enforces inspect
                // mode and keeps the existing path/tool restrictions.
                const inspectionHost = this.system.agenticExecutor.forkReadOnlyInspection?.()
                    || this.system.agenticExecutor;
                const task = input.inspectionTask;
                const goal = createInspectionGoal(task?.objective || input.message, input.options?.sourceChannel || 'user');
                const humanTurns = (input.options?.history || []).filter(turn => turn.role === 'user').map(turn => turn.content)
                    .slice(-8).map(turn => String(turn).slice(0, 2000));
                goal.metadata.conversationTask = { ...task, humanTurns,
                    instruction: 'The objective remains active. Apply the latest human correction. Earlier receipts are historical context; inspect current sources before citing them.' };
                goal.metadata.origin = input.options?.origin === 'background' ? 'background' : 'interactive';
                // Root selection is a server decision. The model cannot nominate an
                // arbitrary host root through tool arguments or conversation state.
                const root = this.system.agenticExecutor.inspectionRoot || process.cwd();
                const latestScope = [task?.objective || '', ...(task?.corrections || [])].reverse().find(text => /\b(?:the stack|soma workspace)\b/i.test(text));
                const stack = latestScope && /\bthe stack\b/i.test(latestScope);
                const inspectionRoot = stack && input.options?.conversationActor?.owner === true ? path.resolve(root, '..') : root;
                task.workspace = inspectionRoot;
                goal.metadata.conversationTask.workspace = inspectionRoot;
                const currentTask = [task.objective, ...(task.corrections || [])].join('\n');
                const latestCorrection = task.corrections?.at(-1) || '';
                let discoveryRequest = fileDiscoveryRequest(latestCorrection) || fileDiscoveryRequest(task.objective);
                const pathPattern = /\b[\w./\\-]+\.(?:[cm]?js|jsx|tsx?|py|json|md|txt)\b/gi;
                const explicitPaths = latestCorrection.match(pathPattern) || String(task.objective).match(pathPattern) || [];
                const directory = latestCorrection.match(/\b(?:look|search|check)\s+(?:in|under)\s+([\w./\\-]+)/i)?.[1];
                goal.metadata.inspectionRequirements = {
                    requireSourceRead: !discoveryRequest && !simpleInspectionAction(task.objective) && /\b(?:source|code|module|repo(?:sitory)?|worker|behavio[u]?r|failure)\b/i.test(currentTask),
                    requiredPaths: discoveryRequest ? [] : [...new Set(explicitPaths)], directory: discoveryRequest ? null : directory || null,
                };
                const computerAccess = input.options?.conversationActor?.owner === true ? {
                    service: getComputerFileDiscovery(this.system), signal: input.options?.signal,
                    ownerId: `${continuityScope(input.options.conversationActor)}:${input.sessionId || 'chat'}`,
                } : null;
                const correctedLocation = latestCorrection.match(/\b(?:look|search|check)\s+(?:in|under)\s+(?:["'`]([^"'`]+)["'`]|(.+?))\s*[.!?]*$/i);
                const location = (correctedLocation?.[1] || correctedLocation?.[2] || '').trim();
                if (discoveryRequest && computerAccess && location) {
                    const known = /^(?:my\s+)?(desktop|documents|downloads)$/i.exec(location);
                    const correctedRoot = path.isAbsolute(location) ? location : known ? path.join(computerAccess.service.home, known[1][0].toUpperCase() + known[1].slice(1).toLowerCase())
                        : /^the stack$/i.test(location) ? path.resolve(root, '..') : /^max$/i.test(location) ? path.resolve(root, '..', 'MAX') : path.resolve(root, location);
                    discoveryRequest = { ...discoveryRequest, root: correctedRoot };
                } else if (discoveryRequest && latestCorrection && latestScope) discoveryRequest = { ...discoveryRequest, root: inspectionRoot };
                const resumeDiscovery = location ? null : resumedDiscovery(task, latestCorrection);
                const initialAction = computerAccess && (resumeDiscovery || discoveryRequest) ? { tool: 'computer_search', args: resumeDiscovery || discoveryRequest } : null;
                const result = await inspectionHost.execute(goal, { signal: input.options?.signal, inspectionRoot, computerAccess, initialAction,
                    ...(initialAction?.tool === 'computer_search' ? { timeBudgetMs: 25000 } : {}), onProgress: input.options?.onProgress });
                return { kind: 'agentic', result: { ...result, text: result.summary || result.result } };
            }

            if (this.system.agenticExecutor?.execute) {
                if (this.system.goalPlanner?.createGoal) {
                    const title = String(input.message || 'User-directed task').slice(0, 160);
                const queued = await this.system.goalPlanner.createGoal({
                    title,
                    description: String(input.message || ''),
                    category: input.category || 'engineering',
                    type: 'user_directed',
                    priority: Number(input.priority || 95),
                    metadata: {
                        sessionId: input.sessionId || null,
                        userDirected: true,
                        source: input.options?.sourceChannel || 'cognitive_runtime_chat',
                        adaptiveCognition: this.system.adaptiveCognition?.assess?.(input, state) || null,
                        proceduralGuidance: this.system.proceduralMemory?.retrieve?.({ task: input.message, domain: classification.domain, limit: 3 }) || [],
                        reusableSkills: this.system.skillCompiler?.recommend?.({ task: input.message, domain: classification.domain }) || []
                    }
                }, 'user');
                const goalId = queued.goalId || queued.existingGoalId || null;
                return {
                    kind: 'agentic',
                    goal: queued.goal || (goalId ? this.system.goalPlanner.goals?.get?.(goalId) : null),
                    result: {
                        done: false,
                        queued: queued.success === true,
                        duplicate: Boolean(queued.existingGoalId),
                        goalId,
                        toolsUsed: [],
                        observations: [],
                        text: queued.success
                            ? `Queued as focused goal ${goalId}. Execution will begin when the current non-trading focus is available.`
                            : queued.existingGoalId
                                ? `This work is already queued as goal ${queued.existingGoalId}; no duplicate was created.`
                                : `The goal was not queued: ${queued.error || 'goal admission rejected it'}.`
                    }
                };
            }

            const goal = {
                id: `chat-${crypto.randomUUID()}`,
                title: String(input.message || 'User-directed task').slice(0, 160),
                description: String(input.message || ''),
                priority: input.priority || 'high',
                source: 'cognitive_runtime_chat',
                metadata: { sessionId: input.sessionId || null, userDirected: true }
            };
            const result = await this.system.agenticExecutor.execute(goal);
            return { kind: 'agentic', goal, result };
        }
    }

    return this._infer(input, { state });
}

    async _infer(input, runtimeContext) {
        // Existing broad authority/agentic classification runs first. Only creative inference
        // enters this child router; tool execution and personal-memory short circuits stay upstream.
        const aurora=this.system.auroraHierarchicalRouter;
        if(auroraRoutingEnabled()&&aurora&&input.options?.conversationActor?.private===true&&input.options?.publicContextOnly!==true&&!input.options?.deepThinking) {
            const preview=aurora.preview(input.message,{constraints:input.options?.auroraConstraints||{}});
            if(['creative_writing','story_editing','continuity_audit','roleplay'].includes(preview.intent.domain)) {
                const principal=aurora.principalForActor(input.options.conversationActor),sources=[];
                const artifact=input.options.auroraArtifact;
                const inline=/^[^\n]*:\s*\n?([\s\S]+)$/.exec(input.message)?.[1]
                    ||/^[^\n]+\n\s*\n([\s\S]+)$/.exec(input.message)?.[1];
                if(typeof(artifact?.text||inline)==='string')sources.push({id:crypto.randomUUID(),kind:'artifact',text:artifact?.text||inline,
                    userId:principal.userId,tenantId:principal.tenantId});
                const result=await aurora.handle({message:input.message,intent:preview.intent,principal,sources,
                    allowCloud:creativeCloudAllowed(input.options||{},preview.intent),
                    allowedTools:[],signal:input.options?.signal});
                return {kind:'inference',result:{...result,[GOVERNED_AURORA_REPLY]:true,text:result.text,degraded:!result.success&&!result.needsClarification,
                    auroraRouting:{requestId:result.requestId,specialist:result.selectedSpecialist,validation:result.validation}}};
            }
        }
        const brain = input.options?.deepThinking && this.system.crona?.reason ? this.system.crona : this.system.quadBrain || this.system.brain;
        if (!brain?.reason) throw new Error('No reasoning brain is available');
        const policy = this.system.adaptiveCognition?.assess?.(input, runtimeContext?.state || {}) || null;
        let graphRetrieval = { used: false, reason: 'unavailable', latencyMs: 0 };
        if (!input.options?.skipGraphRetrieval && this.system.graphRetrieval?.retrieve) {
            const retrievalPromise = this.system.graphRetrieval.retrieve(input.message, input.options || {});
            graphRetrieval = await Promise.race([
                retrievalPromise,
                new Promise(resolve => setTimeout(() => resolve({ used: false, reason: 'timeout', latencyMs: GRAPH_RETRIEVAL_TIMEOUT_MS }), GRAPH_RETRIEVAL_TIMEOUT_MS))
            ]).catch(error => ({ used: false, reason: 'error', error: error.message, latencyMs: 0 }));
        }
        const basePrompt = input.prompt || input.message;
        const graphGroundedPrompt = graphRetrieval.used
            ? `${basePrompt}\n\n${graphRetrieval.context}`
            : basePrompt;
        const isCasualConversation = input.channel === 'discord'
            || input.options?.sourceChannel === 'discord'
            || input.options?.workload === 'casual'
            || input.quickResponse === true
            || input.options?.quickResponse === true;
        const result = await brain.reason(graphGroundedPrompt, {
            ...(input.options || {}),
            ...(policy ? {
                // Do NOT let the policy auto-escalate to deepThinking. ODIN's
                // multi-pass recurrence (30s+) is a user opt-in (the Brain
                // button), not something a novel/uncertain regular chat should
                // trigger — with novelty defaulting to 1 for any unseen query,
                // that made effectively EVERY fresh question deliberate and time
                // out. The user's own deepThinking (from input.options) still
                // wins. Policy still shapes temperature/evidence strictness, and
                // reserves multi-lobe scrutiny for genuinely high-stakes work.
                forceMultiLobe: (input.options?.deepThinking === true || input.options?.forceMultiLobe === true)
                    ? true
                    : (!isCasualConversation && policy.mode === 'adversarial' ? Boolean(policy.forceMultiLobe) : false),
                temperature: policy.temperature,
                cognitiveMode: policy.mode,
                uncertainty: policy.uncertainty,
                evidenceStrictness: policy.evidenceStrictness
            } : {}),
            cognitiveRuntime: runtimeContext,
            workingState: input.options?.personalContinuity ? null : this.system.workingMemory?.state || null,
            beingState: input.options?.personalContinuity ? null : this.system.beingKernel?.snapshot?.() || null,
            adaptiveCognition: policy,
            proceduralGuidance: input.options?.personalContinuity ? [] : this.system.proceduralMemory?.retrieve?.({ task: input.message, domain: input.domain || 'general', limit: 3 }) || [],
            reusableSkills: input.options?.personalContinuity ? [] : this.system.skillCompiler?.recommend?.({ task: input.message, domain: input.domain || 'general' }) || []
        });
        const graphMetadata = {
            used: graphRetrieval.used === true,
            reason: graphRetrieval.reason || null,
            terms: graphRetrieval.terms || [],
            sources: graphRetrieval.sources || [],
            nodeCount: graphRetrieval.nodes?.length || 0,
            edgeCount: graphRetrieval.edgeCount || 0,
            latencyMs: graphRetrieval.latencyMs || 0,
            cached: graphRetrieval.cached === true
        };
        return {
            kind: 'inference',
            result: result && typeof result === 'object'
                ? { ...result, graphRetrieval: graphMetadata }
                : { text: textOf(result), graphRetrieval: graphMetadata }
        };
    }

    _observe(decision, classification) {
        const result = decision.result || {};
        const observations = Array.isArray(result.observations) ? result.observations : [];
        const toolsUsed = Array.isArray(result.toolsUsed) ? result.toolsUsed : [];
        const evidence = result.completionEvidence || result.evidence || null;
        const verified = Boolean(
            result.verified === true ||
            result.done === true && (evidence?.passed === true || observations.some(item => item?.result?.success === true))
        );
        return {
            lane: classification.lane,
            toolsUsed,
            observationCount: observations.length,
            evidence,
            verified,
            success: decision.kind === 'inference' ? Boolean(textOf(result)) : verified
        };
    }

    async _learn(transaction) {
        const { observed, decision, before, after } = transaction;
        if (transaction.classification.domain === 'conversation_task') return;
        // These are still candidate drafts: the transport has not checked or delivered
        // them yet. Accepted dialogue is retained by ConversationContext; do not train
        // on drafts or reflect a failed repair into global operational memory.
        if (transaction.input.conversationVoice && decision.kind === 'inference') return;
        const reward = observed.verified ? 1 : observed.success ? 0.1 : -1;
        const action = observed.toolsUsed.join(',') || decision.kind;

        // Language generation alone is not an environmental transition. Only teach
        // the world model from an action that produced observable evidence.
        if (decision.kind === 'agentic' && this.system.worldModel?.observeTransition) {
            await this.system.worldModel.observeTransition({ state: before, action, nextState: after, reward }).catch(() => {});
        }
        if (this.system.learningPipeline?.logInteraction) {
            await this.system.learningPipeline.logInteraction({
                type: 'cognitive_transaction',
                agent: 'CognitiveRuntime',
                input: transaction.input.message,
                output: textOf(decision.result),
                context: { transactionId: transaction.id, lane: observed.lane },
                metadata: { success: observed.success, externallyVerified: observed.verified, reward, toolsUsed: observed.toolsUsed }
            }).catch(() => {});
        }
        if (decision.kind !== 'inference') this.system.workingMemory?.addAction?.(
            transaction.input.message,
            observed.verified ? 'externally verified' : observed.success ? 'observed, not externally verified' : 'failed'
        );
        await this.system.workingMemory?.save?.();
        await this.system.realityLoop?.observeTransaction?.(transaction).catch(() => {});
    }

    async _snapshot() {
        const wm = this.system?.workingMemory?.state || {};
        const active = await this.system?.goalPlanner?.getActiveGoals?.();
        const goals = Array.isArray(active) ? active : (active?.goals || []);
        return {
            focus: wm.preoccupation || null,
            openWonderCount: wm.openWonders?.length || 0,
            activeGoals: goals.slice(0, 10).map(goal => ({ id: goal.id, title: goal.title, status: goal.status })),
            being: this.system?.beingKernel?.snapshot?.() || null,
            desktopWorld: this.system?.desktopWorldModel?.getStatus?.()?.current || null,
            systemReady: Boolean(this.system?.ready)
        };
    }

    _safeInput(input) {
        if (input.options?.personalContinuity) return { personalContinuity: true, messageOmitted: true,
            conversationVoice: input.options.conversationVoice || null, sourceChannel: input.options.sourceChannel || null };
        return {
            message: String(input.message || '').slice(0, 4000),
            sessionId: input.sessionId || null,
            forceAgentic: input.forceAgentic === true,
            conversationVoice: input.options?.conversationVoice || null,
            sourceChannel: input.options?.sourceChannel || null
        };
    }

    _toBrainResult(transaction) {
        const raw = transaction.decision.result;
        const text = textOf(raw) || (transaction.observed.verified ? 'Task completed and externally verified.' : 'The task ran but did not produce verified completion evidence.');
        return {
            ...(raw && typeof raw === 'object' ? raw : {}),
            text,
            response: text,
            cognitiveTransaction: {
                id: transaction.id,
                lane: transaction.classification.lane,
                domain: transaction.classification.domain,
                verified: transaction.observed.verified,
                toolsUsed: transaction.observed.toolsUsed,
                durationMs: transaction.durationMs,
                graphRetrieval: raw?.graphRetrieval || null
            }
        };
    }

    async _record(transaction) {
        await fs.mkdir(path.dirname(this.ledgerPath), { recursive: true });
        const recorded=transaction.input?.personalContinuity ? { id:transaction.id,startedAt:transaction.startedAt,finishedAt:transaction.finishedAt,
            durationMs:transaction.durationMs,classification:transaction.classification,input:transaction.input,
            observed:{success:transaction.observed?.success,verified:transaction.observed?.verified,toolsUsed:transaction.observed?.toolsUsed},
            failed:Boolean(transaction.error),contentOmitted:true } : transaction;
        await fs.appendFile(this.ledgerPath, `${JSON.stringify(recorded)}\n`, 'utf8');
    }

    async _publishState(transaction) {
        const observed = transaction.observed || {};
        const status = transaction.error ? 'failed' : observed.verified ? 'verified' : observed.success ? 'observed' : 'failed';
        await this.system.stateGateway?.publish?.('cognition', 'latest_transaction', {
            transactionId: transaction.id,
            lane: transaction.classification?.lane,
            domain: transaction.classification?.domain,
            toolsUsed: observed.toolsUsed || [],
            durationMs: transaction.durationMs,
            error: transaction.error || null
        }, {
            owner: 'CognitiveRuntime',
            source: transaction.input?.sessionId || 'cognitive-runtime',
            status,
            confidence: observed.verified ? 1 : observed.success ? 0.6 : 1,
            evidence: observed.verified ? (transaction.classification?.domain === 'research'
                ? { transactionId: transaction.id, observations: observed.observationCount, privateReferenceEvidence: true }
                : observed.evidence || { transactionId: transaction.id, observations: observed.observationCount }) : null
        });
    }
}

export default CognitiveRuntime;
