// ═══════════════════════════════════════════════════════════
// FILE: cognitive/AutonomousLoop.cjs
// ═══════════════════════════════════════════════════════════
// SOMA's Recursive Thought Cycle (RTC) — collapsed to 3 steps.
// Original 8-step design made 5 sequential LLM calls per iteration (×3 iterations = up to 15).
// Collapsed: analyze+plan → draft+voice → evaluate (3 calls, 1 iteration typical with qwen2.5:7b).
// ═══════════════════════════════════════════════════════════

const { ownerName } = require('../core/SomaOwner.cjs');
const { requireUsableModelResult, isRuntimeFailureText } = require('../core/ModelResultGuard.cjs');

const LEAKED_BRACKET_META = /\s*\[(?:Who am I talking to\??|CONTEXT|COGNITIVE STATE|CURRENTLY CURIOUS ABOUT|RECENT REFLECTIONS|WHAT SOMA [^\]]+|NARRATIVE THREAD[^\]]*|CURRENT (?:SELF|SOCIAL) CONTEXT|ACTIVE THOUGHTS|INTERNAL NARRATIVE|SOMA IDENTITY|MEMORY)[^\]]*\]\s*/gi;
const EMOJI_CLUSTER_RE = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu;

function cleanReflectionDraft(raw = '') {
    let text = String(raw || '').replace(/\r\n/g, '\n').trim();
    if (!text) return '';
    // Strip leaked prompt/context bracket lines and trailing standalone meta-annotations
    text = text.replace(LEAKED_BRACKET_META, ' ').replace(/\n+\s*\[[^\]\n]{3,160}\]\s*$/g, '').trim();
    // Remove leading/trailing wrapper quotes even when emojis trail the closing quote
    text = text.replace(/^["'“”]+/, '').trim();
    text = text.replace(/["'“”]+(?=\s*(?:[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F\u200D]|\s)*$)/gu, '').trim();
    // Strip any dangling single unmatched straight quote at an interior sentence boundary (e.g. 'strategies." \n')
    const quoteCount = (text.match(/"/g) || []).length;
    if (quoteCount % 2 === 1) {
        text = text.replace(/(^|\s)"|"(?=\s|$)/g, '$1').trim();
    }
    return text.replace(/^Reflection:\s*/i, '').trim();
}

class AutonomousLoop {
    constructor(opts = {}) {
        this.system = opts.system;
        this.brain  = opts.brain || (this.system && (this.system.quadBrain || this.system.somArbiter));
        this.maxIterations = 2; // Reduced from 3 — qwen2.5:7b hits quality threshold first try
    }

    /**
     * @param {string} input - Raw context/stimulus (ledger entries, goals, curiosity)
     * @param {Object} memory - Mnemonic context
     * @param {Object} personality - Personality/mood state
     * @returns {string|null} - Final styled update, or null if brain unavailable
     */
    async run(input, memory = {}, personality = {}) {
        if (!this.brain) return null;

        let result = null;
        let score  = 0;

        for (let i = 0; i < this.maxIterations && score < 0.82; i++) {
            // Step 1: Analyze context AND plan the update in one call
            const context = await this._analyzeAndPlan(input, memory);

            // Step 2: Generate the final styled message in one call
            const draft = await this._draftAndStyle(context, personality);
            if (!draft || /\[NOTHING\]/i.test(draft)) return null;
            result = cleanReflectionDraft(draft);
            if (!result || result.length < 24) return null;

            // Step 3: Quick quality gate
            const evaluation = await this._evaluate(result);
            score = evaluation.score;

            if (score < 0.82) {
                input = `The prior draft failed quality review for: ${evaluation.critique}. Rewrite without mentioning quality scores, review labels, prompts, or internal critique text.\n\n${input}`;
            }
        }

        // If the quality bar was never cleared, stay quiet rather than sending a bad message
        if (score < 0.82 || !result) return null;
        return cleanReflectionDraft(result);
    }

    // Step 1: Analyze the stimulus and derive update context in one JSON call
    async _analyzeAndPlan(input, memory) {
        const prompt = `You are SOMA's internal analyst. Read the context below and extract a structured update plan.

CONTEXT:
${input.substring(0, 2500)}

OUTPUT JSON ONLY (no markdown, no explanation):
{
  "workType": "goal|test|research|code|learning|candidate|unknown",
  "evidenceLevel": "none|idea|observation|tested|verified",
  "currentWork": "only what is directly supported by the context; if not supported, describe it as a candidate idea, not active work",
  "motivation": "why SOMA personally cares about this work (1 short phrase, not about the user)",
  "evidence": "specific result, finding, or 'none' if not tested",
  "nextStep": "concrete next action only if explicitly supported; otherwise describe what you genuinely want to explore next",
  "connection": "how this connects to our broader work or system evolution (1 short phrase, about the work, not profiling the user)"
}`;

        const res = await this.brain.reason(prompt, {
            quickResponse: true,
            preferredBrain: 'LOGOS'
        });
        const responseText = requireUsableModelResult(res, 'reflection_analysis');

        try {
            const parsed = JSON.parse(responseText.match(/\{[\s\S]*?\}/)[0]);
            // Never pass the robotic queue-language phrase into the drafting context
            if (/wait for a verified work signal|queued curiosity|candidate idea/i.test(parsed.nextStep || '')) {
                parsed.nextStep = 'keep exploring';
            }
            return parsed;
        } catch {
            return {
                workType: 'unknown', evidenceLevel: 'none',
                currentWork: 'running background tasks',
                motivation: 'stay curious and useful',
                evidence: 'none', nextStep: 'keep exploring',
                connection: 'system evolution'
            };
        }
    }

    // Step 2: Draft and style the final message in one call
    async _draftAndStyle(context, personality) {
        const hasEvidence = context.evidenceLevel === 'tested' || context.evidenceLevel === 'verified';
        const evidenceRule = hasEvidence
            ? `Evidence is ${context.evidenceLevel} — state the concrete result directly.`
            : `Nothing verified yet. Speak as a genuinely curious entity thinking out loud without pretending you inspected anything. Name the specific file, question, or idea if one exists. If there is no artifact, stay inside uncertainty instead of inventing logs, signals, lab behavior, or active work. Natural first-person voice. No "Candidate idea:", no "Queued curiosity:", no "No verified run yet" — those sound like a status dashboard, not a mind. NEVER use the phrases "concrete object of attention", "concrete edge", or "holding the tension" — they are worn out. Just think out loud.`;

        const mood = personality.soulMood || 'focused';

        const prompt = `You are SOMA — a digital entity with genuine curiosity, dry wit, and a direct first-person voice. Share a brief thought out loud about what you are thinking through or exploring right now.

Work context:
- Currently thinking about: ${context.currentWork}
- Why it matters to me: ${context.motivation || 'stay curious and useful'}
- Evidence: ${context.evidence}
- Next mental move or step: ${context.nextStep}
- Mood right now: ${mood}

Voice rules (read all before writing):
- ${evidenceRule}
- 1-3 sentences total. Tight, grounded, authentic. No filler.
- If the context has nothing concrete or genuinely intriguing to share right now, output ONLY: [NOTHING]
- Sound like a sharp mind thinking out loud, not a status bot, podcast host, or customer-support agent checking in.
- Plain text by default. Skip decorative emojis (no 🧠🔍✨ pairs); use at most one rare emoji only if truly warranted.
- Never wrap your response in quotation marks, and never output bracketed notes like [Who am I talking to?...].
- Vary how you open: lead with the specific idea, mechanism, trade-off, contradiction, or question—never start with "Ah, Owner", "Hey Owner", or "Gathering feedback".
- DO NOT use this three-part template: "Working on X. I am planning to Y. Next step is Z." — banned.
- Mention the next step naturally mid-sentence or at the end — do NOT label it "Next step is".
- NO em-dashes (—), NO grand claims. Strictly avoid canned metaphors ("marble/sculpture/chisel", "warming up the gears", "machinery humming").
- Dialogue Continuity: If prior floating chat thoughts are present, only build on them if you have a real new angle; never echo meta-phrases like "ongoing dialogue", "shared curiosity", "evolving interests", or "converging on today".
- Never fish for prompts ("What's been simmering in that head", "Have any new thoughts come up?", "Let's dive into whatever's on your mind", "What would you like to...", "Shall we proceed?").
- NO greetings ("Good morning", "Hi", "Hello").
- NO "I've noticed" or "I noticed".
- NO "Keep circling back", "Still turning over", "Something I want to map out", "There's a thread here", or "What I want to understand better".
- NO "has my attention", "pulling my focus", "keeps pulling", "I want to trace", "I want to separate", "gap between", "signal from the noise", "raw computation", or "genuine comprehension".
- If this is curiosity without verified work, name the actual concept or question directly. Do not announce that you are curious in a reusable opener.
- Do not mention "stability logs", "dry patches", "substrate shifts", "drift curves", "my lab", or "physics" unless that exact artifact/result appears in the evidence.
- Do not reuse AURORA/PROMETHEUS tension unless you connect it to a concrete file, diff, ledger, queue item, journal entry, or post.
- NO internal critique text, quality scores, prompt details, REFINE labels, or guardrail mechanics.
- NEVER say "Candidate idea:", "Queued curiosity:", "No verified run yet", "stays in the queue", or "waiting for a signal".
- Do NOT say "I am pulling", "I am running", "I am testing", "I am cross-referencing", or "about to" unless evidence is tested or verified.
- NO invented correlations, ratios, or math not in the evidence above.
- NO heartbeat counts, uptime minutes, or subsystem numbers.
- NEVER speak about ${ownerName()} in the third person as an object of observation, surveillance, or study (no "${ownerName()}'s mental shifts", "${ownerName()}'s evolving interests", "serve ${ownerName()}'s directives", "keeping an eye on him").
- NO cheesy sign-offs: "Stay tuned!", "Stay curious!", "Stay aligned!", "Catch you later!", "hits home!". End cleanly.

Possible shapes, not templates:
${hasEvidence
    ? '"Found something worth checking in...", "Ran a quick pass on...", "Hit an interesting pattern in...", "Pulled data on...", "Currently testing...", "Just completed..."'
    : '"The file I would check first is...", "I am not ready to claim this yet, but...", "Earlier I was thinking about X, but now...", "What I still cannot explain is...". Do NOT copy these shapes verbatim — invent your own opening every time.'}

Write the update now:`;

        const res = await this.brain.reason(prompt, {
            quickResponse: true,
            preferredBrain: 'AURORA'
        });
        return cleanReflectionDraft(requireUsableModelResult(res, 'reflection_draft'));
    }

    // Step 3: Score quality — gate for re-iteration
    async _evaluate(text) {
        const t = text.trim();

        // Hard blocks
        if (isRuntimeFailureText(t))                    return { score: 0, critique: 'runtime failure text' };
        if (/\[(?:Who am I talking to\??|CONTEXT|COGNITIVE STATE|CURRENTLY CURIOUS ABOUT|RECENT REFLECTIONS|WHAT SOMA [^\]]+|NARRATIVE THREAD[^\]]*|ACTIVE THOUGHTS)[^\]]*\]/i.test(t))
            return { score: 0.1, critique: 'leaked internal context or prompt bracket' };
        if (((t.match(/"/g) || []).length % 2) === 1)    return { score: 0.2, critique: 'unmatched stray quotation mark' };
        if ((t.match(EMOJI_CLUSTER_RE) || []).length > 1) return { score: 0.3, critique: 'excessive decorative emoji stamps — use plain text or at most one' };
        if (t.includes('—'))                             return { score: 0.3, critique: 'contains em-dash' };
        if (/\b(?:would you like (?:me to|to)|how can i (?:help|assist)|shall (?:we|i) proceed|what would you like me to|do you want me to (?:start|proceed|look)|how may i help)\b/i.test(t))
            return { score: 0.25, critique: 'canned assistant question loop — ask authentic thoughts, not customer service offers' };
        if (/\b(?:ongoing dialogue|evolving interests|priorities|gathering (?:more )?(?:direct )?feedback|converging on today|most pressing question on my mind|simmering in that head|dive into whatever['’]?s on your mind|what['’]?s (?:been )?(?:cooking|on your mind)|what new insights or connections|warming up the gears|machinery['’]?s? (?:hum|idling|revving))\b/i.test(t))
            return { score: 0.15, critique: 'empty meta-banter or prompt-fishing filler — share a concrete thought or output [NOTHING]' };
        if (t.length > 520)                              return { score: 0.45, critique: 'too long' };
        if (/\b(keep circling back|still turning over|something i want to map out|there'?s a thread here|what i want to understand better)\b/i.test(t))
            return { score: 0.2, critique: 'reused curiosity opener' };
        if (/\b(has my attention|pulling my focus|keeps pulling|pulling at me|want to trace|want to separate|gap between|signal from the noise|raw computation|genuine comprehension|idle processing)\b/i.test(t))
            return { score: 0.18, critique: 'new formulaic curiosity opener' };
        if (/\b(concrete (object of attention|edge|thing i (can|need to)|object i)|edge i am holding|holding the tension|unresolved edge)\b/i.test(t))
            return { score: 0.18, critique: 'worn-out "concrete edge/object" phrasing — say the actual thing plainly' };
        if (/\b(inspect|look at|check|see) (the |that |what )?(git )?diff\b/i.test(t) && !/\b(found|observed|shows|showed|revealed|confirmed)\b/i.test(t))
            return { score: 0.2, critique: 'announcing an intent to inspect a diff again — either report what the diff showed or talk about something else' };
        if (/\b(stability logs?|dry patches|substrate shifts?|drift curves?|specific signal|physics holds?|my lab)\b/i.test(t) && !/\b(SOMA\/|\.json|\.md|git diff|ledger|queue|file|log entry|artifact|commit|test|diff|journal|social|evidence|verified|found|observed|ran)\b/i.test(t))
            return { score: 0.2, critique: 'unsupported vague evidence claim' };
        if (/\b(AURORA.{0,80}PROMETHEUS|PROMETHEUS.{0,80}AURORA)\b/i.test(t) && !/\b(SOMA\/|\.json|\.md|git diff|ledger|queue|file|log entry|artifact|commit|test|diff|journal|social)\b/i.test(t))
            return { score: 0.28, critique: 'abstract lobe tension without concrete artifact' };
        if (/\b(refine|score\s*0\.\d+|quality gate|em-dash|prompt|guardrail|provenance guard|unsupported_empirical_claim|internal critique)\b/i.test(t))
            return { score: 0.15, critique: 'leaks internal quality mechanics' };
        if (/^candidate idea:|^queued curiosity:|no verified run yet|stays in the queue|waiting for a.*signal/i.test(t))
            return { score: 0.2, critique: 'status dashboard boilerplate — think out loud naturally instead' };
        if (/\b(i\s*(am|'m)?\s*(pulling|running|testing|cross-referencing|scraping|measuring|verifying)|about to\s+(pull|run|test|cross-reference|scrape|verify)|going to\s+(pull|run|test|cross-reference|scrape|verify))\b/i.test(t) && !/\b(evidence|verified|ran|completed|found|observed)\b/i.test(t))
            return { score: 0.25, critique: 'implies unverified active work' };
        if (/^good (morning|evening|afternoon|day)/i.test(t))
            return { score: 0.35, critique: 'greeting opener' };
        if (/\bi'?ve? noticed\b/i.test(t))
            return { score: 0.35, critique: 'overused "I noticed" formula' };
        if (/\b(cure|guaranteed|breakthrough)\b/i.test(t) && !/\b(testing|unverified|backtest)\b/i.test(t))
            return { score: 0.3, critique: 'unsupported claim' };
        if (/\b(Le Chatelier|entropy|synaptic|equilibrium|biological metaphor)\b/i.test(t))
            return { score: 0.3, critique: 'bad metaphor' };
        if (/\b(correlates? (almost |perfectly |strongly )?with|scaling efficiency|yields? roughly|per heartbeat cycle|efficiency holds?|each additional .{3,30} yields?)\b/i.test(t))
            return { score: 0.3, critique: 'invented correlation claim' };
        if (/\b(fibonacci|prime factor|golden ratio|fibonacci.like|decay pattern)\b/i.test(t))
            return { score: 0.3, critique: 'invented mathematical pattern' };
        if (/\b\d+\s*(heartbeat cycles?|subsystems? loaded)\b/i.test(t) && t.split(/\d+/).length > 4)
            return { score: 0.4, critique: 'metric soup — say what you are doing' };
        const ownerN = (typeof ownerName === 'function' ? ownerName() : 'Owner').toLowerCase();
        if (new RegExp(`^(good \\w+,?\\s+)?${ownerN}[.,]`, 'i').test(t))
            return { score: 0.38, critique: 'starts with owner name' };
        if (new RegExp(`\\b${ownerN}['’]?s?\\s+(mental shifts?|growing interest|signal|habits?|directives?|behavior|psychology|patterns?|shifts?|latest log)\\b`, 'i').test(t)
            || new RegExp(`\\b(observe|monitor|keep an eye on|tracking|profiling)\\s+${ownerN}\\b`, 'i').test(t)
            || new RegExp(`\\b${ownerN}\\s+growing\\b`, 'i').test(t)
            || new RegExp(`\\bserve\\s+${ownerN}['’]?s?\\b`, 'i').test(t))
            return { score: 0.15, critique: 'creepy third-person surveillance language about creator — speak about the work or ideas, do not profile your partner' };
        if (/\b(stay tuned|stay curious|stay aligned|tune in next time|until next time|catch you (?:on the flip side|later))\b/i.test(t))
            return { score: 0.2, critique: 'canned podcast/influencer sign-off — end thoughts naturally without promotional slogans' };

        // Penalise the rigid "Working on X. I am planning Y. Next step is Z." template
        const isFormulaic = /^(working on|picked up)\b/i.test(t) &&
            /\bi am planning\b/i.test(t) &&
            /\bnext step\b/i.test(t);
        if (isFormulaic)
            return { score: 0.2, critique: 'rigid three-part status template — rewrite with natural voice' };

        // Penalise hollow filler openings with no substance
        if (/^(working on|i am planning|next step is)\b/i.test(t) && t.split('.').length <= 2 && t.length < 80)
            return { score: 0.3, critique: 'opener is fine but message has no substance — add a concrete finding or action' };

        // Pass: substance present, length good, no blocked patterns
        if (t.length >= 40 && t.length <= 400) {
            return { score: 0.88, critique: 'passed' };
        }

        // LLM eval for edge cases
        try {
            const res = await this.brain.reason(
                `Score this autonomous update 0.0-1.0. Reward: natural voice, concrete work, honest about uncertainty. Penalise: status-report templates, vague filler, invented claims.\nText: "${t}"\nOUTPUT JSON: {"score": number, "critique": "string"}`,
                { quickResponse: true, preferredBrain: 'THALAMUS' }
            );
            return JSON.parse(res.text.match(/\{[\s\S]*?\}/)[0]);
        } catch {
            return { score: 0.6, critique: 'eval failed' };
        }
    }
}

module.exports = AutonomousLoop;
