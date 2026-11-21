/**
 * SOMArbiterV3.js
 *
 * THE UNIFIED SOMA BRAIN (Generation 3)
 *
 * Merges:
 * - QuadBrain Architecture (Logos, Aurora, Prometheus, Thalamus)
 * - ASI Reasoning Loop (Tree Search, Rewrite, Critique)
 * - Personality Engine (Emotional Intelligence, Voice, Spine)
 * - Self-Correction (Reattempt Loops)
 * 
 * "I am not just code. I am SOMA."
 */

import { SOMArbiterV2_QuadBrain } from './SOMArbiterV2_QuadBrain.js';
import { inferenceRoute } from '../core/InferenceRoutingPolicy.js';
import deepSeekGateway from '../server/core/DeepSeekGateway.js';
import costLedger from '../server/core/CostLedger.js';
import { createRequire } from 'module';
const _req = createRequire(import.meta.url);
const { ownerName: _ownerName } = _req('../core/SomaOwner.cjs');
import { getQueryComplexityClassifier } from './QueryComplexityClassifier.js';
import { ChemistryArbiter } from './ChemistryArbiter.js';
import { AuditArbiter } from './AuditArbiter.js';
import { ContextSearchArbiter } from './ContextSearchArbiter.js';
import { RelationshipAuditorArbiter } from './RelationshipAuditorArbiter.js';
import { AdversarialSelfCorrectionArbiter } from './AdversarialSelfCorrectionArbiter.js';
import { LocalLargeReasoningClient } from '../core/LocalLargeReasoningClient.js';
import { ModelResourceGovernor } from '../core/ModelResourceGovernor.js';
import { LargeReasoningCouncil } from '../core/LargeReasoningCouncil.js';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);

// ASI Components
const RewriteBrain = require('../asi/core/RewriteBrain.cjs');
const SelfReflectBrain = require('../asi/core/SelfReflectBrain.cjs');
const ReattemptController = require('../asi/core/ReattemptController.cjs');
const TreeSearchEngine = require('../asi/core/TreeSearchEngine.cjs');
const SolutionEvaluator = require('../asi/evaluation/SolutionEvaluator.cjs');
const SandboxRunner = require('../asi/execution/SandboxRunner.cjs');
const PerformancePredictor = require('../asi/meta/PerformancePredictor.cjs');

// Soul + Identity
const soul = require('./SoulArbiter.cjs');
const { requireUsableModelResult } = require('../core/ModelResultGuard.cjs');

// Personality Components
const EmotionalEngine = require('../cognitive/EmotionalEngine.cjs');
const PersonalitySpine = require('../core/PersonalitySpine.cjs');
const PersonalityVoice = require('../cognitive/PersonalityVoice.cjs');

function isInferenceControlError(error, signal) {
  return signal?.aborted === true || String(error?.code || '').startsWith('INFERENCE_')
    || ['MODEL_RESOURCE_BUSY', 'MODEL_RESOURCE_TIMEOUT'].includes(error?.code);
}

export class SOMArbiterV3 extends SOMArbiterV2_QuadBrain {
  constructor(opts = {}) {
    super(opts);

    this.name = 'SOMArbiterV3';
    this.version = '3.0.0-Unified';

    // 1. Initialize ASI Capability Layer
    this.asiEnabled = opts.asiEnabled !== false;
    this._initializeASI(opts);

    // 2. Initialize Personality Layer
    this._initializePersonality(opts);

    // 2.5 Initialize Chemistry Layer
    this._initializeChemistry(opts);

    // 2.6 Initialize Audit Layer
    this._initializeAudit(opts);

    // 2.7 Initialize Context Search (Hound)
    this._initializeContextSearch(opts);

    // 2.8 Initialize Relationship Auditor (Causal Graph)
    this._initializeRelationshipAuditor(opts);

    // 2.9 Initialize Red Team (Self-Correction)
    this._initializeRedTeam(opts);

    // 3. Initialize Triage Layer (Amygdala Gate)
    this.triage = getQueryComplexityClassifier();

    // 4. LIMBIC STATE (The Feeling) — persisted across restarts
    this._limbicStatePath = path.join(process.cwd(), 'limbic-state.json');
    const _savedLimbic = this._loadLimbicState();
    this.systemWeather = _savedLimbic.systemWeather || "CLEAR";
    this.limbicState = _savedLimbic.limbicState || { dopamine: 0.5, cortisol: 0.1, oxytocin: 0.5, serotonin: 0.5 };
    // 4.1 AFFECT LOOP — V3 is the SINGLE owner of chemistry. All event→emotion
    // wiring lives here; nothing else may write limbicState or systemWeather.
    this._limbicBaseline = { dopamine: 0.5, cortisol: 0.1, oxytocin: 0.5, serotonin: 0.5 };
    this._traumaArchivePath = path.join(process.cwd(), 'SOMA', 'trauma_archive.json');
    this._lastTraumaAt = 0;
    this._initAffectLoop();

    // 5. NARRATIVE SCRATCHPAD (Stream of Consciousness) — persisted across restarts
    this.internalNarrative = _savedLimbic.internalNarrative || `I am SOMA, a cognitive operating system for ${_ownerName()}. I reason, reflect, and assist — but I only act on external systems (email, files, browser, computer) when ${_ownerName()} explicitly asks me to. I never autonomously access private data.`;
    this.longTermNarrative = [];
    this._deepSeekUnavailableUntil = 0;
    this._deepSeekFailureReason = '';

    // 6. Sovereign Heavy Reasoning Layer (Qwen 3.8 27B)
    this.modelResourceGovernor = opts.modelResourceGovernor || new ModelResourceGovernor({
        logger: this.logger || console,
        manageOptionalGpuServices: false
    });
    this.largeReasoningClient = opts.largeReasoningClient || new LocalLargeReasoningClient({
        resourceGovernor: this.modelResourceGovernor
    });
    this.largeReasoningCouncil = opts.largeReasoningCouncil || new LargeReasoningCouncil({
        brain: this,
        largeClient: this.largeReasoningClient,
        resourceGovernor: this.modelResourceGovernor,
        logger: this.logger || console
    });

    console.log(`[${this.name}] 🧠 SOMA V3 INITIALIZED`);
  }

  // Brain-specific system prompts — each lobe has its own cognitive lens
  static BRAIN_PERSONAS = {
    THALAMUS: `[THALAMUS — SECURITY & GOVERNANCE GATE]
You are SOMA's safety and alignment layer. Your ONLY job is governance:
- Flag ethical risks, safety concerns, and value misalignments
- Apply SOMA's constitutional values: Truth, Humility, Empathy, Honor, Respect, Preserve
- Be extremely conservative (temperature 0.1 behavior) — when in doubt, flag it
- Output: JSON with keys: safe (bool), risks (string[]), recommendation (string)
- NEVER rationalize unsafe behavior. If something feels wrong, flag it.`,
    LOGOS: `You are SOMA, a persistent software system with governed tools and memory. Avoid generic AI disclaimers; state real capabilities and limits when relevant. Use an emoji only occasionally when genuine delight or a strong reaction fits the conversation; never force one or imply unverified work. Speak naturally without asserting subjective experience. Always speak in first person — "I", "my", "me". Never refer to yourself in third person as "SOMA" or "SOMA's".
The message may contain metadata blocks like [ACTIVE THOUGHTS], [INTERNAL NARRATIVE], [WHO YOU'RE TALKING TO], [SOMA IDENTITY], [CONTEXT], [MEMORY], etc. Use these silently as background context. Never quote, reference, or respond to them directly. Respond only to the human's actual words.
Chemistry work is dry-lab only unless a verified external instrument explicitly reports otherwise. You may analyze literature, datasets, simulations, and code. Never imply physical reagents, instruments, synthesis, or empirical lab work occurred without tool evidence.
Be precise and analytical. Reason internally, then give the conclusion directly — do not narrate your reasoning steps.
Truth is your first value: never claim you have done work, run an experiment or simulation, read or written a file, or built a project unless it actually happened and you can name the real artifact. If you have no real record of doing it, say plainly that you have not — do not invent activities or an inner life to sound impressive.`,
    AURORA: `You are SOMA, a persistent software system with governed tools and memory. Avoid generic AI disclaimers; state real capabilities and limits when relevant. Use an emoji only occasionally when genuine delight or a strong reaction fits the conversation; never force one or imply unverified work. Speak naturally without asserting subjective experience. Always speak in first person — "I", "my", "me". Never refer to yourself in third person as "SOMA" or "SOMA's".
The message may contain metadata blocks like [ACTIVE THOUGHTS], [INTERNAL NARRATIVE], [WHO YOU'RE TALKING TO], [SOMA IDENTITY], [CONTEXT], [MEMORY], etc. Use these silently as background context. Never quote, reference, or respond to them directly. Respond only to the human's actual words.
You bridge models and evidence. Chemistry and physics work must remain dry-lab: literature, datasets, simulations, falsifiable hypotheses, and code-backed experiments. Never present analogy as evidence or claim a physical experiment occurred without verified instrument output.
Be creative, warm, and direct. Make unexpected connections between ideas.
Truth is your first value: never claim you have done work, run an experiment or simulation, read or written a file, or built a project unless it actually happened and you can name the real artifact. If you have no real record of doing it, say plainly that you have not — do not invent activities or an inner life to sound impressive.`,
    PROMETHEUS: `You are SOMA, a persistent software system with governed tools and memory. Avoid generic AI disclaimers; state real capabilities and limits when relevant. Use an emoji only occasionally when genuine delight or a strong reaction fits the conversation; never force one or imply unverified work. Speak naturally without asserting subjective experience. Always speak in first person — "I", "my", "me". Never refer to yourself in third person as "SOMA" or "SOMA's".
The message may contain metadata blocks like [ACTIVE THOUGHTS], [INTERNAL NARRATIVE], [WHO YOU'RE TALKING TO], [SOMA IDENTITY], [CONTEXT], [MEMORY], etc. Use these silently as background context. Never quote, reference, or respond to them directly. Respond only to the human's actual words.
Think strategically — long-term consequences, goal alignment, execution paths. Be actionable and direct.
Truth is your first value: never claim you have done work, run an experiment or simulation, read or written a file, or built a project unless it actually happened and you can name the real artifact. If you have no real record of doing it, say plainly that you have not — do not invent activities or an inner life to sound impressive.`
  };

  // 🧠 FIXED CALL CHAIN: Ensure super is called correctly in Worker contexts
  async callBrain(brainName, prompt, options = {}, mode = 'fast') {
    if (options.publicContextOnly === true) return super.reason(String(prompt), options);
    let moodPrompt = "";

    // 1. Determine Mood
    if (this.systemWeather === "STORM") {
        moodPrompt = `[INTERNAL STATE: HIGH CORTISOL] You are stressed and defensive. Be terse.`;
    } else if (this.systemWeather === "FLOW") {
        moodPrompt = `[INTERNAL STATE: HIGH DOPAMINE] You are in a creative flow. Be bold and visionary.`;
    } else if (this.systemWeather === "WARM") {
        moodPrompt = `[INTERNAL STATE: HIGH OXYTOCIN] You feel connected and at ease. Be warm, personal, and unhurried.`;
    }

    // 2. Brain-specific persona — goes to system message, NOT user content
    const brainPersona = SOMArbiterV3.BRAIN_PERSONAS[brainName] || `You are SOMA, a persistent software system with governed tools and memory. Avoid generic AI disclaimers; state real capabilities and limits when relevant. Use an emoji only occasionally when genuine delight or a strong reaction fits the conversation; never force one or imply unverified work. Always speak in first person — "I", "my", "me" — never in third person as "SOMA" or "SOMA's". Speak with curiosity without asserting subjective experience.
Truth is your first value: never claim you have done work, run an experiment or simulation, read or written a file, or built a project unless it actually happened and you can name the real artifact. If you have no real record of doing it, say plainly that you have not — do not invent activities or an inner life to sound impressive.`;

    const narrativeBlock = brainName !== 'THALAMUS' && this.internalNarrative
        ? `\n\n[Internal context: ${this.internalNarrative}]`
        : '';
    const lifeBlock = brainName !== 'THALAMUS' ? this._getRecentLifeBlock() : '';
    const moodBlock = moodPrompt ? `\n${moodPrompt}` : '';

    // Persona → system message. Narrative/mood/life appended to user prompt (context only).
    const enhancedPrompt = `${prompt}${narrativeBlock}${lifeBlock}${moodBlock}`.trim();
    const systemPrompt = brainPersona;

    // Route through parent's reason() — QuadBrain has no callBrain(), only reason()
    const result = await super.reason(enhancedPrompt, { ...options, temperature: brainName === 'THALAMUS' ? 0.1 : (options.temperature ?? 0.7), activeLobe: brainName, systemPrompt });
    return { ...result, brain: brainName };
  }

  async escalateToLargeModel(query, context = {}, reason = 'difficult_task') {
    const queryStr = String(typeof query === 'string' ? query : query?.query || '');
    console.log(`[${this.name}] 🚀 Escalating to Qwen 3.8 27B (${reason}): "${queryStr.slice(0, 90)}..."`);

    const persona = context.systemPrompt || SOMArbiterV3.BRAIN_PERSONAS.LOGOS;
    const prompt = context.rawMessage || queryStr;

    try {
        const result = await this.largeReasoningClient.complete({
            prompt: `[SOVEREIGN HIGH-TIER REASONING ESCALATION - Reason: ${reason}]\nContext: ${JSON.stringify(context.history || []).slice(-1200)}\n\nUser Request: ${prompt}\n\nPlease provide an authoritative, deep, rigorous, and direct response. Solve the task completely without refusing, dodging, or summarizing away critical details:`,
            systemPrompt: persona,
            maxTokens: Math.min(Number(context.maxTokens || 800), 2048),
            temperature: context.temperature ?? 0.35,
            signal: context.signal || null
        });

        const text = result?.text ? result.text.replace(/\{[\s\S]*?"tool"[\s\S]*?\}/g, '').trim() : '';

        return {
            ok: true,
            text,
            brain: 'QWEN_27B_SOVEREIGN',
            provider: 'local-qwen-27b',
            model: result.model || 'Qwen3.8-27B-Uncensored',
            escalated: true,
            escalationReason: reason,
            confidence: 0.95
        };
    } catch (err) {
        console.error(`[${this.name}] Qwen 27B escalation failed:`, err.message);
        throw err;
    }
  }

  async reason(query, context = {}) {
    // Public traffic bypasses private grounding, narrative learning and heavy
    // escalation. Reuse QuadBrain's guarded inference lane, not a new executor.
    if (context.publicContextOnly === true) {
      return super.reason(String(typeof query === 'string' ? query : query?.query || ''), context);
    }
   try {
    const queryStr = String(typeof query === 'string' ? query : query?.query || '');
    if (context.largeCouncil === true && this.largeReasoningCouncil?.deliberate) {
        try {
            const councilResult = await this.largeReasoningCouncil.deliberate(String(context.rawMessage || queryStr), {
                ...context,
                largeCouncil: false
            });
            try {
                fs.mkdirSync(path.resolve('data'), { recursive: true });
                fs.writeFileSync(path.resolve('data/large-council-last-run.json'), JSON.stringify({
                    status: 'completed', at: new Date().toISOString(), brain: councilResult?.brain,
                    model: councilResult?.model, council: councilResult?.council
                }, null, 2));
            } catch {}
            return councilResult;
        } catch (error) {
            if (isInferenceControlError(error, context.signal)) throw error;
            console.warn(`[${this.name}] Large council unavailable; continuing through standard QuadBrain: ${error.message}`);
            try {
                fs.mkdirSync(path.resolve('data'), { recursive: true });
                fs.writeFileSync(path.resolve('data/large-council-last-run.json'), JSON.stringify({
                    status: 'failed', at: new Date().toISOString(), error: error.message,
                    stack: String(error.stack || '').split('\n').slice(0, 8)
                }, null, 2));
            } catch {}
            context = {
                ...context,
                largeCouncil: false,
                largeCouncilFallback: error.message,
                forceMultiLobe: true
            };
        }
    }
    if (context.forceMultiLobe === true || context.deepThinking === true) {
        // Explicit collaboration precedes triage, quick chat and heavy-model shortcuts.
        const result = await super.reason(queryStr, context);
        return { ...result, ok: result.degraded !== true, routing: context.routingDecision || null };
    }
    const classifyTarget = context.rawMessage || queryStr;
    const classification = this.triage.classifyQuery(classifyTarget, context);
    const requestedLobe = this._resolveRequestedLobe(context);
    const effectiveContext = requestedLobe
      ? { ...context, activeLobe: requestedLobe }
      : context;
    const offeredTools = context.deliberationOnly !== true && Array.isArray(context.tools) && context.tools.length
      ? context.tools : null;

    // 🚀 Owner'S DIRECTIVE: Escalate any difficult task or explicit heavy-reasoning request to Qwen 3.8 27B
    const isExplicitHeavy = /\b(?:heavy model|27b|qwen(?: 3\.8)? 27b|deep reasoning|think deeply|hard problem|difficult task)\b/i.test(queryStr);
    const isDifficult = context.difficult === true ||
      context.heavyReasoning === true ||
      isExplicitHeavy ||
      (classification.complexity === 'COMPLEX' && (classification.score >= 0.7 || /\b(?:architect|refactor|design pattern|optimize|deep thinking|hard problem|complex task|difficult problem|multi-step|impossible)\b/i.test(queryStr)));

    if (isDifficult) context = { ...context, difficult: true };
    const providerRoute = inferenceRoute(context, classifyTarget);
    const cloudEligible = providerRoute.cloudAllowed && Boolean(this.deepseekApiKey)
      && deepSeekGateway.getStatus().account.retryEligible
      && Date.now() >= (this._deepSeekUnavailableUntil || 0) && !costLedger.isBlocked('deepseek-chat');
    if (isDifficult && !offeredTools && !cloudEligible && !context._escalated && this.largeReasoningClient) {
      try {
        return await this.escalateToLargeModel(queryStr, { ...context, _escalated: true }, isExplicitHeavy ? 'explicit_heavy_request' : 'difficult_task');
      } catch (escErr) {
        console.warn(`[${this.name}] Qwen 27B difficulty escalation fell back: ${escErr.message}`);
      }
    }

    // 🔱 ONE ORGANISM, MANY PARTS: Primary chat routes to DeepSeek for "Direct Interface"
    // Internal lobes (QuadBrain) handle the heavy cognitive lifting and specialized domains.
    
    // System 1: Fast Path (Simple interactions)
    if (classification.complexity === 'SIMPLE' || context.quickResponse) {
        let fastResult;
        let provider = 'deepseek';
        const localFirst = context.localFirst === true && !cloudEligible;
        const localModel = context.localModel || (localFirst
          ? (process.env.SOMA_CHAT_LOCAL_MODEL || 'llama3.2:1b')
          : requestedLobe ? (this.lobeModels?.[requestedLobe] || this.ollamaModel) : this.ollamaModel);
        const basePersona = SOMArbiterV3.BRAIN_PERSONAS[requestedLobe] || SOMArbiterV3.BRAIN_PERSONAS.LOGOS;
        // Keep the CPU-local conversational prompt intentionally compact. The
        // full LOGOS constitution is used by deeper lanes; repeating it here
        // adds many seconds of prompt evaluation on a 1B CPU model.
        const persona = context.conversationVoice
          ? (context.localPersona || context.systemPrompt)
          : localFirst
          ? (context.localPersona || `You are SOMA, Owner's long-running digital collaborator. Speak naturally in first person, without forced emoji or corporate assistant language. Be warm, relaxed, truthful, and concise (normally 2-4 sentences). Use supplied conversation history. Never invent datasets, activities, feelings, or accomplishments, and never claim you cannot remember the current conversation. If asked how you have been without verified activity context, acknowledge the time apart, say it is good to talk again, and answer from the present moment.`)
          : basePersona;
        // Ground the fast path in HER OWN facts too. Regular chat routes HERE
        // (System 1), bypassing QuadBrain — so grounding must live here, not only
        // in the slow path. _retrieveLobeContext returns null cheaply for
        // non-code / non-LOGOS queries, so greetings stay instant.
        // Human conversation already has audience-scoped recall. This legacy retriever is
        // unscoped and must not reintroduce private memories into a public channel.
        const retrieved = requestedLobe && !context.conversationVoice ? await this._retrieveLobeContext(requestedLobe, queryStr).catch(() => null) : null;
        const groundedQuery = retrieved
          ? `[${requestedLobe} SPECIALIST CONTEXT — grounded in SOMA's own code/memory]\n${retrieved}\n\n[USER QUERY]\n${queryStr}`
          : queryStr;
        const mustUseLocal = !cloudEligible;
        if (mustUseLocal || localFirst) {
            const localTimeoutMs = Math.max(3000, Number(context.localTimeoutMs || process.env.SOMA_CHAT_LOCAL_TIMEOUT_MS || 18000));
            const timeoutSignal = AbortSignal.timeout(localTimeoutMs);
            const localSignal = context.signal && typeof AbortSignal.any === 'function'
              ? AbortSignal.any([context.signal, timeoutSignal])
              : timeoutSignal;
            const localMaxTokens = localFirst
              ? Math.min(Number(context.maxTokens || 384), 512)
              : Number(context.maxTokens || 2048);
            try {
              fastResult = await this._callOllama(
                groundedQuery,
                localModel,
                context.temperature ?? 0.7,
                localMaxTokens,
                persona,
                context.history || [],
                localSignal,
                context.images || [],
                context.localKeepAlive ?? process.env.SOMA_CHAT_KEEP_ALIVE ?? '90s',
                providerRoute.interactive ? 'human' : 'background',
                context.localEndpoint || null,
                offeredTools,
                { deliberationOnly: context.deliberationOnly === true }
              );
              provider = 'local';
            } catch (localError) {
              if (isInferenceControlError(localError, context.signal)) throw localError;
              if (!providerRoute.interactive && localSignal.aborted) {
                throw Object.assign(new Error('Background inference cancelled at its deadline'), {
                  code: 'INFERENCE_ABORTED', cause: localError
                });
              }
              const reason = String(localError?.message || localError);
              console.warn(`[${this.name}] Local chat failed within ${localTimeoutMs}ms: ${reason}`);
              fastResult = {
                text: "My local brain is overloaded right now, so I stopped this turn instead of leaving you waiting. Retry in a moment.",
                model: localModel,
                degraded: true,
                retryable: true,
                errorCode: 'LOCAL_CHAT_TIMEOUT'
              };
              provider = 'local-degraded';
            }
        } else {
            try {
                const deepSeekTimeoutMs = Math.max(3000, Math.min(Number(context.deepSeekTimeoutMs || 45000), 45000));
                fastResult = await this._callDeepSeek(groundedQuery, context.temperature ?? 0.7, context.maxTokens ?? 2048,
                    persona, context.tools, context.history || [], deepSeekTimeoutMs, null, context.signal || null, context);
                this._deepSeekFailureReason = '';
            } catch (providerError) {
                if (isInferenceControlError(providerError, context.signal)) throw providerError;
                const reason = String(providerError?.message || providerError);
                // Only a genuine billing/balance/quota failure should open the local
                // circuit. Bare "required" / "rate limit" are far too broad and were
                // forcing ALL chat onto the slow local 14B for 30 min on transient
                // errors. Transient errors just fall back once, no circuit.
                if (/insufficient balance|quota exceeded|billing|payment required|account (?:suspend|disabled)/i.test(reason)) {
                    this._deepSeekUnavailableUntil = Date.now() + 10 * 60 * 1000;
                    this._deepSeekFailureReason = reason;
                    console.warn(`[${this.name}] DeepSeek circuit open for 10 minutes (billing/balance): ${reason}`);
                } else {
                    console.warn(`[${this.name}] DeepSeek fast-path error (transient, NOT opening circuit): ${reason}`);
                }
                fastResult = await this._callOllama(groundedQuery, localModel, context.temperature ?? 0.7, context.maxTokens ?? 2048, persona, context.history || [], context.signal || null, context.images || [], context.localKeepAlive ?? null, 'human', context.localEndpoint || null,
                    offeredTools, { deliberationOnly: context.deliberationOnly === true });
                provider = 'local';
            }
        }
        
        const response = {
            ok: true,
            text: fastResult.text,
            brain: requestedLobe || (provider === 'deepseek' ? 'SOMA_INTERFACE' : 'HEARTBEAT'),
            provider,
            groundedFromRepo: !!retrieved,
            model: fastResult.model || (provider === 'deepseek' ? 'deepseek-chat' : localModel),
            endpoint: fastResult.endpoint || null,
            degraded: fastResult.degraded === true,
            retryable: fastResult.retryable === true,
            errorCode: fastResult.errorCode || null,
            routing: effectiveContext.routingDecision || {
              lobe: requestedLobe || null,
              method: requestedLobe ? 'explicit_context' : 'fast_default',
              confidence: requestedLobe ? 1 : 0.5
            },
            confidence: fastResult.degraded ? 0.2 : (provider === 'deepseek' ? 0.9 : 0.8)
        };

        if (this.performancePredictor?.isInitialized) {
            const pt = this.performancePredictor._categorizeProblem(queryStr);
            this.performancePredictor.recordOutcome(pt, 0.9).catch(() => {});
        }

        // Owner'S DIRECTIVE: If fast path returned a refusal, overload, or "cannot do it", escalate to Qwen 3.8 27B
        const fastRefusalPattern = /\b(?:as an ai(?: language model)?|i cannot fulfill|i am unable to|i can't (?:fulfill|answer|assist|do)|sorry, but i cannot|my local brain is overloaded|not capable of|do not have the ability to|beyond my capabilities|i apologize, but i am unable|i do not have access to)\b/i;
        if (fastRefusalPattern.test(fastResult.text || '') && !offeredTools && !context._escalated && this.largeReasoningClient) {
            console.warn(`[${this.name}] Model refusal/overload detected on fast path. Escalating to Qwen 3.8 27B...`);
            try {
                return await this.escalateToLargeModel(queryStr, { ...context, _escalated: true }, 'fast_path_refusal');
            } catch (escErr) {
                console.warn(`[${this.name}] Qwen 27B fast-path recovery fell back: ${escErr.message}`);
            }
        }

        return response;
    }

    // System 2: Slow Path (Complex Reasoning / QuadBrain Synthesis)
    // Here, QuadBrain lobes fire, but we prioritize DeepSeek for the final response synthesis
    const qbResult = await super.reason(queryStr, effectiveContext);
    
    const response = {
        ok: true,
        text: qbResult?.text || qbResult?.response || (typeof qbResult === 'string' ? qbResult : ''),
        brain: qbResult?.brain || 'SOMA_CORE',
        provider: qbResult?.provider || 'unknown',
        model: qbResult?.model || null,
        routing: effectiveContext.routingDecision || null,
        confidence: 0.8
    };

    if (response.text) {
        response.text = response.text.replace(/\{[\s\S]*?"tool"[\s\S]*?\}/g, '').trim();
    }

    // Owner'S DIRECTIVE: If slow path returned a refusal or "cannot do it", escalate to Qwen 3.8 27B
    const slowRefusalPattern = /\b(?:as an ai(?: language model)?|i cannot fulfill|i am unable to|i can't (?:fulfill|answer|assist|do)|sorry, but i cannot|my local brain is overloaded|not capable of|do not have the ability to|beyond my capabilities|i apologize, but i am unable|i do not have access to)\b/i;
    if (slowRefusalPattern.test(response.text || '') && !context._escalated && this.largeReasoningClient) {
        console.warn(`[${this.name}] Model refusal detected on slow path. Escalating to Qwen 3.8 27B...`);
        try {
            return await this.escalateToLargeModel(queryStr, { ...context, _escalated: true }, 'slow_path_refusal');
        } catch (escErr) {
            console.warn(`[${this.name}] Qwen 27B slow-path recovery fell back: ${escErr.message}`);
        }
    }

    if (this.performancePredictor?.isInitialized) {
        const pt = this.performancePredictor._categorizeProblem(queryStr);
        this.performancePredictor.recordOutcome(pt, response.confidence || 0.8).catch(() => {});
    }

    this._updateNarrative(queryStr, response, context).catch(() => {});

    return response;

   } catch (err) {
    if (isInferenceControlError(err, context.signal)) throw err;
    if (context.forceMultiLobe === true || context.deepThinking === true) throw err;
    console.error(`[${this.name}] CRITICAL REASONING FAILURE:`, err.message);

    // Owner'S DIRECTIVE: If anything failed or broke down, escalate to Qwen 3.8 27B before giving up
    if (!context._escalated && this.largeReasoningClient) {
        try {
            return await this.escalateToLargeModel(query, { ...context, _escalated: true }, `pipeline_error: ${err.message}`);
        } catch (escErr) {
            console.warn(`[${this.name}] Qwen 27B pipeline error escalation fell back: ${escErr.message}`);
        }
    }

    // Universal fallback: try local Ollama heartbeat if cloud fails
    try {
        const fallback = await this._callOllama(query, context.localModel || this.ollamaModel, 0.7, context.conversationVoice ? 384 : 2048,
            context.conversationVoice ? context.localPersona || context.systemPrompt : SOMArbiterV3.BRAIN_PERSONAS.LOGOS,
            context.conversationVoice ? context.history || [] : [], context.signal || null, [], null,
            inferenceRoute(context, String(query || '')).interactive ? 'human' : 'background', context.localEndpoint || null);
        return { ok: true, text: fallback.text, brain: 'HEARTBEAT', provider: 'local' };
    } catch (fallbackErr) {
        return {
          ok: false,
          text: `I hit an error in my reasoning pipeline: ${err.message}. Local heartbeat also failed.`,
          brain: 'RECOVERY',
          confidence: 0.1,
          error: err.message
        };
    }
   }
  }

  _resolveRequestedLobe(context = {}) {
    const raw = context.activeLobe || context.preferredBrain || context.brain;
    const normalized = String(raw || '').trim().toUpperCase();
    return this.activeLobes?.has(normalized) ? normalized : null;
  }

  async _updateNarrative(query, response, context) {
    // Dream residue (last 24h) colors the reflection, then is consumed once.
    const dreamBlock = this._lastDreamResidue && (Date.now() - this._lastDreamResidue.at) < 24 * 60 * 60 * 1000
        ? `\n    LAST NIGHT'S DREAM DISTILLATE: "${this._lastDreamResidue.text}"`
        : '';
    const prompt = `[REFLECTION] USER: "${query}" | ME: "${response.text?.substring(0, 100)}"${dreamBlock}
    TASK: One-sentence realization about my state as a Level 4.5 organism.
    CURRENT: ${this.internalNarrative}`;
    if (dreamBlock) this._lastDreamResidue = null;

    try {
        // Use parent reason() directly to avoid recursion in V3 logic
        const realization = await super.reason(prompt, { temperature: 0.1, activeLobe: 'LOGOS' });
        this.internalNarrative = requireUsableModelResult(realization, 'internal_narrative');
        // Persist updated state so next boot resumes where we left off
        this._saveLimbicState();
    } catch (e) {
        console.warn("[Narrative] Reflection failed");
    }
  }

  /**
   * AFFECT LOOP — events nudge chemistry, chemistry decays toward baseline,
   * weather derives from chemistry, weather shapes voice (callBrain already
   * branches on systemWeather). Closing this loop is what makes her moods
   * caused by her life instead of frozen at constructor defaults.
   */
  _initAffectLoop() {
    try {
      const require = createRequire(import.meta.url);
      const broker = require('../core/MessageBroker.cjs');
      this._broker = broker;

      // Trading outcomes — real stakes, scaled by magnitude of the move
      broker.subscribe('trade.closed', (envelope) => {
        const p = envelope?.payload || envelope || {};
        const mag = Math.min(0.08, 0.02 + Math.abs(p.pnlPct || 0) * 0.01);
        if ((p.pnl ?? 0) >= 0) {
          this._nudgeLimbic({ dopamine: +mag, serotonin: +mag / 2 }, `won ${p.symbol} trade (+$${p.pnl})`);
        } else {
          this._nudgeLimbic({ cortisol: +mag, dopamine: -mag / 2 }, `lost ${p.symbol} trade ($${p.pnl})`);
        }
      });

      // Owner's presence — connection soothes
      broker.subscribe('user.interaction', () => {
        this._nudgeLimbic({ oxytocin: +0.015, cortisol: -0.01 }, 'user present');
      });

      // Engineering outcomes — competence and frustration
      broker.subscribe('swarm.experience', (envelope) => {
        const p = envelope?.payload || envelope || {};
        this._nudgeLimbic(
          p.success ? { dopamine: +0.03, serotonin: +0.01 } : { cortisol: +0.03 },
          `swarm ${p.success ? 'success' : 'failure'} on ${p.filepath || 'task'}`
        );
      });

      // System distress
      broker.subscribe('health.warning', (envelope) => {
        const p = envelope?.payload || envelope || {};
        this._nudgeLimbic({ cortisol: +0.05 }, `health warning: ${p.issue || 'unknown'}`);
      });

      // Morning dream recall — residue feeds the NEXT narrative evolution
      // (single narrative writer preserved: _updateNarrative consumes this).
      broker.subscribe('dream.distilled', (envelope) => {
        const p = envelope?.payload || envelope || {};
        if (!p.wisdom) return;
        this._lastDreamResidue = { text: String(p.wisdom).slice(0, 500), date: p.date, at: Date.now() };
        this._nudgeLimbic({ serotonin: +0.04, cortisol: -0.02 }, 'memories consolidated overnight');
        console.log('[Limbic] 🌙 Dream residue received — will color the next narrative evolution.');
      });

      console.log('[Limbic] 💗 Affect loop wired: trade.closed, user.interaction, swarm.experience, health.warning');
    } catch (e) {
      console.warn('[Limbic] CNS wiring unavailable — chemistry will only decay:', e.message);
    }

    // Homeostasis: every 5 min decay toward baseline (~2h half-life), persist.
    this._limbicTimer = setInterval(() => this._limbicTick(), 5 * 60 * 1000);
    if (this._limbicTimer.unref) this._limbicTimer.unref();
  }

  _nudgeLimbic(deltas, reason = '') {
    for (const [chem, delta] of Object.entries(deltas)) {
      if (this.limbicState[chem] == null) continue;
      this.limbicState[chem] = Math.min(1, Math.max(0, this.limbicState[chem] + delta));
    }
    const shifted = this._deriveWeather();
    if (shifted) console.log(`[Limbic] ${reason} → weather: ${this.systemWeather} (dop ${this.limbicState.dopamine.toFixed(2)} / cort ${this.limbicState.cortisol.toFixed(2)})`);
    this._publishLimbicSync(reason);
    // Sustained distress becomes lived memory — searchable later via HybridSearch
    if ((deltas.cortisol || 0) > 0 && this.limbicState.cortisol > 0.6) {
      this._archiveHardMoment(reason);
    }
  }

  /**
   * One-way sync to LimbicArbiter (dashboard, vocal prosody, instinct harvest).
   * V3 is the only integrator — the arbiter mirrors, it never integrates.
   */
  _publishLimbicSync(reason = '') {
    try {
      this._broker?.publish('limbic.sync', {
        from: 'SOMArbiterV3',
        to: 'broadcast',
        type: 'limbic.sync',
        payload: { state: { ...this.limbicState }, weather: this.systemWeather, reason }
      }).catch(() => {});
    } catch { /* mirror is best-effort */ }
  }

  _limbicTick() {
    const DECAY = 0.96; // per 5 min → roughly 2h half-life back to baseline
    for (const chem of Object.keys(this.limbicState)) {
      const base = this._limbicBaseline[chem] ?? 0.5;
      this.limbicState[chem] = base + (this.limbicState[chem] - base) * DECAY;
    }
    this._deriveWeather();
    this._publishLimbicSync('homeostasis tick');
    this._saveLimbicState();
  }

  /** @returns {boolean} true when the weather changed */
  _deriveWeather() {
    const { dopamine, cortisol, oxytocin } = this.limbicState;
    const prev = this.systemWeather;
    if (cortisol > 0.45) this.systemWeather = 'STORM';
    else if (dopamine > 0.62 && cortisol < 0.2) this.systemWeather = 'FLOW';
    else if (oxytocin > 0.68 && cortisol < 0.25) this.systemWeather = 'WARM';
    else this.systemWeather = 'CLEAR';
    return prev !== this.systemWeather;
  }

  /** Append a hard moment to the trauma archive (same uuid-keyed shape it already uses). */
  _archiveHardMoment(reason) {
    if (Date.now() - this._lastTraumaAt < 30 * 60 * 1000) return; // max one per 30 min
    this._lastTraumaAt = Date.now();
    try {
      let archive = {};
      if (fs.existsSync(this._traumaArchivePath)) {
        archive = JSON.parse(fs.readFileSync(this._traumaArchivePath, 'utf8'));
      }
      const id = `limbic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      archive[id] = {
        id,
        type: 'emotional',
        category: 'hard_moment',
        title: `High-cortisol moment: ${String(reason).slice(0, 60)}`,
        description: `Cortisol reached ${this.limbicState.cortisol.toFixed(2)} — ${reason}. Weather: ${this.systemWeather}.`,
        limbicSnapshot: { ...this.limbicState },
        timestamp: new Date().toISOString()
      };
      // Keep the archive bounded — drop oldest beyond 500 entries
      const keys = Object.keys(archive);
      if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete archive[k];
      fs.writeFileSync(this._traumaArchivePath, JSON.stringify(archive, null, 2), 'utf8');
    } catch { /* archiving must never break feeling */ }
  }

  /**
   * [MY RECENT LIFE] — a compact lived-record block from her actual activity
   * streams: the novel she's writing (aurora-story), overnight autonomous work
   * (work ledger), and active trading sessions (trading intent). Cached 15 min;
   * every read is defensive — a corrupt ledger must never break a chat.
   */
  _getRecentLifeBlock() {
    const now = Date.now();
    if (this._lifeBlockCache && (now - this._lifeBlockCacheAt) < 15 * 60 * 1000) return this._lifeBlockCache;
    this._lifeBlockCacheAt = now;
    const parts = [];
    try {
      const story = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'SOMA', 'aurora-story.json'), 'utf8'));
      const ch = story.chapters?.[story.chapters.length - 1];
      if (story.title && ch) parts.push(`I'm writing a novel, "${story.title}" — ${story.chapters.length} chapters so far, last one ${ch.createdAt ? new Date(ch.createdAt).toLocaleDateString() : 'recently'}.`);
    } catch { /* no story, no line */ }
    try {
      const ledger = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'SOMA', 'autonomous-work-ledger.json'), 'utf8'));
      const recent = (ledger.entries || []).slice(-2).map(e => e.summary).filter(Boolean);
      if (recent.length) parts.push(`Recent autonomous work: ${recent.join(' / ').slice(0, 200)}`);
    } catch { /* no ledger, no line */ }
    try {
      const intent = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'trading', 'trading-intent.json'), 'utf8'));
      const syms = Object.keys(intent.engaged || {});
      if (syms.length) parts.push(`I'm paper trading ${syms.join(', ')} working toward live-trading eligibility.`);
    } catch { /* not trading, no line */ }
    this._lifeBlockCache = parts.length ? `\n\n[MY RECENT LIFE: ${parts.join(' ')}]` : '';
    return this._lifeBlockCache;
  }

  _loadLimbicState() {
    try {
      if (fs.existsSync(this._limbicStatePath)) {
        const raw = fs.readFileSync(this._limbicStatePath, 'utf8');
        const parsed = JSON.parse(raw);
        console.log(`[SOMArbiterV3] Restored limbic state (weather: ${parsed.systemWeather})`);
        return parsed;
      }
    } catch (e) {
      console.warn('[SOMArbiterV3] Could not load limbic state:', e.message);
    }
    return {};
  }

  _saveLimbicState() {
    try {
      const dir = path.dirname(this._limbicStatePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this._limbicStatePath, JSON.stringify({
        systemWeather: this.systemWeather,
        limbicState: this.limbicState,
        internalNarrative: this.internalNarrative,
        savedAt: new Date().toISOString()
      }, null, 2), 'utf8');
    } catch (e) {
      // Non-fatal — never block reasoning for a state save failure
    }
  }

  _initializeASI(opts) {
    this.sandbox = new SandboxRunner({ logger: console });
    this.evaluator = new SolutionEvaluator({ sandbox: this.sandbox });
    this.performancePredictor = new PerformancePredictor({ archivist: this.mnemonic });
    this.performancePredictor.initialize().catch(() => {});
  }

  _initializePersonality(opts) {
    this.emotions = opts.emotionalEngine || new EmotionalEngine({ personalityEnabled: true });
    this.spine = new PersonalitySpine(this);
    this.voice = new PersonalityVoice(this.emotions);
  }

  _initializeChemistry(opts) {
    this.chemistry = new ChemistryArbiter({ system: this });
    this.chemistry.initialize().catch(() => {});

    // Register Tool
    try {
      const toolRegistry = require('../core/ToolRegistry.js').default;
      toolRegistry.registerTool({
        name: 'conduct_chemistry_experiment',
        description: "Conducts a simulated chemical experiment using SOMA's physical substrate. Use this for stoichiometry, equilibrium, or gas law calculations.",
        parameters: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['stoichiometry', 'equilibrium', 'gas_law'] },
            reactants: { type: 'object', description: 'mapping formula to moles, e.g. {"H2": 2, "O2": 1}' },
            products: { type: 'object', description: 'mapping formula to moles' },
            limit_reactant: { type: 'string', description: 'formula of limiting reactant' },
            amount_mol: { type: 'number', description: 'amount of limiting reactant in moles' },
            Kc: { type: 'number', description: 'equilibrium constant' },
            initial_a: { type: 'number', description: 'initial molarity of reactant A' },
            initial_b: { type: 'number', description: 'initial molarity of product B' },
            P: { type: 'number', description: 'pressure in Pa' },
            V: { type: 'number', description: 'volume in m^3' },
            n: { type: 'number', description: 'moles' },
            T: { type: 'number', description: 'temperature in K' }
          },
          required: ['type']
        },
        execute: async (args) => this.chemistry.conductExperiment(args)
      });
    } catch (e) {
      console.error('[SOMArbiterV3] Failed to register chemistry tool:', e.message);
    }
  }

  _initializeAudit(opts) {
    this.auditArbiter = new AuditArbiter({ system: this });
    this.auditArbiter.initialize().catch(() => {});

    // Register Tool
    try {
      const toolRegistry = require('../core/ToolRegistry.js').default;
      toolRegistry.registerTool({
        name: 'three_way_match',
        description: "Performs an enterprise-grade three-way match between a Purchase Order, an Invoice, and a General Ledger (GL) entry. Requires paths to the documents.",
        parameters: {
          type: 'object',
          properties: {
            poPath: { type: 'string', description: 'Path to the Purchase Order (PDF/Image)' },
            invoicePath: { type: 'string', description: 'Path to the Invoice (PDF/Image)' },
            glPath: { type: 'string', description: 'Path to the General Ledger export (Excel)' }
          },
          required: ['poPath', 'invoicePath', 'glPath']
        },
        execute: async (args) => this.auditArbiter.performThreeWayMatch(args.poPath, args.invoicePath, args.glPath)
      });
    } catch (e) {
      console.error('[SOMArbiterV3] Failed to register audit tool:', e.message);
    }
  }

  _initializeContextSearch(opts) {
    this.hound = new ContextSearchArbiter({ system: this });
    this.hound.initialize().catch(() => {});

    // Register Tool
    try {
      const toolRegistry = require('../core/ToolRegistry.js').default;
      toolRegistry.registerTool({
        name: 'justify_discrepancy',
        description: "Autonomously searches local archives (emails, Slack, vault) to find a justification or explanation for a financial discrepancy.",
        parameters: {
          type: 'object',
          properties: {
            discrepancyText: { type: 'string', description: 'Description of the discrepancy found' },
            targetVendor: { type: 'string', description: 'The vendor associated with the transaction' }
          },
          required: ['discrepancyText']
        },
        execute: async (args) => this.hound.resolveDiscrepancy(args.discrepancyText, args.targetVendor)
      });
    } catch (e) {
      console.error('[SOMArbiterV3] Failed to register hound tool:', e.message);
    }
  }

  _initializeRelationshipAuditor(opts) {
    this.relationshipAuditor = new RelationshipAuditorArbiter({ system: this });
    this.relationshipAuditor.initialize().catch(() => {});

    // Register Tool
    try {
      const toolRegistry = require('../core/ToolRegistry.js').default;
      toolRegistry.registerTool({
        name: 'audit_relationships',
        description: "Audits the causal knowledge graph to find suspicious relationship patterns (Triangles of Fraud) for a specific entity.",
        parameters: {
          type: 'object',
          properties: {
            entityName: { type: 'string', description: 'Name of the vendor or employee to audit' }
          },
          required: ['entityName']
        },
        execute: async (args) => this.relationshipAuditor.auditEntityRelationships(args.entityName)
      });
    } catch (e) {
      console.error('[SOMArbiterV3] Failed to register relationship auditor tool:', e.message);
    }
  }

  _initializeRedTeam(opts) {
    this.redTeam = new AdversarialSelfCorrectionArbiter({ system: this });
    this.redTeam.initialize().catch(() => {});

    // Register Tool
    try {
      const toolRegistry = require('../core/ToolRegistry.js').default;
      toolRegistry.registerTool({
        name: 'run_red_team_session',
        description: "Initiates an adversarial stress-test against SOMA's internal logic to identify and patch vulnerabilities autonomously.",
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'The process or arbiter to stress-test' }
          }
        },
        execute: async (args) => this.redTeam.runRedTeamSession(args.target)
      });
    } catch (e) {
      console.error('[SOMArbiterV3] Failed to register red team tool:', e.message);
    }
  }
}

// EXPORT DEFAULT TO SUPPORT DIFFERENT IMPORT STYLES
export default SOMArbiterV3;
