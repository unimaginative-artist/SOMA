import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ExecutionJobStore } from './ExecutionJobStore.js';
import { CAPABILITY_TRIALS } from './CapabilityTrialRegistry.js';

export const ARCHIVED_RESEARCH_COMPARISON = 'deepseek-comparison-93275446-2de6-411a-840f-7a26ff19042d';
const inFlight = new WeakMap();

export function startArchivedResearchAdoption(options = {}) {
    const system = options.system;
    if (!system || typeof system !== 'object') return Promise.reject(new Error('Runtime system is required'));
    if (inFlight.has(system)) return inFlight.get(system);
    const run = startAdoption(options).finally(() => inFlight.delete(system));
    inFlight.set(system, run);
    return run;
}

async function startAdoption({ system, root = process.cwd(), defer = setImmediate } = {}) {
    if (!system?.selfModPipeline?.propose || !system.selfModificationGovernance?.ready) {
        throw new Error('Initialized self-modification pipeline and governance are required');
    }
    const store = system.executionJobStore || (system.executionJobStore = new ExecutionJobStore());
    const jobId = 'operator-adopt-' + ARCHIVED_RESEARCH_COMPARISON;
    const existing = store.getJob(jobId);
    if (existing) return { jobId, status: existing.status, duplicate: true };
    const receipt = JSON.parse(await fs.readFile(path.join(root, 'data/self-evolution/provider-comparisons',
        ARCHIVED_RESEARCH_COMPARISON, 'receipt.json'), 'utf8'));
    const testFiles = [...CAPABILITY_TRIALS.research.tests, ...CAPABILITY_TRIALS.research.holdoutTests];
    const fixedFingerprint = createHash('sha256').update(JSON.stringify(await Promise.all(testFiles.map(async file =>
        [file, createHash('sha256').update(await fs.readFile(path.join(root, file))).digest('hex')])))).digest('hex');
    if (receipt.state !== 'comparison_passed' || receipt.source !== 'core/ResearchSourcePolicy.js' ||
        receipt.suiteFingerprint !== fixedFingerprint || receipt.patch?.files?.length !== 1 ||
        receipt.patch.files[0].path !== receipt.source) throw new Error('Archived repair scope or immutable evaluator does not match');
    const sourceHash = createHash('sha256').update(await fs.readFile(path.join(root, receipt.source))).digest('hex');
    if (sourceHash !== receipt.sourceHash) throw new Error('Archived repair source changed; no publication permitted');
    // No model can supply a new patch, tests, budget, or approval through this path.
    store.createJob({ jobId, task: 'Review and conditionally deploy the archived ResearchSourcePolicy candidate',
        mode: 'modify', source: 'operator_archived_research_adoption',
        metadata: { comparisonId: ARCHIVED_RESEARCH_COMPARISON, origin: 'operator_assisted',
            sourceHash, source: receipt.source, productionAttemptsReset: false } });
    defer(async () => {
        store.updateJob(jobId, { status: 'running' });
        try {
            const proposal = await system.selfModPipeline.propose(receipt.source,
                'Apply the archived, measured correction for source identity collisions; keep the public evaluator and compatibility checks unchanged.',
                'Explicit operator-requested adoption of an archived candidate; not autonomous RSI', {
                    patch: receipt.patch, sourceHashes: { [receipt.source]: sourceHash },
                    goalId: jobId, origin: 'operator_assisted',
                    externalEvidence: { comparisonId: ARCHIVED_RESEARCH_COMPARISON, sourceHash, origin: 'operator_assisted' },
                    capabilityContract: { objective: 'Research source identity correctness with independent review and runtime non-regression',
                        testFiles: [...testFiles, 'tests/rsi-research-compatibility.test.mjs'],
                        requiresContainer: true, risk: 'medium', minimumObservations: 2,
                        maximumCompositeRegression: 0.01, maximumRegressedDimensions: 0 }
                });
            const promotion = proposal.entry?.promotion;
            store.updateJob(jobId, { status: proposal.implemented ? 'incomplete' : 'blocked',
                stopReason: proposal.implemented ? 'governed_promotion_pending' : proposal.entry?.failureStage || proposal.state || 'review_rejected',
                summary: proposal.reason || (proposal.implemented ? 'Reviewed candidate promoted; deployment and probation are not yet complete.' : 'Candidate was not approved for publication.'),
                result: { state: proposal.state, promotionId: promotion?.id || null,
                    failureStage: proposal.entry?.failureStage || null, reason: proposal.reason || null,
                    reviewers: proposal.entry?.reviewerIndependence || null, origin: 'operator_assisted' },
                verification: { passed: false, pendingDeployment: proposal.implemented === true } });
        } catch (error) {
            store.updateJob(jobId, { status: 'failed', stopReason: 'adoption_error', summary: error.message, errors: [error.message] });
        }
    });
    return { jobId, status: 'queued', operatorAssisted: true, productionAttemptsReset: false };
}
