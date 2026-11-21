export const INFERENCE_ROUTING_POLICY = Object.freeze({
    version: 'foreground-intensive-local-background-v1',
    background: 'local_only',
    heartbeat: 'local_only',
    casual: 'local_only',
    intensive: 'deepseek_then_local',
});

const interactiveSources = new Set(['chat', 'ct_terminal', 'discord', 'voice_chat', 'user']);

export function inferenceRoute(context = {}, query = '') {
    const source = String(context.source || '').toLowerCase();
    const background = context.origin === 'background' || context.background === true
        || ['background', 'goal', 'idle', 'heartbeat'].includes(context.priority);
    const interactive = !background && interactiveSources.has(source);
    const intensive = context.workload === 'intensive' || context.deepThinking === true
        || context.heavyReasoning === true || context.difficult === true
        || ['high', 'complex'].includes(String(context.complexity || '').toLowerCase())
        || context.forceProvider === 'deepseek'
        || /\b(?:code|coding|debug|refactor|architect(?:ure|ural)?|algorithm|implement|research|analy[sz]e|optimi[sz]e|prove|proof|design|build|investigate|diagnose|deep reasoning|think deeply)\b/i.test(context.rawMessage || query);
    return { interactive, intensive, cloudAllowed: interactive && intensive && context.forceLocal !== true };
}
