import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import modelResultGuard from './ModelResultGuard.cjs';

const ACTION_CLAIM = /\b(?:i(?:(?:'|’)m| am)?\s+)?(?:pushed|changed|modified|rewrit(?:e|ing|ten)|cutting|replacing|inspected|tested|ran|running|working on|building|implementing|monitoring|watching|traced|mapped|created|fixed|debugging|diving into|experimenting|analyzing|analysing|optimizing|optimising)\b/i;
const REPOSITORY_CLAIM = /\b(?:git diff|files?|memory_store|source code|my code|code structure|commit|node --[a-z-]+|observation\s+\d+|agentic run|failing tests?)\b/i;
const FUTURE_WORK = /(?:\b(?:i (?:will|want to|need to|am going to)|going to)\s+|^\s*will\s+)(?:inspect|rewrite|change|test|look|check|trace|explore|analyze|analyse|optimi[sz]e)\b/i;
// Curiosity messages may ask what Owner is working on; they may not claim SOMA did work.
const FIRST_PERSON_ACTION = /\bI(?:(?:'|’)m| am| have|(?:'|’)ve)?\s+(?:just\s+|already\s+)?(?:pushed|changed|modified|rewrote|rewritten|fixed|tested|ran|deployed|implemented|built|created|patched|refactored|working on|debugging|optimi[sz]ing|building|implementing)\b/i;
// Models also omit "I": "Just completed a pass... Reduced redundancy..." is
// still a claim of completed work, even when labeled as a reflection.
const IMPLICIT_WORK_COMPLETION = /(?:^|\bReflection:\s*|[.!?]\s+)(?:just\s+)?(?:completed|finished|ran|tested|implemented|refactored|patched|deployed|committed|reduced|streamlined)\b/i;
const IMPLICIT_WORK_IN_PROGRESS = /(?:^|\bReflection:\s*|[.!?]\s+)(?:currently\s+|now\s+)?(?:testing|refactoring|streamlining|integrating|editing|modifying|reviewing|inspecting|analy[sz]ing|implementing|working\s+on)\b/i;
const CODE_ARTIFACT_REFERENCE = /\b[A-Za-z_$][\w$]*\.(?:[cm]?js|jsx|tsx?|py)\b|\b[a-z_]{2,}[A-Z][a-z0-9_]{2,}\w*\b/;
const CURIOSITY_KINDS = new Set(['curiosity_share', 'social_checkin']);
const REFLECTION_PREFIX = 'Reflection: ';
const INTERNAL_PROMPT_DIRECTIVE = /(?:^|\n|\s)(?:FILE|INSTRUCTION):\s*\S/;
const INTERNAL_PROMPT_TEXT = /(?:Voice rules:|Recent verified work:|Known data so far:|GoalPlanner:\s*You are|Work on this goal:|\[ACTIVE THOUGHTS\]|\[ACTIVE ATTENTION THREADS\]|\[INTERNAL NARRATIVE\]|\[SOMA IDENTITY\]|\[Who am I talking to\??|\[CURRENTLY CURIOUS ABOUT\]|\[RECENT REFLECTIONS\]|\[COGNITIVE STATE\]|\[WHAT SOMA (?:KNOWS|RECENTLY SHARED)[^\]]*\]|\[NARRATIVE THREAD[^\]]*\]|\[CURRENT (?:SELF|SOCIAL) CONTEXT\]|\bYou are SOMA\b|\bGOAL:\s*["']|Write the update now:|CRITICAL RESPONSE & AUTONOMOUS REMEDIATION CONTRACT)/i;
const NAVEL_GAZING_META = /\b(?:gathering (?:more )?(?:direct )?feedback|evolving interests and priorities|what new insights or connections am i currently exploring|most pressing question on my mind|simmering in that head|converging on today|dive into whatever['’]?s on your mind|what['’]?s really on your mind|what['’]?s been cooking|cooking in your mind|warming up the gears|machinery['’]?s?\s+(?:hum|idling|revving)|bake a cake without a recipe|fun to play along|playing along|overcast out here|didn['’]?t really care about|if that makes sense right now)\b|\bcoffee beans\b.{0,30}\broast\b/i;
const { isRuntimeFailureText } = modelResultGuard;

function normalize(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9$%.-]+/g, ' ').trim();
}

function tokens(text) {
    return new Set(normalize(text).split(/\s+/).filter(token => token.length > 3));
}

function similarity(a, b) {
    const left = tokens(a), right = tokens(b);
    if (!left.size || !right.size) return 0;
    let overlap = 0;
    for (const token of left) if (right.has(token)) overlap++;
    return overlap / (left.size + right.size - overlap);
}

export class OutboundAutonomyGate {
    constructor({ statePath = 'SOMA/outbound-autonomy-gate.json', now = () => Date.now() } = {}) {
        this.statePath = path.resolve(statePath);
        this.now = now;
        this.state = { version: 1, recent: [], suppressed: [] };
        try { this.state = { ...this.state, ...JSON.parse(fs.readFileSync(this.statePath, 'utf8')) }; } catch {}
    }

    evaluate({ message, source = 'unknown', kind = 'unknown', verified = false, evidence = null, operatorWorkPending = false } = {}) {
        const text = String(message || '').trim();
        if (!text) return this._deny('empty_message', { text, source, kind });
        if (INTERNAL_PROMPT_TEXT.test(text) || INTERNAL_PROMPT_DIRECTIVE.test(text)) return this._deny('internal_prompt_leak', { text, source, kind });
        if ((kind === 'reflection' || kind === 'social_checkin') && (NAVEL_GAZING_META.test(text) || /"\s*\[/.test(text))) {
            return this._deny('reflection_low_signal_meta', { text, source, kind });
        }
        const now = this.now();
        this._prune(now);

        if (kind === 'unknown') return this._deny('unclassified_autonomous_message', { text, source, kind });
        if (kind === 'reflection' && operatorWorkPending) return this._deny('operator_work_pending', { text, source, kind });
        if (kind === 'reflection' && isRuntimeFailureText(text)) return this._deny('reflection_contains_runtime_failure', { text, source, kind });

        if (kind === 'verified_work' && (!verified || !evidence)) return this._deny('verified_work_missing_receipt', { text, source, kind });
        if (kind === 'reflection' && (ACTION_CLAIM.test(text) || REPOSITORY_CLAIM.test(text) || FUTURE_WORK.test(text) || IMPLICIT_WORK_COMPLETION.test(text) || IMPLICIT_WORK_IN_PROGRESS.test(text) || CODE_ARTIFACT_REFERENCE.test(text))) {
            return this._deny('reflection_contains_work_or_repository_claim', { text, source, kind });
        }
        if (CURIOSITY_KINDS.has(kind)) {
            if (!evidence) return this._deny('curiosity_message_missing_evidence', { text, source, kind });
            if (FIRST_PERSON_ACTION.test(text) || isRuntimeFailureText(text)) return this._deny('curiosity_message_claims_work', { text, source, kind });
        }
        if (!verified && kind !== 'trading_alert' && (ACTION_CLAIM.test(text) || REPOSITORY_CLAIM.test(text) || IMPLICIT_WORK_COMPLETION.test(text) || IMPLICIT_WORK_IN_PROGRESS.test(text))) {
            return this._deny('unsupported_action_claim', { text, source, kind });
        }

        const cooldown = kind === 'trading_daily' ? 20 * 60 * 60_000
            : kind === 'trading_resume' ? 6 * 60 * 60_000
            : kind === 'trading_alert' ? 5 * 60_000
            : kind === 'reflection' ? 8 * 60 * 60_000
            : kind === 'social_checkin' ? 12 * 60 * 60_000
            : 30 * 60_000;
        const trading = kind === 'trading_alert' || kind === 'trading_resume' || kind === 'trading_daily';
        const recent = this.state.recent.find(item => now - item.at < cooldown && (
            item.fingerprint === this._fingerprint(text) || (!trading && similarity(item.message, text) >= (kind === 'reflection' ? 0.42 : 0.72))
        ));
        if (recent) return this._deny('duplicate_or_low_novelty', { text, source, kind });

        const deliveredText = kind === 'reflection' && !text.startsWith(REFLECTION_PREFIX) ? `${REFLECTION_PREFIX}${text}` : text;
        const receipt = { id: crypto.randomUUID(), allowed: true, at: now, source, kind, reason: verified ? 'verified_evidence' : kind };
        this.state.recent.push({ at: now, source, kind, message: deliveredText, fingerprint: this._fingerprint(deliveredText), receiptId: receipt.id });
        this._save();
        return { allowed: true, text: deliveredText, receipt };
    }

    validatesReceipt(receipt, { message, source, kind } = {}) {
        if (!receipt?.allowed || !receipt.id) return false;
        const expectedFingerprint = this._fingerprint(message);
        return this.state.recent.some(item =>
            item.receiptId === receipt.id &&
            item.source === source &&
            item.kind === kind &&
            item.fingerprint === expectedFingerprint
        );
    }

    revokeUndeliveredReceipt(receipt) {
        if (!receipt?.id) return false;
        const before = this.state.recent.length;
        this.state.recent = this.state.recent.filter(item => item.receiptId !== receipt.id);
        if (this.state.recent.length === before) return false;
        this._save();
        return true;
    }

    _deny(reason, { text, source, kind }) {
        const receipt = { id: crypto.randomUUID(), allowed: false, at: this.now(), source, kind, reason };
        this.state.suppressed.push({ ...receipt, message: String(text).slice(0, 500) });
        this.state.suppressed = this.state.suppressed.slice(-200);
        this._save();
        return { allowed: false, text: '', receipt };
    }

    _fingerprint(text) { return crypto.createHash('sha256').update(normalize(text)).digest('hex').slice(0, 20); }
    _prune(now) { this.state.recent = this.state.recent.filter(item => now - item.at < 24 * 60 * 60_000).slice(-200); }
    _save() { try { fs.mkdirSync(path.dirname(this.statePath), { recursive: true }); fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2)); } catch {} }
}

export const outboundAutonomyGate = new OutboundAutonomyGate();
export default outboundAutonomyGate;
