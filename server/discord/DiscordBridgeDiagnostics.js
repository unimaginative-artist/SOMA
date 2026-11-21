import { createHash } from 'node:crypto';
import { redactText } from '../../core/RedactionUtils.js';

const bridgeTopic = /\b(?:bridge|cluster|MAX)\b/i;
const inspection = /\b(?:check|recheck|inspect|verify|test|look at|see)\b/i;
const fresh = (message, now) => Number.isFinite(message.createdAt)
    && message.createdAt <= now && now - message.createdAt <= 15 * 60_000;

export function isDiscordBridgeDiagnostic(input, { runningHistory = [], userId, selfUserId, now = Date.now() } = {}) {
    const text = String(input || '').trim();
    if (!text || /\b(?:don['’]?t|do not|never|not now|stop|cancel|restart|deploy|patch|edit|delete|repair|fix)\b/i.test(text)
        || /^(?:how|why|what if|explain|describe)\b/i.test(text)) return false;
    const directed = /^(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+)?(?:check|recheck|inspect|verify|test|look at|see|show)\b/i.test(text);
    if (directed && bridgeTopic.test(text) && inspection.test(text)) return true;
    const followup = /\b(?:recheck|check again)\b/i.test(text)
        || /^(?:(?:can|could|would|will) you\s+|please\s+)?(?:run|tun|execute|perform)\s+(?:the|that)\s+(?:test|check|diagnostic)\b/i.test(text)
        || /^(?:you do and you should|yes[, ]+(?:check|test) it|check it now)[!? .]*$/i.test(text);
    if (!followup) return false;
    for (const message of runningHistory.slice(-12).reverse()) {
        if (!fresh(message, now)) continue;
        const ownHuman = !message.bot && userId && message.authorId === userId;
        const ownAssistant = message.bot && selfUserId && message.authorId === selfUserId;
        if (!ownHuman && !ownAssistant) continue;
        if (bridgeTopic.test(message.content || '')) return true;
        if (ownHuman && /\b(?:different topic|instead|forget that|backtest|trading|image|cache)\b/i.test(message.content || '')) return false;
    }
    return false;
}

export async function runDiscordBridgeDiagnostic({ system, request, channelId, messageId, userId, now = Date.now() }) {
    const store = system?.executionJobStore;
    const bridge = system?.maxBridge || system?.maxAgentBridge;
    if (!store?.createJob || !store?.getJob || !store?.updateJob || !bridge?._fetchDirect) {
        return { success: false, summary: 'The bridge diagnostic or receipt store is unavailable. No check was run.' };
    }
    const identity = `${channelId}:${userId}:${messageId}`;
    const jobId = `discord-bridge-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
    const existing = store.getJob(jobId);
    if (existing) return { success: existing.status === 'completed', jobId,
        summary: existing.summary || `Bridge check ${jobId} is ${existing.status}; no duplicate check was started.` };
    store.createJob({ jobId, task: request, mode: 'inspect', source: 'discord_bridge_diagnostic',
        metadata: { sourceChannelId: channelId, sourceMessageId: messageId, authorId: userId, readOnly: true } });
    store.updateJob(jobId, { status: 'executing' });
    try {
        const urls = [...new Set([bridge.maxUrl, bridge.fallbackUrl].filter(Boolean))];
        if (!urls.length || urls.length > 2) throw new Error('No bounded configured MAX endpoints');
        const targets = urls.map(value => {
            const url = new URL(value);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid configured MAX endpoint');
            return url.origin;
        });
        const observations = [];
        for (const target of [...new Set(targets)]) {
            for (const endpoint of ['/health', '/api/swarm/status']) {
                try {
                    const { response, payload } = await bridge._fetchDirect(target, 'GET', endpoint, null, 5000);
                    const healthy = endpoint === '/health'
                        ? payload?.status === 'healthy' && payload?.ready !== false
                        : payload?.ready === true && Boolean(payload?.nodeId) && ['worker', 'coordinator', 'standalone'].includes(payload?.role);
                    observations.push({ target, endpoint, httpStatus: response.status, passed: response.ok && healthy,
                        state: endpoint === '/health' ? payload?.status || 'unknown' : payload?.ready === true ? 'ready' : 'not_ready',
                        nodeId: endpoint === '/api/swarm/status' ? payload?.nodeId || null : null,
                        role: endpoint === '/api/swarm/status' ? payload?.role || null : null,
                        running: endpoint === '/api/swarm/status' ? payload?.running ?? null : null,
                        onlineWorkers: endpoint === '/api/swarm/status' ? (payload?.coordinator?.workers || [])
                            .filter(worker => worker.status === 'online').map(worker => String(worker.id).slice(0, 100)) : [] });
                } catch (error) {
                    observations.push({ target, endpoint, passed: false, error: redactText(error.message).slice(0, 200) });
                }
            }
        }
        const passed = observations.every(item => item.passed);
        const summary = redactText([
            `I checked the configured MAX bridge now (${new Date(now).toISOString()}). Receipt: ${jobId}.`,
            ...observations.map(item => `${item.target}${item.endpoint}: ${item.httpStatus ? `HTTP ${item.httpStatus}, ${item.state}` : item.error}.` +
                (item.nodeId ? ` Node ${item.nodeId}, role ${item.role}, running cluster tasks: ${item.running ?? 'unknown'}.` : '') +
                (item.onlineWorkers?.length ? ` Coordinator reports online workers: ${item.onlineWorkers.join(', ')}.` : '')),
            passed ? 'The configured bridge health and registration endpoints passed this check.' : 'The bridge check is incomplete or failed; the failed observations above are not a passing result.',
            'This was a read-only health/registration check, not a model-task test. No source, settings or trades were changed.'
        ].join('\n')).slice(0, 1850);
        store.updateJob(jobId, { status: passed ? 'completed' : 'incomplete', summary, result: summary,
            toolsUsed: ['max_bridge_http_read'], toolResults: observations,
            verification: { passed, checks: observations }, evidence: observations.map(item => `${item.target}${item.endpoint}`) });
        return { success: passed, jobId, summary, observations };
    } catch (error) {
        const summary = `Bridge diagnostic ${jobId} failed: ${redactText(error.message).slice(0, 250)}. No changes were made.`;
        store.updateJob(jobId, { status: 'failed', summary, errors: [redactText(error.message)] });
        return { success: false, jobId, summary };
    }
}
