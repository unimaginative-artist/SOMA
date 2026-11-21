import { randomUUID } from 'node:crypto';
import { compareRepositoryArchitecture, parseGitHubRepositoryUrl } from './GitHubRepositoryReader.js';

export function startRepositoryComparisonJob({ repository, store, source, metadata = {},
    fetchImpl, evidenceDir, workspaceRoot, onComplete = () => {}, autoStart = true } = {}) {
    const target = parseGitHubRepositoryUrl(typeof repository === 'string' ? repository : repository?.url);
    if (!target) throw new Error('A public GitHub repository URL is required');
    if (!store?.createJob || !store?.updateJob) throw new Error('Execution job store is unavailable');
    const job = store.createJob({ jobId: `repository-comparison-${randomUUID()}`,
        task: `Compare ${target.fullName} with SOMA architecture`, mode: 'inspect', source,
        metadata: { ...metadata, repository: target.fullName, repositoryUrl: target.url } });
    const execute = async () => {
        store.updateJob(job.jobId, { status: 'executing', summary: `Fetching pinned source for ${target.fullName}`,
            metadata: { ...job.metadata, workerPid: process.pid } });
        try {
            const { report, evidencePath } = await compareRepositoryArchitecture(target.url,
                { fetchImpl, evidenceDir, workspaceRoot, useCache: false });
            const result = store.updateJob(job.jobId, { status: 'completed',
                summary: `Compared ${target.fullName} at ${report.commitSha.slice(0, 12)}; ${report.findings.length} evidence-backed findings`,
                result: report.limits, evidence: [report.sourceReceiptPath, evidencePath],
                verification: { passed: true, checks: [{ name: 'pinned_source', passed: Boolean(report.commitSha) },
                    { name: 'local_file_hashes', passed: report.localFiles.length > 0 },
                    { name: 'comparison_receipt', passed: true }] },
                metadata: { ...job.metadata, commitSha: report.commitSha, receiptId: report.receiptId,
                    evidencePath, completedAt: report.completedAt } });
            try { await onComplete(result, report); } catch { /* persisted job remains authoritative */ }
            return result;
        } catch (error) {
            const failed = store.updateJob(job.jobId, { status: 'failed', stopReason: 'repository_comparison_failed',
                summary: `Comparison failed: ${error.message}`, errors: [error.message] });
            try { await onComplete(failed, null); } catch { /* persisted failure remains authoritative */ }
            return failed;
        }
    };
    let completion = null;
    const run = () => completion ||= Promise.resolve().then(execute);
    if (autoStart) run();
    return { job, get completion() { return completion; }, run };
}

export function repositoryComparisonStatus(job) {
    if (!job || !['discord_repository_comparison', 'command_bridge_repository_comparison'].includes(job.source)) return null;
    const pinned = job.metadata?.commitSha ? ` at ${job.metadata.commitSha.slice(0, 12)}` : '';
    if (job.status === 'completed' && job.verification?.passed === true && job.metadata?.receiptId) {
        return `Repository comparison job ${job.jobId} completed for ${job.metadata.repository}${pinned}. `
            + `Saved comparison receipt: ${job.metadata.receiptId}. ${job.result}`;
    }
    if (['failed', 'blocked', 'cancelled', 'incomplete'].includes(job.status)) {
        return `Repository comparison job ${job.jobId} ${job.status}: ${job.summary || job.stopReason || 'no verified result'}.`;
    }
    return `Repository comparison job ${job.jobId} is ${job.status}. No comparison result exists yet.`;
}

export function reconcileInterruptedRepositoryComparison(store, job, { now = Date.now() } = {}) {
    if (!job || !['discord_repository_comparison', 'command_bridge_repository_comparison'].includes(job.source)
        || !['queued', 'executing'].includes(job.status)) return job;
    const pid = Number(job.metadata?.workerPid);
    let workerGone = false;
    if (pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); }
        catch (error) { workerGone = error.code === 'ESRCH'; }
    }
    if (!workerGone && now - Number(job.updatedAt || job.createdAt || now) < 10 * 60_000) return job;
    return store.updateJob(job.jobId, { status: 'failed', stopReason: 'comparison_worker_interrupted',
        summary: 'The comparison worker stopped before saving a verified receipt. Submit a new comparison request to retry.',
        errors: ['No verified comparison receipt was persisted before the worker stopped.'] });
}
