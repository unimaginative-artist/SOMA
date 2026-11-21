import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { SelfModificationGovernance } from '../core/SelfModificationGovernance.js';
import { SelfRepairCandidate } from '../core/SelfRepairCandidate.js';
import { CAPABILITY_TRIALS } from '../core/CapabilityTrialRegistry.js';
import { summarizeTestFailure } from '../core/TestFailureSummary.js';

const id = process.argv[2];
if (!/^deepseek-comparison-[a-f0-9-]{36}$/.test(id || '')) throw new Error('Pass a provider comparison ID');
const directory = path.join('data/self-evolution/provider-comparisons', id);
const receipt = JSON.parse(await fs.readFile(path.join(directory, 'receipt.json'), 'utf8'));
if (receipt.state !== 'comparison_passed') throw new Error('No passing fixed-suite candidate to review');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const testFiles = [...CAPABILITY_TRIALS.research.tests, ...CAPABILITY_TRIALS.research.holdoutTests];
const suiteHash = async () => digest(JSON.stringify(await Promise.all(testFiles.map(async file => [file, digest(await fs.readFile(file))]))));
const assertBoundaries = async () => {
    if (digest(await fs.readFile(receipt.source)) !== receipt.sourceHash || await suiteHash() !== receipt.suiteFingerprint) throw new Error('Source or fixed evaluator changed');
};
await assertBoundaries();
const governance = new SelfModificationGovernance({ root: process.cwd(), system: {} });
const reviewTests = ['tests/rsi-research-compatibility.test.mjs'];
const review = { comparisonId: id, kind: 'operator_compatibility_review', state: 'running',
    startedAt: new Date().toISOString(), published: false, fixedEvaluatorChanged: false, reviewTests };
let candidate;
try {
    review.baseline = await governance.candidateRunner.run({ worktree: process.cwd(), files: [],
        contract: { testFiles: reviewTests, requiresContainer: true } });
    candidate = await SelfRepairCandidate.create(governance, receipt.patch,
        { testFiles: [...testFiles, ...reviewTests], requiresContainer: true, risk: 'medium' });
    review.validation = candidate.validation;
    review.state = 'compatibility_passed';
} catch (error) {
    review.state = 'compatibility_rejected';
    review.failureSummary = summarizeTestFailure(`${error.message}\n${error.stdout || ''}\n${error.stderr || ''}`, 3500);
    process.exitCode = 1;
} finally {
    await candidate?.close();
    await assertBoundaries();
    review.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(directory, 'compatibility-review.json'), JSON.stringify(review, null, 2));
    console.log(JSON.stringify({ state: review.state, failureSummary: review.failureSummary, published: false }, null, 2));
}
