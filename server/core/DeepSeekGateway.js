import fs from 'fs';
import path from 'path';
import costLedger from './CostLedger.js';
import computeScheduler from './ComputeScheduler.js';
import { INFERENCE_ROUTING_POLICY } from '../../core/InferenceRoutingPolicy.js';

const ENDPOINT = 'https://api.deepseek.com/v1/chat/completions';
const STATE_PATH = path.join(process.cwd(), 'data', 'deepseek-gateway-state.json');

function numberEnv(name, fallback) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) ? value : fallback;
}

function textContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(item => item?.text || item?.content || '').join('\n');
    return content == null ? '' : JSON.stringify(content);
}

export function estimateTokens(value) {
    return Math.ceil(String(value || '').length / 4);
}

export function estimateMessageTokens(messages = [], tools = null) {
    const messageTokens = messages.reduce((sum, message) =>
        sum
        + estimateTokens(textContent(message?.content))
        + estimateTokens(message?.tool_calls ? JSON.stringify(message.tool_calls) : '')
        + 8, 0);
    return messageTokens + estimateTokens(tools ? JSON.stringify(tools) : '');
}

function trimContent(content, maxChars) {
    const value = textContent(content);
    if (value.length <= maxChars) return value;
    const head = Math.max(500, Math.floor(maxChars * 0.2));
    const tail = Math.max(1000, maxChars - head - 60);
    return `${value.slice(0, head)}\n[...context compacted by DeepSeekGateway...]\n${value.slice(-tail)}`;
}

export function compactMessages(messages = [], { priority = 'background', maxInputTokens = null } = {}) {
    const tokenLimit = maxInputTokens || (priority === 'human'
        ? numberEnv('SOMA_DEEPSEEK_HUMAN_MAX_INPUT_TOKENS', 48_000)
        : numberEnv('SOMA_DEEPSEEK_BACKGROUND_MAX_INPUT_TOKENS', 16_000));
    const charBudget = Math.max(4000, tokenLimit * 4);
    const normalized = messages.map(message => ({
        ...message,
        content: trimContent(message?.content, message?.role === 'tool' ? 6000 : priority === 'human' ? 24000 : 12000),
    }));
    if (estimateMessageTokens(normalized) <= tokenLimit) return normalized;

    const system = normalized.find(message => message.role === 'system');
    const selected = [];
    let used = system ? Math.min(textContent(system.content).length, Math.floor(charBudget * 0.35)) : 0;
    for (let index = normalized.length - 1; index >= 0; index--) {
        const message = normalized[index];
        if (message === system) continue;
        const content = textContent(message.content);
        const remaining = charBudget - used;
        if (remaining <= 500) break;
        const compacted = { ...message, content: trimContent(content, Math.min(content.length, remaining)) };
        selected.unshift(compacted);
        used += textContent(compacted.content).length + 32;
    }
    if (system) {
        selected.unshift({ ...system, content: trimContent(system.content, Math.floor(charBudget * 0.35)) });
    }
    const selectedToolCalls = new Set(selected.flatMap(message =>
        Array.isArray(message.tool_calls) ? message.tool_calls.map(call => call.id).filter(Boolean) : []
    ));
    return selected.filter(message => message.role !== 'tool' || selectedToolCalls.has(message.tool_call_id));
}


export function normalizeDeepSeekModel(model) {
    const raw = model || process.env.DEEPSEEK_MODEL || 'deepseek-flash';
    const lower = String(raw).toLowerCase().trim();
    if (lower.includes('flash') || lower.includes('v4.1') || lower === 'deepseek-chat') return 'deepseek-flash';
    if (lower.includes('v4-pro') || lower.includes('pro')) return 'deepseek-v4-pro';
    if (lower.includes('reasoner') || lower.includes('r1')) return 'deepseek-reasoner';
    return raw;
}

function combineSignal(signal, timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export class DeepSeekGateway {
    constructor({ statePath = STATE_PATH, now = () => Date.now(), fetchImpl = (...args) => fetch(...args) } = {}) {
        this.statePath = statePath;
        this.now = now;
        this.fetchImpl = fetchImpl;
        this.endpoint = process.env.DEEPSEEK_ENDPOINT || ENDPOINT;
        // All concurrency arbitration now lives in the ComputeScheduler (the CPU
        // scheduler for SOMA's mind): human calls get reserved headroom, background
        // cognition is capped and priority-drained. See ComputeScheduler.js.
    }

    _loadState() {
        try { return JSON.parse(fs.readFileSync(this.statePath, 'utf8')); }
        catch { return { backgroundCircuitUntil: 0, incidents: [] }; }
    }

    _saveState(state) {
        fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
        const temporary = `${this.statePath}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
        fs.renameSync(temporary, this.statePath);
    }

    _assertAccountAvailable() {
        const account = this._loadState().account || {};
        if (this._accountProbeInFlight || Number(account.retryAt || 0) > this.now() || Number(account.probeUntil || 0) > this.now()) {
            const error = new Error('DeepSeek account temporarily unavailable; use local inference until the next eligible request');
            error.code = 'DEEPSEEK_ACCOUNT_UNAVAILABLE';
            error.retryAt = Math.max(account.retryAt || 0, account.probeUntil || 0);
            throw error;
        }
    }

    noteAccountUnavailable(reason = 'account_balance_rejected') {
        const state = this._loadState();
        const failures = Math.min(8, Number(state.account?.failures || 0) + 1);
        const base = Math.max(60000, numberEnv('SOMA_DEEPSEEK_ACCOUNT_COOLDOWN_MS', 3600000));
        state.account = { failures, probeUntil: 0, reason: reason === 'operator_reported_no_credit' ? reason : 'account_balance_rejected',
            failedAt: this.now(), retryAt: this.now() + Math.min(86400000, base * 2 ** (failures - 1)) };
        this._saveState(state);
        return state.account;
    }

    async _fetchAvailable(url, options) {
        this._assertAccountAvailable();
        const initial = this._loadState();
        const recovering = Boolean(initial.account?.failures);
        if (recovering) {
            this._accountProbeInFlight = true;
            initial.account.probeUntil = this.now() + 120000;
            this._saveState(initial);
        }
        try {
            const response = await this.fetchImpl(url, options);
            if (!response.ok) {
                const message = (await response.text().catch(() => '')).slice(0, 500);
                const error = new Error(`DeepSeek HTTP ${response.status}: ${message}`);
                error.status = response.status;
                throw error;
            }
            if (recovering || this._loadState().account?.failures) {
                const state = this._loadState();
                state.account = { failures: 0, retryAt: 0, probeUntil: 0, recoveredAt: this.now() };
                this._saveState(state);
            }
            return response;
        } catch (error) {
            const balanceError = error.status === 402 || error.status !== 429
                && /insufficient balance|payment required|quota exceeded|billing/i.test(error.message);
            if (balanceError) this.noteAccountUnavailable();
            else if (recovering) {
                const state = this._loadState();
                state.account = { ...state.account, failures: Math.max(1, Number(state.account?.failures || 0)), probeUntil: 0,
                    failedAt: this.now(), retryAt: this.now() + 60000 };
                this._saveState(state);
            }
            throw error;
        } finally { if (recovering) this._accountProbeInFlight = false; }
    }

    _checkAnomaly(priority) {
        if (priority === 'human') return { ok: true };
        const state = this._loadState();
        if (state.backgroundCircuitUntil > Date.now()) {
            return { ok: false, reason: 'background_anomaly_circuit_open', until: state.backgroundCircuitUntil };
        }

        const windowMs = numberEnv('SOMA_DEEPSEEK_ANOMALY_WINDOW_MS', 5 * 60_000);
        const recent = costLedger.getWindowReport(windowMs, 0, 'background');
        const previous = costLedger.getWindowReport(windowMs, windowMs, 'background');
        const hardLimit = numberEnv('SOMA_DEEPSEEK_BACKGROUND_CALLS_PER_WINDOW', 30);
        const minimumForRatio = numberEnv('SOMA_DEEPSEEK_ANOMALY_MIN_CALLS', 12);
        const ratio = numberEnv('SOMA_DEEPSEEK_ANOMALY_RATIO', 2);
        const anomalous = recent.calls >= hardLimit
            || (recent.calls >= minimumForRatio && previous.calls > 0 && recent.calls >= previous.calls * ratio);
        if (!anomalous) return { ok: true, recent, previous };

        const cooldownMs = numberEnv('SOMA_DEEPSEEK_ANOMALY_COOLDOWN_MS', 15 * 60_000);
        state.backgroundCircuitUntil = Date.now() + cooldownMs;
        state.incidents = [...(state.incidents || []), {
            detectedAt: Date.now(),
            reason: 'background_call_rate_anomaly',
            recent,
            previous,
            circuitUntil: state.backgroundCircuitUntil,
        }].slice(-100);
        this._saveState(state);
        return { ok: false, reason: 'background_call_rate_anomaly', until: state.backgroundCircuitUntil, recent, previous };
    }

    _prepare({ model = process.env.DEEPSEEK_MODEL || 'deepseek-flash', messages = [], tools = null, maxTokens = 1024, priority = 'background', actor = 'SOMA', action = 'unknown', dailyCallLimit = null, dailyActorCap = null } = {}) {
        if (priority !== 'human') {
            const error = new Error('Background inference is local-only; use the local model');
            error.code = 'DEEPSEEK_LOCAL_ONLY';
            throw error;
        }
        this._assertAccountAvailable();
        const anomaly = this._checkAnomaly(priority);
        if (!anomaly.ok) {
            const error = new Error(`DeepSeek background request blocked: ${anomaly.reason}`);
            error.code = 'DEEPSEEK_ANOMALY_BLOCKED';
            error.details = anomaly;
            throw error;
        }

        const resolvedModel = normalizeDeepSeekModel(model);
        const compactedMessages = compactMessages(messages, { priority });
        const inputTokens = estimateMessageTokens(compactedMessages, tools);
        const reservationResult = costLedger.reserve({
            model: resolvedModel,
            inputTokens,
            maxOutputTokens: maxTokens,
            actor,
            action,
            priority,
            dailyCallLimit,
            dailyActorCap,
        });
        if (!reservationResult.ok) {
            const error = new Error(`DeepSeek request blocked: ${reservationResult.reason}`);
            error.code = 'DEEPSEEK_BUDGET_BLOCKED';
            error.details = reservationResult;
            throw error;
        }
        return { compactedMessages, inputTokens, reservation: reservationResult.reservation, resolvedModel };
    }

    async complete({ apiKey = process.env.DEEPSEEK_API_KEY, model = 'deepseek-chat', messages = [], tools = null, toolChoice = null, maxTokens = 1024, temperature = 0.7, priority = 'background', actor = 'SOMA', action = 'unknown', dailyCallLimit = null, dailyActorCap = null, timeoutMs = 45_000, signal = null, responseFormat = null, reasoningEffort = null } = {}) {
        if (!apiKey) throw new Error('DEEPSEEK_API_KEY not configured');
        if (reasoningEffort !== null && !['none', 'low', 'high', 'max'].includes(reasoningEffort)) throw new Error('Invalid DeepSeek reasoning effort');
        const prepared = this._prepare({ model, messages, tools, maxTokens, priority, actor, action, dailyCallLimit, dailyActorCap });
        const body = {
            model: prepared.resolvedModel,
            messages: prepared.compactedMessages,
            temperature,
            max_tokens: maxTokens,
        };
        if (tools?.length) body.tools = tools;
        if (toolChoice) body.tool_choice = toolChoice;
        if (responseFormat) body.response_format = responseFormat;
        if (reasoningEffort !== null) body.reasoning_effort = reasoningEffort;

        // Route through the compute scheduler so background cognition can never
        // starve foreground (human) work. Priority classes: human | goal | idle.
        return computeScheduler.schedule(priority, async () => {
            try {
                const response = await this._fetchAvailable(this.endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                    body: JSON.stringify(body),
                    signal: combineSignal(signal, timeoutMs),
                });
                if (!response.ok) {
                    const payload = await response.json().catch(async () => ({ message: await response.text().catch(() => '') }));
                    throw new Error(payload?.error?.message || payload?.message || `DeepSeek HTTP ${response.status}`);
                }
                const data = await response.json();
                const usage = data.usage || {};
                costLedger.commitReservation(prepared.reservation.id, {
                    inputTokens: usage.prompt_tokens || prepared.inputTokens,
                    outputTokens: usage.completion_tokens || estimateTokens(data.choices?.[0]?.message?.content || ''),
                    metadata: { requestModel: model, compacted: prepared.compactedMessages.length !== messages.length },
                });
                return { data, usage, messages: prepared.compactedMessages };
            } catch (error) {
                costLedger.releaseReservation(prepared.reservation.id);
                throw error;
            }
        });
    }

    async openStream({ apiKey = process.env.DEEPSEEK_API_KEY, model = 'deepseek-chat', messages = [], maxTokens = 512, temperature = 0.7, priority = 'human', actor = 'SOMA', action = 'stream_chat', dailyCallLimit = null, timeoutMs = 45_000, signal = null } = {}) {
        if (!apiKey) throw new Error('DEEPSEEK_API_KEY not configured');
        const prepared = this._prepare({ model, messages, maxTokens, priority, actor, action, dailyCallLimit });
        try {
            const response = await this._fetchAvailable(this.endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                body: JSON.stringify({
                    model: prepared.resolvedModel,
                    messages: prepared.compactedMessages,
                    temperature,
                    max_tokens: maxTokens,
                    stream: true,
                    stream_options: { include_usage: true },
                }),
                signal: combineSignal(signal, timeoutMs),
            });
            if (!response.ok) {
                const message = await response.text().catch(() => '');
                throw new Error(`DeepSeek HTTP ${response.status}: ${message.slice(0, 300)}`);
            }
            let settled = false;
            return {
                response,
                messages: prepared.compactedMessages,
                finalize: ({ usage = {}, outputText = '' } = {}) => {
                    if (settled) return;
                    settled = true;
                    costLedger.commitReservation(prepared.reservation.id, {
                        inputTokens: usage.prompt_tokens || prepared.inputTokens,
                        outputTokens: usage.completion_tokens || estimateTokens(outputText),
                        metadata: { requestModel: model, streamed: true },
                    });
                },
                release: () => {
                    if (settled) return;
                    settled = true;
                    costLedger.releaseReservation(prepared.reservation.id);
                },
            };
        } catch (error) {
            costLedger.releaseReservation(prepared.reservation.id);
            throw error;
        }
    }

    // Fill-in-the-middle completion (code autocomplete). Same budget ledger and
    // compute scheduler as chat, so it's cost-tracked and can't starve SOMA.
    async fim({ apiKey = process.env.DEEPSEEK_API_KEY, model = 'deepseek-flash', prompt = '', suffix = '', maxTokens = 128, temperature = 0, stop = null, priority = 'human', actor = 'Pulse', action = 'inline_completion', dailyCallLimit = null, timeoutMs = 8_000, signal = null } = {}) {
        if (!apiKey) throw new Error('DEEPSEEK_API_KEY not configured');
        const prepared = this._prepare({ model, messages: [{ role: 'user', content: `${prompt}${suffix}` }], maxTokens, priority, actor, action, dailyCallLimit });
        const derived = this.endpoint.replace(/\/v1\/chat\/completions\/?$/, '/beta/completions');
        const endpoint = derived !== this.endpoint ? derived : 'https://api.deepseek.com/beta/completions';
        return computeScheduler.schedule(priority, async () => {
            try {
                const response = await this._fetchAvailable(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                    body: JSON.stringify({
                        model: prepared.resolvedModel, prompt, suffix, max_tokens: maxTokens, temperature,
                        ...(stop ? { stop } : {}),
                    }),
                    signal: combineSignal(signal, timeoutMs),
                });
                if (!response.ok) {
                    const payload = await response.json().catch(() => ({}));
                    throw new Error(payload?.error?.message || `DeepSeek FIM HTTP ${response.status}`);
                }
                const data = await response.json();
                const text = data.choices?.[0]?.text || '';
                const usage = data.usage || {};
                costLedger.commitReservation(prepared.reservation.id, {
                    inputTokens: usage.prompt_tokens || prepared.inputTokens,
                    outputTokens: usage.completion_tokens || estimateTokens(text),
                    metadata: { requestModel: model, fim: true },
                });
                return { text, usage, finishReason: data.choices?.[0]?.finish_reason || null };
            } catch (error) {
                costLedger.releaseReservation(prepared.reservation.id);
                throw error;
            }
        });
    }

    getStatus() {
        const state = this._loadState();
        return {
            endpoint: this.endpoint,
            routingPolicy: INFERENCE_ROUTING_POLICY,
            account: { ...(state.account || { failures: 0, retryAt: 0 }),
                available: state.account?.failures ? false : state.account?.recoveredAt ? true : null,
                retryEligible: Number(state.account?.retryAt || 0) <= this.now()
                    && Number(state.account?.probeUntil || 0) <= this.now() && !this._accountProbeInFlight,
                recovery: 'one_eligible_request_after_cooldown' },
            backgroundCircuitOpen: state.backgroundCircuitUntil > Date.now(),
            backgroundCircuitUntil: state.backgroundCircuitUntil || 0,
            recentBackground: costLedger.getWindowReport(5 * 60_000, 0, 'background'),
            previousBackground: costLedger.getWindowReport(5 * 60_000, 5 * 60_000, 'background'),
            incidents: (state.incidents || []).slice(-10).reverse(),
        };
    }
}

export const deepSeekGateway = new DeepSeekGateway();
export default deepSeekGateway;
