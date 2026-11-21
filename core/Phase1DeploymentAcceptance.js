import { createHash } from 'node:crypto';
import resultGuard from './ModelResultGuard.cjs';
import provingGroundContract from './ProvingGroundContract.cjs';

export const PHASE1_VERSION = 'phase1-ownership-resources-20261020-v1';
export const MEMORY_STARTUP_VERSION = 'mnemonic-lightweight-startup-20261021-v1';
export const contentHash = content => createHash('sha256').update(content).digest('hex');

export function phase1ReadinessFailures(payload, { taskBoundaries = false, memoryStartup = false } = {}) {
    const state = payload?.training;
    const failures = [];
    if (payload?.success !== true || state?.version !== PHASE1_VERSION) failures.push('loaded_phase1_version_missing');
    if (state?.trainer?.constructed !== true || state.trainer.aliasConsistent !== true) failures.push('trainer_ownership_unconfirmed');
    if (state?.identitiesDistinct !== true) failures.push('training_component_identities_not_distinct');
    if (state?.distillation?.constructed !== true || state?.modelManager?.constructed !== true) failures.push('training_roles_not_loaded');
    if (state?.trainer?.reviewerReady !== true || state?.trainer?.promotionReady !== true) failures.push('required_reviewer_binding_unconfirmed');
    if (taskBoundaries && payload?.execution?.taskBoundaryVersion !== provingGroundContract.TASK_BOUNDARY_VERSION) failures.push('loaded_task_boundary_version_missing');
    if (memoryStartup) {
        const memory = payload?.memory;
        if (memory?.version !== MEMORY_STARTUP_VERSION) failures.push('loaded_memory_startup_version_missing');
        if (memory?.lightweightRequested !== true || memory?.embedderLoaded !== false || memory?.rerankerLoaded !== false) {
            failures.push('lightweight_memory_startup_unconfirmed');
        }
        if (memory?.coldStorageOnline !== true) failures.push('persistent_memory_storage_unconfirmed');
    }
    return failures;
}

export function assertPhase1Verification(receipt, hashes, testFiles) {
    if (receipt?.kind !== 'phase1_ownership_resources_verification' || receipt.version !== PHASE1_VERSION ||
        receipt.truth !== 'TRUE' || receipt.failed !== 0 || receipt.exitCode !== 0 || receipt.sourceUnchanged !== true ||
        !(receipt.passed > 0) || receipt.passed + receipt.skipped !== receipt.tests ||
        !Array.isArray(receipt.testFiles) || testFiles.some(file => !receipt.testFiles.includes(file)) ||
        JSON.stringify(receipt.sourceHashes) !== JSON.stringify(hashes)) {
        throw new Error('Full passing verification for the unchanged Phase 1 source is required');
    }
}

export function assertLocalConversation(response, transaction) {
    if (response?.success !== true || typeof response.message !== 'string' || !response.message.trim() ||
        resultGuard.isRuntimeFailureText(response.message) || response.metadata?.degraded === true ||
        response.metadata?.provider !== 'local' || transaction?.classification?.lane !== 'inference' ||
        transaction?.decision?.result?.provider !== 'local' ||
        transaction?.decision?.result?.endpoint !== 'http://127.0.0.1:11435' ||
        (transaction?.observed?.toolsUsed || []).length !== 0) {
        throw new Error('Local conversational inference lacks usable reply or durable endpoint/no-tool evidence');
    }
}
