import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { SelfEvolutionResearch, researchEvaluatorContext } from '../core/SelfEvolutionResearch.js';
import { SelfModificationGovernance } from '../core/SelfModificationGovernance.js';
import { SelfRepairCandidate } from '../core/SelfRepairCandidate.js';
import { IsolatedCandidateRunner } from '../core/IsolatedCandidateRunner.js';
import { MaxAgentBridge } from '../core/MaxAgentBridge.js';
import { CAPABILITY_TRIALS } from '../core/CapabilityTrialRegistry.js';
import { summarizeTestFailure } from '../core/TestFailureSummary.js';

// Operator-run rehearsal: replay an archived rejection through real MAX and Docker.
// It never publishes a patch or changes the production experiment ledger/budget.
const root = process.cwd();
const planId = process.argv[2];
if (!planId) throw new Error('Pass an existing failed research plan ID');
const proposalRoute = process.argv[3] || 'local';
if (!['local', 'cluster'].includes(proposalRoute)) throw new Error('Proposal route must be local or cluster');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const ledger = JSON.parse(await fs.readFile(path.join(root, 'data/self-evolution/research/ledger.json'), 'utf8'));
const original = ledger.plans.find(plan => plan.id === planId && plan.domain === 'research');
if (!original?.candidatePatch || !original.draftAttempts?.some(attempt => attempt.state === 'rejected')) {
    throw new Error('Replay requires an archived, rejected research prototype');
}
const source = await fs.readFile(path.join(root, original.file), 'utf8');
if (digest(source) !== original.sourceHash) throw new Error('Archived source hash changed');
const testFiles = [...CAPABILITY_TRIALS.research.tests, ...CAPABILITY_TRIALS.research.holdoutTests];
const suiteHash = async () => digest(JSON.stringify(await Promise.all(testFiles.map(async file =>
    [file, digest(await fs.readFile(path.join(root, file)))]))));
if (await suiteHash() !== original.suiteFingerprint) throw new Error('Archived evaluator changed');
const runner = new IsolatedCandidateRunner({ root });
if (!await runner.dockerAvailable()) throw new Error('Docker isolation unavailable');
const id = `feedback-replay-${crypto.randomUUID()}`;
const directory = path.join(root, 'data/self-evolution/feedback-replays', id);
const receipt = { id, kind: 'operator_feedback_rehearsal', failedPlanId: planId, proposalRoute,
    state: 'running', source: original.file, sourceHash: original.sourceHash,
    suiteFingerprint: original.suiteFingerprint, testFiles,
    startedAt: new Date().toISOString(), published: false, productionLedgerChanged: false };
await fs.mkdir(directory, { recursive: true });
try {
    console.log('Running the unchanged baseline in Docker.');
    let baselineOutput;
    try {
        await runner.run({ worktree: root, files: [], contract: { requiresContainer: true, testFiles } });
        throw new Error('Baseline already passes; this replay cannot establish a repair');
    } catch (error) {
        if (!/not ok\s+\d+/i.test(error.stdout || '')) throw error;
        baselineOutput = String(error.stdout);
    }
    receipt.baseline = { passed: false, failedTests: (baselineOutput.match(/not ok\s+\d+/g) || []).length,
        evidenceHash: digest(baselineOutput), failureSummary: summarizeTestFailure(baselineOutput) };
    const evaluations = [];
    for (const file of CAPABILITY_TRIALS.research.tests) {
        const content = await fs.readFile(path.join(root, file), 'utf8');
        if (content.includes(path.basename(original.file))) evaluations.push(researchEvaluatorContext(file, content, receipt.baseline.failureSummary));
    }
    const research = new SelfEvolutionResearch({ root, proposalRoute });
    research.directory = path.join(directory, 'research');
    const plan = { ...structuredClone(original), id, testFiles, evaluatorContext: evaluations, draftAttempts: [],
        validatedPatch: null, candidateFailure: null, candidateFailureSummary: null, outcome: null,
        request: `IMPLEMENT THIS SELECTED APPROACH: ${original.selectedApproach}\n` +
            `Change only ${original.file}. Preserve public exports and unrelated behavior.\n` +
            `Public evaluator behaviors: ${JSON.stringify(evaluations.map(({ file, caseNames }) => ({ file, caseNames })))}` };
    research.state.plans = [plan];
    await research.persist();
    const bridge = new MaxAgentBridge({ maxUrl: 'http://127.0.0.1:3100', fallbackUrl: 'http://127.0.0.1:3100' });
    const governance = new SelfModificationGovernance({ root, system: {} });
    console.log(`Replaying the failed prototype, then sending measured feedback through MAX (${proposalRoute}).`);
    const patch = await research.draft(id, {
        bridge, governance,
        candidateFactory: async (...args) => {
            const candidate = await SelfRepairCandidate.create(...args);
            receipt.candidate = { hashes: candidate.hashes, validation: candidate.validation };
            return candidate;
        }
    });
    if (receipt.candidate?.validation?.mode !== 'container' || !receipt.candidate.validation.networkIsolated) {
        throw new Error('Candidate lacks network-isolated container verification');
    }
    receipt.state = 'feedback_replay_passed';
    receipt.patch = patch;
    receipt.comparison = { baselineFailedTests: receipt.baseline.failedTests, candidateFailedTests: 0 };
} catch (error) {
    receipt.state = 'feedback_replay_failed';
    receipt.error = summarizeTestFailure(`${error.message}\n${error.stdout || ''}\n${error.stderr || ''}`, 3000);
    process.exitCode = 1;
} finally {
    const draftLedger = await fs.readFile(path.join(directory, 'research/ledger.json'), 'utf8').then(JSON.parse).catch(() => null);
    receipt.attempts = draftLedger?.plans?.find(item => item.id === id)?.draftAttempts?.map(({ patch: rejectedPatch, failure, ...attempt }) => attempt) || [];
    receipt.sourceUnchanged = digest(await fs.readFile(path.join(root, original.file))) === original.sourceHash;
    receipt.evaluatorUnchanged = await suiteHash() === original.suiteFingerprint;
    if (!receipt.sourceUnchanged || !receipt.evaluatorUnchanged) {
        receipt.state = 'boundary_changed';
        process.exitCode = 1;
    }
    receipt.finishedAt = new Date().toISOString();
    const target = path.join(directory, 'receipt.json');
    await fs.writeFile(target, JSON.stringify(receipt, null, 2));
    console.log(JSON.stringify({ state: receipt.state, receipt: path.relative(root, target),
        comparison: receipt.comparison, sourceUnchanged: receipt.sourceUnchanged,
        evaluatorUnchanged: receipt.evaluatorUnchanged, error: receipt.error }, null, 2));
}
