import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { SelfModificationGovernance } from '../core/SelfModificationGovernance.js';
import { SelfRepairCandidate } from '../core/SelfRepairCandidate.js';
import { CAPABILITY_TRIALS } from '../core/CapabilityTrialRegistry.js';

const comparisonId = 'deepseek-comparison-93275446-2de6-411a-840f-7a26ff19042d';
const source = JSON.parse(await fs.readFile(path.join('data/self-evolution/provider-comparisons', comparisonId, 'receipt.json'), 'utf8'));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const testFiles = [...CAPABILITY_TRIALS.research.tests, ...CAPABILITY_TRIALS.research.holdoutTests, 'tests/rsi-research-compatibility.test.mjs'];
const hashes = async () => Object.fromEntries(await Promise.all([source.source, ...testFiles].map(async file => [file, hash(await fs.readFile(file))])));
const report = { kind: 'operator_archived_candidate_revalidation', comparisonId, startedAt: new Date().toISOString(),
    published: false, productionBudgetChanged: false, paidCalls: 0, sourceHashes: await hashes(), truth: 'UNCERTAIN' };
const governance = new SelfModificationGovernance({ root: process.cwd(), system: {} });
let candidate;
try {
    if (report.sourceHashes[source.source] !== source.sourceHash || source.state !== 'comparison_passed') throw new Error('Archived candidate no longer matches the source');
    if (!await governance.candidateRunner.dockerAvailable()) throw new Error('Required Docker isolation is unavailable');
    try {
        report.baseline = await governance.candidateRunner.run({ worktree: process.cwd(), files: [],
            contract: { testFiles, requiresContainer: true } });
    } catch (error) { report.baseline = { passed: false, output: String(error.stdout || '') + String(error.stderr || ''), error: error.message }; }
    candidate = await SelfRepairCandidate.create(governance, source.patch,
        { testFiles, requiresContainer: true, risk: 'medium' });
    report.validation = candidate.validation;
    report.candidateHashes = candidate.hashes;
    report.truth = 'TRUE';
    report.status = 'validated_not_published';
} catch (error) {
    report.status = 'blocked'; report.error = error.message; report.output = String(error.stdout || '') + String(error.stderr || '');
    process.exitCode = 1;
} finally {
    await candidate?.close();
    report.sourceUnchanged = JSON.stringify(await hashes()) === JSON.stringify(report.sourceHashes);
    if (!report.sourceUnchanged) { report.status = 'blocked'; report.truth = 'FALSE'; process.exitCode = 1; }
    report.finishedAt = new Date().toISOString();
    const output = path.resolve('data/repair-verification', `research-candidate-revalidation-${Date.now()}.json`);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, baseline: report.baseline ? { passed: report.baseline.passed } : null,
        validation: report.validation ? { passed: report.validation.passed, mode: report.validation.mode } : null,
        sourceHashes: undefined, output: undefined, report: output }, null, 2));
}
