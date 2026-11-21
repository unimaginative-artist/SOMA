import { createHash } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest('hex');

export function assessShadowResume({ plan, receipt, sourceText, suiteFingerprint }) {
    const deny = reason => ({ eligible: false, reason });
    if (!plan?.id || receipt?.planId !== plan.id || receipt?.state !== 'shadow_validated') return deny('shadow_identity_mismatch');
    if (plan.outcome?.state !== 'execution_failed') return deny('original_attempt_not_failed');
    if (receipt.published !== false || receipt.tradingStateChanged !== false) return deny('shadow_boundary_not_intact');
    if (receipt.comparison?.sourceChangedInOwner !== false
        || JSON.stringify(receipt.testFiles) !== JSON.stringify(plan.testFiles)) return deny('shadow_scope_changed');
    if (!receipt.validation?.passed || receipt.validation?.mode !== 'container'
        || receipt.validation?.networkIsolated !== true || receipt.comparison?.candidatePassed !== true
        || receipt.comparison?.baselinePassed !== false) return deny('isolated_improvement_not_proven');
    if (receipt.source !== plan.file || receipt.sourceHash !== plan.sourceHash
        || sha256(sourceText) !== plan.sourceHash) return deny('source_hash_changed');
    if (!suiteFingerprint || receipt.suiteFingerprint !== suiteFingerprint
        || plan.suiteFingerprint !== suiteFingerprint) return deny('evaluator_fingerprint_changed');
    const files = plan.validatedPatch?.files;
    if (!Array.isArray(files) || files.length !== 1 || files[0].path !== plan.file
        || files[0].mode !== 'surgical' || files[0].edits?.length !== 1) return deny('validated_patch_scope_invalid');
    const { old, new: replacement } = files[0].edits[0];
    if (typeof old !== 'string' || !old || typeof replacement !== 'string' || !replacement
        || sourceText.indexOf(old) !== sourceText.lastIndexOf(old)) return deny('replacement_span_ambiguous');
    if (sha256(sourceText.replace(old, replacement)) !== receipt.candidateHash) return deny('candidate_hash_mismatch');
    return { eligible: true, reason: null, sourceHash: plan.sourceHash,
        candidateHash: receipt.candidateHash, suiteFingerprint, receiptId: receipt.receiptId };
}
