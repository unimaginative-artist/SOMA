import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { MaxAgentBridge } from '../core/MaxAgentBridge.js';
import { SelfRepairCandidate } from '../core/SelfRepairCandidate.js';
import { SelfModificationGovernance } from '../core/SelfModificationGovernance.js';
import { IsolatedCandidateRunner } from '../core/IsolatedCandidateRunner.js';
import { summarizeTestFailure } from '../core/TestFailureSummary.js';
import { parseRepairProposal } from '../../MAX/core/SomaRepairJob.js';

// Compare the cluster advisory path with an archived local replay. Neither path
// publishes a repair. The worker receives snapshots, never local filesystem paths.
const root = process.cwd();
const priorId = process.argv[2];
if (!/^feedback-replay-[a-f0-9-]+$/.test(priorId || '')) throw new Error('Pass an archived local feedback replay ID');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const priorDirectory = path.join(root, 'data/self-evolution/feedback-replays', priorId);
const priorReceipt = JSON.parse(await fs.readFile(path.join(priorDirectory, 'receipt.json'), 'utf8'));
const priorLedger = JSON.parse(await fs.readFile(path.join(priorDirectory, 'research/ledger.json'), 'utf8'));
const plan = priorLedger.plans.find(item => item.id === priorId);
const localJobId = plan?.draftAttempts?.at(-1)?.jobId;
if (!plan || !localJobId || priorReceipt.sourceHash !== plan.sourceHash
    || priorReceipt.suiteFingerprint !== plan.suiteFingerprint || priorReceipt.state !== 'feedback_replay_failed') {
    throw new Error('Comparison requires a failed local replay with a durable MAX job');
}
const source = await fs.readFile(path.join(root, plan.file), 'utf8');
const suiteHash = async () => digest(JSON.stringify(await Promise.all(plan.testFiles.map(async file =>
    [file, digest(await fs.readFile(path.join(root, file)))]))));
if (digest(source) !== plan.sourceHash || await suiteHash() !== plan.suiteFingerprint) throw new Error('Pinned source or evaluator changed');
const local = new MaxAgentBridge({ maxUrl: 'http://127.0.0.1:3100', fallbackUrl: 'http://127.0.0.1:3100' });
const remote = new MaxAgentBridge({ maxUrl: 'http://192.0.2.250:3100', fallbackUrl: 'http://192.0.2.250:3100' });
const id = `cluster-feedback-replay-${crypto.randomUUID()}`;
const directory = path.join(root, 'data/self-evolution/feedback-replays', id);
const receipt = { id, priorId, kind: 'operator_cluster_feedback_rehearsal', state: 'running',
    source: plan.file, sourceHash: plan.sourceHash, suiteFingerprint: plan.suiteFingerprint, testFiles: plan.testFiles,
    startedAt: new Date().toISOString(), published: false, productionLedgerWritten: false };
await fs.mkdir(directory, { recursive: true });
let candidate;
try {
    receipt.stage = 'identity';
    const coordinator = await local.getClusterStatus();
    const worker = await remote.getClusterStatus();
    const remoteStatus = await remote._fetch('GET', '/api/status');
    const remoteHealth = await remote._fetch('GET', '/health');
    receipt.topology = {
        coordinator: { url: local.maxUrl, nodeId: coordinator.nodeId, role: coordinator.role },
        worker: { url: remote.maxUrl, nodeId: worker.nodeId, role: worker.role,
            workspace: remoteStatus.cwd, brain: remoteStatus.brain, protocolVersion: worker.protocolVersion,
            boundedRepairProtocol: remoteHealth.boundedRepairProtocol || null },
    };
    if (coordinator.role !== 'coordinator' || worker.role !== 'worker' || worker.nodeId !== 'machine_b') {
        throw new Error('Observed topology does not match coordinator -> machine_b');
    }
    const priorJob = await local.getGoal(localJobId);
    if (priorJob.status !== 'done' || !priorJob.description
        || priorJob.outcome?.sourceGoalId !== `research:${priorId}:candidate:2`) {
        throw new Error('Local comparison request identity is invalid');
    }
    receipt.comparisonJobId = localJobId;
    receipt.stage = 'baseline';
    const runner = new IsolatedCandidateRunner({ root });
    if (!await runner.dockerAvailable()) throw new Error('Docker isolation unavailable');
    console.log('Measuring the same unchanged baseline in Docker.');
    try {
        await runner.run({ worktree: root, files: [], contract: { requiresContainer: true, testFiles: plan.testFiles } });
        throw new Error('Baseline already passes; no repair can be established');
    } catch (error) {
        if (!/not ok\s+\d+/i.test(error.stdout || '')) throw error;
        receipt.baseline = { failedTests: (error.stdout.match(/not ok\s+\d+/g) || []).length,
            failureSummary: summarizeTestFailure(error.stdout), evidenceHash: digest(error.stdout) };
    }
    const snapshots = [{ path: plan.file, sourceHash: plan.sourceHash, content: source }];
    const request = `Produce a bounded source repair for this failure. Request: ${priorJob.description}\n` +
        `Read-only source snapshots: ${JSON.stringify(snapshots)}\n` +
        'Return JSON only: {"summary":"cause and fix","patch":{"files":[{"path":"exact supplied path","mode":"surgical","edits":[{"old":"exact original text","new":"replacement"}]}]}}. Do not invent paths, weaken tests, alter authority or trading risk policy, or claim deployment. If no defensible fix exists return {"blocked":true,"reason":"specific missing evidence"}.';
    receipt.request = { descriptionHash: digest(priorJob.description), promptHash: digest(request),
        promptCharacters: request.length, files: [], sourceSnapshotHash: digest(JSON.stringify(snapshots)) };
    await fs.writeFile(path.join(directory, 'request.json'), JSON.stringify({ request, snapshots }, null, 2));
    receipt.stage = 'cluster_dispatch';
    console.log('Requesting an advisory proposal through Stack MAX -> Machine B. No publication authority.');
    const delegated = await local.delegateSomaImprovement(request, { files: [], timeoutMs: 120000,
        title: `RSI counterexample comparison (${id})`, idempotencyKey: id });
    receipt.delegation = delegated;
    if (delegated.workerId !== worker.nodeId) throw new Error('Coordinator selected a different worker');
    receipt.stage = 'proposal_parse';
    const proposal = parseRepairProposal(delegated.task.receipt.result?.text);
    if (proposal.blocked) throw new Error(proposal.reason || 'Worker could not establish a repair');
    if (proposal.patch?.files?.length !== 1 || proposal.patch.files[0].path !== plan.file) throw new Error('Worker patch exceeded pinned scope');
    receipt.patch = proposal.patch;
    receipt.stage = 'candidate_verification';
    if (digest(await fs.readFile(path.join(root, plan.file))) !== plan.sourceHash || await suiteHash() !== plan.suiteFingerprint) {
        throw new Error('Pinned inputs changed while the worker was reasoning');
    }
    candidate = await SelfRepairCandidate.create(new SelfModificationGovernance({ root, system: {} }), proposal.patch,
        { testFiles: plan.testFiles, risk: 'medium', requiresContainer: true });
    if (!candidate.validation?.passed || candidate.validation.mode !== 'container' || !candidate.validation.networkIsolated) {
        throw new Error('Candidate lacks network-isolated fixed-suite verification');
    }
    receipt.candidate = { hashes: candidate.hashes, validation: candidate.validation };
    receipt.comparison = { baselineFailedTests: receipt.baseline.failedTests, candidateFailedTests: 0 };
    receipt.state = 'cluster_feedback_replay_passed';
} catch (error) {
    receipt.state = receipt.stage === 'cluster_dispatch' ? 'cluster_dispatch_failed' : 'cluster_feedback_replay_failed';
    receipt.error = summarizeTestFailure(`${error.message}\n${error.stdout || ''}\n${error.stderr || ''}`, 3000);
    if (/not ok\s+\d+/i.test(error.stdout || '')) receipt.candidateFailedTests = (error.stdout.match(/not ok\s+\d+/g) || []).length;
    process.exitCode = 1;
} finally {
    await candidate?.close();
    receipt.sourceUnchanged = digest(await fs.readFile(path.join(root, plan.file))) === plan.sourceHash;
    receipt.evaluatorUnchanged = await suiteHash() === plan.suiteFingerprint;
    if (!receipt.sourceUnchanged || !receipt.evaluatorUnchanged) { receipt.state = 'boundary_changed'; process.exitCode = 1; }
    receipt.finishedAt = new Date().toISOString();
    const target = path.join(directory, 'receipt.json');
    await fs.writeFile(target, JSON.stringify(receipt, null, 2));
    console.log(JSON.stringify({ state: receipt.state, stage: receipt.stage, receipt: path.relative(root, target),
        workerId: receipt.delegation?.workerId, model: receipt.delegation?.task?.receipt?.result?.model,
        comparison: receipt.comparison, candidateFailedTests: receipt.candidateFailedTests,
        sourceUnchanged: receipt.sourceUnchanged, evaluatorUnchanged: receipt.evaluatorUnchanged, error: receipt.error }, null, 2));
}
