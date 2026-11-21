import fs from 'node:fs';
import path from 'node:path';
import { DOMAINS, OPERATIONS } from './IntentSchema.js';
const freeze = value => {if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};

export function loadAuroraRegistry(file = path.resolve('config/aurora-specialists.json')) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.schemaVersion !== 1 || !Array.isArray(data.specialists)) throw new Error('Invalid Aurora registry');
    const map = new Map();
    for (const entry of [...data.specialists].sort((a,b) => a.id.localeCompare(b.id))) {
        if (!/^[a-z0-9][a-z0-9-]{1,79}$/.test(entry.id || '') || map.has(entry.id)) throw new Error('Duplicate or invalid specialist ID');
        if (!['active','experimental','duplicate','obsolete'].includes(entry.status) || !['fast','standard','deep'].includes(entry.latencyClass)
            || !['ollama','adapter','service'].includes(entry.transport) || !entry.displayName || !entry.currentRole
            || !entry.roleEvidence?.length || !entry.evaluationStatus || !entry.fallback
            || !Array.isArray(entry.supportedIntents) || entry.supportedIntents.some(i => !DOMAINS.includes(i.domain) || !OPERATIONS.includes(i.operation))
            || !Array.isArray(entry.allowedTools) || !Array.isArray(entry.requiredContext) || !Array.isArray(entry.requiredTools)
            || !Number.isSafeInteger(entry.maxContextTokens) || entry.maxContextTokens < 512
            || !Number.isSafeInteger(entry.timeoutMs) || entry.timeoutMs < 10 || entry.timeoutMs > 480000
            || ['mayModifyFiles','mayAccessMemory','mayAccessTenantData','mayAccessCustomerData'].some(k => typeof entry[k] !== 'boolean')) throw new Error(`Invalid specialist contract: ${entry.id}`);
        map.set(entry.id, freeze(JSON.parse(JSON.stringify(entry))));
    }
    if (!map.has('max-coder-general')) throw new Error('Restricted general fallback required');
    for (const entry of map.values()) if (!map.has(entry.fallback)) throw new Error(`Unknown fallback for ${entry.id}`);
    for (const entry of map.values()) {
        const seen = new Set(); let current = entry;
        while (current.fallback !== current.id) {
            if (seen.has(current.id)) throw new Error('Cyclic specialist fallback');
            seen.add(current.id); current = map.get(current.fallback);
        }
    }
    return map;
}
export function specialistSupports(s, intent) {
    return s.supportedIntents.some(i => i.domain === intent.domain && i.operation === intent.operation);
}
export function selectAuroraSpecialist(registry, intent, { specialistId, allowExperimental = false, unavailable = new Set() } = {}) {
    if (specialistId && !registry.has(specialistId)) throw new Error('Unknown Aurora specialist ID');
    const eligible = s => (s.status === 'active' || allowExperimental && s.status === 'experimental') && !unavailable.has(s.id);
    const candidates = [...registry.values()].filter(s => eligible(s) && specialistSupports(s, intent))
        .map(s => ({ id: s.id, score: s.priority ?? .9 })).sort((a,b) => b.score-a.score || a.id.localeCompare(b.id));
    if (specialistId) {
        const requested = registry.get(specialistId);
        if (!eligible(requested) || !specialistSupports(requested,intent)) throw new Error('Specialist is unavailable, ineligible or inappropriate for this operation');
        candidates.splice(0,candidates.length,{id:specialistId,score:1});
    }
    const top = candidates[0], lead = top ? top.score-(candidates[1]?.score || 0) : 0;
    if (intent.clarification || intent.confidence >= .6 && intent.confidence < .85 && (!top || lead < .15)) return { action:'clarify', candidates,
        question:intent.clarification || 'Should I draft, revise, inspect, or take an authorized action?' };
    if (intent.confidence < .6 || !top) return { action:'route', selected:registry.get('max-coder-general'), candidates, fallbackUsed:true, reason:!top?'no_eligible_specialist':'low_confidence' };
    return { action:'route', selected:registry.get(top.id), candidates, fallbackUsed:top.id==='max-coder-general'&&intent.domain!=='general_conversation',
        ...(top.id==='max-coder-general'&&intent.domain!=='general_conversation'?{reason:'no_eligible_domain_specialist'}:{}) };
}
