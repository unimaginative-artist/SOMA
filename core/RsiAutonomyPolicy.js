import { processIsolationAllowed } from './IsolatedCandidateRunner.js';

export function rsiAutoPromotionEnabled(env = process.env) {
    return !['false', '0', 'off'].includes(String(env.SOMA_RSI_AUTOPROMOTE_ENABLED || '').trim().toLowerCase());
}

export function rsiPromotionEvidenceReady(entry, validation) {
    if (!entry?.asiCycleId) return true;
    if (!rsiAutoPromotionEnabled() || entry.capabilityContract?.requiresContainer !== true || validation?.passed !== true) {
        return false;
    }
    const containerReady = validation?.mode === 'container'
        && validation?.networkIsolated === true
        && validation?.checks?.some(check => check.check === 'integration_tests'
            && check.isolation === 'container' && check.passed === true);
    if (containerReady) return true;
    if (processIsolationAllowed()) {
        return ['process_worktree', 'process'].includes(validation?.mode)
            && validation?.resourceLimited === true
            && validation?.checks?.some(check => check.check === 'integration_tests'
                && ['process_worktree', 'process'].includes(check.isolation) && check.passed === true);
    }
    return false;
}
