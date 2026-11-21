import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { repairPath } from './SelfRepairCandidate.js';
import { normalizeCapabilityContract } from './SelfModificationCapabilityContract.js';
import { MaxAgentBridge, selectBoundedRepairBridge, refreshClusterWorkerIfNeeded } from './MaxAgentBridge.js';

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

export class SelfRepairCoordinator {
    constructor({ system, root = process.cwd() }) {
        this.system = system;
        this.root = root;
        this.file = path.join(root, 'data/self-modification/max-repairs.json');
        this.jobs = [];
        this.busy = false;
    }

    async initialize() {
        try { this.jobs = JSON.parse(await fs.readFile(this.file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        this.timer = setInterval(() => this.tick().catch(error => { this.lastError = error.message; }), 15000);
        this.timer.unref?.();
        return this;
    }

    async queue(goal, autopsy) {
        const original = goal.metadata?.recoveryOfGoalId
            ? this.system.goalPlanner?.goals?.get(goal.metadata.recoveryOfGoalId) : goal;
        if (!original) return { success: false, error: 'Recovery source goal is unavailable; original scope cannot be verified' };
        const existing = this.jobs.find(job => job.sourceGoalId === original.id);
        if (existing) {
            const isStaleBlock = existing.status === 'blocked' && (/fetch failed|timeout|aborted|undefined/i.test(existing.error || '') || Date.now() - (existing.createdAt || 0) > 600_000);
            if (!isStaleBlock) {
                return { success: Boolean(existing.maxGoalId) && existing.status !== 'blocked', maxGoalId: existing.maxGoalId, repair: existing, error: existing.error || null };
            }
            existing.status = 'submitting';
            existing.submissionAttempts = 0;
            existing.pollFailures = 0;
            existing.error = null;
            if (existing.maxGoalId) {
                existing.previousMaxGoalIds ||= [];
                existing.previousMaxGoalIds.push(existing.maxGoalId);
            }
            existing.maxGoalId = null;
            existing.bridgeUrl = null;
            await this.persist();
            const result = await this.submit(existing);
            return { success: true, maxGoalId: result.id, repair: { status: existing.status, files: existing.files.map(f => f.path) } };
        }
        const planId = original.metadata?.researchPlanId;
        let pinnedPlan = null;
        if (planId) {
            try { pinnedPlan = await this.system.selfEvolutionResearch.validatePlan(planId); }
            catch (error) { return { success: false, error: `Hash-pinned research plan unavailable: ${error.message}` }; }
        }
        const context = [original.title, original.description, JSON.stringify(autopsy?.record || {}), JSON.stringify(original.metadata?.lastVerification || {})].join('\n');
        const mentioned = [...context.matchAll(/(?:core|arbiters|server|scripts)\/[a-zA-Z0-9_./-]+\.(?:mjs|cjs|js|ts)\b/g)].map(match => match[0]);
        const files = [];
        for (const file of pinnedPlan ? [pinnedPlan.file] : [...new Set(mentioned)].slice(0, 12)) {
            try {
                const relative = repairPath(this.root, file);
                files.push({ path: relative, sourceHash: digest(await fs.readFile(path.join(this.root, relative))) });
            } catch { /* Ignore nonexistent/protected paths from conversation. */ }
            if (files.length === 4) break;
        }
        if (!files.length) return { success: false, error: 'No eligible source inside the original repair scope' };
        if (pinnedPlan && (files.length !== 1 || files[0].path !== pinnedPlan.file || files[0].sourceHash !== pinnedPlan.sourceHash)) {
            return { success: false, error: 'Research repair no longer matches its hash-pinned source' };
        }
        const capabilityContract = normalizeCapabilityContract(original.metadata?.capabilityContract || {
            testFiles: ['tests/goal-executor-watchdog.test.mjs', 'tests/goal-verification-contract.test.cjs'], risk: 'medium',
        });
        if (pinnedPlan) capabilityContract.testFiles = [...new Set(pinnedPlan.testFiles || [])];
        if (!capabilityContract.testFiles.length) return { success: false, error: 'Repair needs an executable verification contract' };
        let bridge;
        try { bridge = await selectBoundedRepairBridge(this.system.maxBridge || this.system.maxAgentBridge); }
        catch (error) { return { success: false, error: error.message }; }
        const job = { sourceGoalId: original.id, asiCycleId: original.metadata?.asiCycleId || null,
            requestId: `soma-bounded-repair:${original.id}`, files, capabilityContract, status: 'submitting', createdAt: Date.now(),
            title: `Propose verified repair for SOMA: ${String(original.title).slice(0, 120)}`, description: context.slice(0, 16000),
            bridgeUrl: bridge.maxUrl || bridge._activeUrl || null };
        this.jobs.push(job); await this.persist();
        const result = await this.submit(job, bridge);
        return { success: true, maxGoalId: result.id, repair: { status: job.status, files: files.map(file => file.path) } };
    }

    async bridgeForJob(job) {
        const base = this.system.maxBridge || this.system.maxAgentBridge;
        if (job.bridgeUrl) {
            const pinned = new MaxAgentBridge({ maxUrl: job.bridgeUrl, fallbackUrl: job.bridgeUrl,
                maxPath: base?.maxPath, apiKey: base?.apiKey, logger: base?.logger, ledgerPath: base?.ledgerPath });
            await selectBoundedRepairBridge(pinned);
            return pinned;
        }
        // Legacy jobs have no endpoint receipt. Poll their original bridge;
        // capability selection applies before any new submission.
        if (job.maxGoalId) return base;
        const selected = await selectBoundedRepairBridge(base);
        job.bridgeUrl = selected.maxUrl || selected._activeUrl || null;
        return selected;
    }

    async submit(job, selectedBridge = null) {
        job.submissionAttempts = (job.submissionAttempts || 0) + 1;
        await this.persist();
        const bridge = selectedBridge || await this.bridgeForJob(job);
        const configuredRoute = process.env.SOMA_RESEARCH_PROPOSAL_ROUTE;
        if (configuredRoute === 'cluster') await refreshClusterWorkerIfNeeded(bridge, 'cluster');
        const result = await bridge.injectGoal(job.title, {
            description: job.description, priority: .95, requestId: job.requestId, readOnly: true,
            repairContract: {
                schemaVersion: 1,
                workspace: this.root,
                sourceGoalId: job.sourceGoalId,
                files: job.files,
                ...(configuredRoute === 'cluster' ? { proposalRoute: 'cluster' } : {}),
            },
        });
        job.maxGoalId = result.id; job.status = 'queued'; await this.persist();
        return result;
    }

    async tick() {
        if (this.busy || this.system.selfRepairDeployment?.pendingShutdown || this.system.agenticExecutor?._currentGoalId) return;
        const bridge = this.system.maxBridge || this.system.maxAgentBridge;
        if (!bridge) return;
        this.busy = true;
        try {
            for (const job of this.jobs.filter(job => job.status === 'submitting')) {
                try {
                    if (job.submissionAttempts >= 3) { job.status = 'blocked'; job.error = 'MAX submission budget exhausted'; await this.persist(); }
                    else await this.submit(job);
                } catch (error) { job.error = error.message; await this.persist(); }
            }
            for (const job of this.jobs.filter(job => ['queued', 'reviewing', 'waiting_retry', 'correcting'].includes(job.status))) {
                try {
                if (job.status === 'waiting_retry' && Number(job.nextRetryAt || 0) > Date.now()) continue;
                // Reconcile the exact durable promotion after a restart or lost reply.
                const promotion = this.system.selfModificationGovernance.records.find(record => record.goalId === job.sourceGoalId &&
                    (record.id === job.promotionId || (job.status === 'reviewing' && Date.parse(record.promotedAt) >= job.createdAt)));
                if (promotion) { job.status = 'promoted'; await this.persist(); continue; }
                const repairBridge = await this.bridgeForJob(job);
                const result = await repairBridge.getGoal(job.maxGoalId);
                if (['failed', 'cancelled'].includes(result?.status)) { job.status = 'blocked'; job.error = result.outcome?.lastError || 'MAX repair failed'; await this.persist(); continue; }
                if (result?.status !== 'done') continue;
                if (result.outcome?.state !== 'proposal_only' || result.outcome?.sourceGoalId !== job.sourceGoalId) throw new Error('MAX repair receipt identity/state mismatch');
                for (const file of job.files) {
                    if (digest(await fs.readFile(path.join(this.root, file.path))) !== file.sourceHash) throw new Error('MAX repair proposal became stale; owner source preserved');
                }
                job.status = 'reviewing'; await this.persist();
                const patch = result.outcome.patch;
                const allowed = new Set(job.files.map(file => file.path));
                if (!patch?.files?.length || patch.files.some(file => !allowed.has(file.path))) throw new Error('MAX patch exceeded its repair scope');
                const proposal = await this.system.selfModPipeline.propose(patch.files[0].path, result.outcome.summary,
                    'max_repair', { patch, sourceHashes: Object.fromEntries(job.files.map(file => [file.path, file.sourceHash])),
                        goalId: job.sourceGoalId, asiCycleId: job.asiCycleId, capabilityContract: job.capabilityContract });
                job.reviewAttempts = Number(job.reviewAttempts || 0) + 1;
                job.reviewHistory ||= [];
                job.reviewHistory.push({ at: new Date().toISOString(), state: proposal.state || null,
                    implemented: proposal.implemented === true, reason: proposal.reason || null,
                    failureStage: proposal.entry?.failureStage || null });
                job.promotionId = proposal.entry?.promotion?.id || null;
                job.error = proposal.reason || null;
                if (proposal.implemented) {
                    job.status = 'promoted';
                } else if (/fetch failed|timeout|timed out|aborted|ECONNREFUSED|ENOTFOUND/i.test(String(proposal.reason || ''))
                    && job.reviewAttempts < 3) {
                    job.status = 'waiting_retry';
                    job.nextRetryAt = Date.now() + Math.min(120_000, 15_000 * job.reviewAttempts);
                } else if (job.correctionAttempts !== 1 && proposal.entry?.failureStage === 'isolated_validation'
                    && typeof repairBridge.injectGoal === 'function') {
                    const feedback = String(proposal.entry?.validationFailure?.output || proposal.reason || 'Candidate failed isolated validation').slice(0, 6000);
                    const correction = await repairBridge.injectGoal(job.title || `Correct SOMA repair ${job.sourceGoalId}`, {
                        description: `${job.description || ''}\n\nCORRECT THE FAILED CANDIDATE WITHIN THE ORIGINAL HASH-PINNED SCOPE.\nFailure: ${feedback}`.slice(0, 16000),
                        priority: .95, requestId: `${job.requestId || `soma-bounded-repair:${job.sourceGoalId}`}:correction:1`, readOnly: true,
                        repairContract: { schemaVersion: 1, workspace: this.root, sourceGoalId: job.sourceGoalId,
                            files: job.files, testFiles: job.capabilityContract?.testFiles || [] },
                    });
                    job.correctionAttempts = 1;
                    job.maxGoalId = correction.id;
                    job.status = 'correcting';
                } else {
                    job.status = 'blocked';
                }
                await this.persist();
                break;
                } catch (error) {
                    const isTransient = /fetch failed|timeout|aborted|ECONNREFUSED|ENOTFOUND/i.test(error.message);
                    job.pollFailures = (job.pollFailures || 0) + 1;
                    if (!isTransient || job.pollFailures >= 5) {
                        job.status = 'blocked';
                        job.error = error.message;
                    } else {
                        job.error = `Transient: ${error.message} (attempt ${job.pollFailures}/5)`;
                    }
                    await this.persist();
                }
            }
        } finally { this.busy = false; }
    }

    async persist() {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const snapshot = JSON.stringify(this.jobs, null, 2);
        const write = async () => {
            const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
            await fs.writeFile(temp, snapshot);
            await fs.rename(temp, this.file);
        };
        this.writeQueue = (this.writeQueue || Promise.resolve()).then(write, write);
        return this.writeQueue;
    }
}
