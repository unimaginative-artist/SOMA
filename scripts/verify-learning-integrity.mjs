import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const learningIntegritySources = [
  'core/LearningSpine.cjs', 'core/LearningEvidenceLedger.cjs', 'core/GoalQualityGate.cjs',
  'core/OllamaAutoTrainer.js', 'core/AutoTrainingCoordinator.js', 'core/CapabilityTrialRegistry.js',
  'arbiters/GoalPlannerArbiter.cjs', 'arbiters/UniversalLearningPipeline.js',
  'tests/learning-spine-integrity.test.mjs', 'tests/learning-spine-adversarial.test.mjs',
  'tests/fixtures/learning-integrity-readonly.txt', 'scripts/verify-learning-integrity.mjs'
];

export const learningIntegrityTests = [
  'tests/learning-spine-integrity.test.mjs', 'tests/learning-spine-adversarial.test.mjs',
  'tests/goal-verification-contract.test.cjs', 'tests/soma-agentic-executor-continuation.test.mjs',
  'tests/autonomous-capability-expansion.test.mjs', 'tests/training-data-exporter-memory.test.mjs',
  'tests/training-candidate-promoter.test.mjs', 'tests/test-request-followthrough.test.mjs',
  'tests/agentic-execution-hardening.test.mjs', 'tests/agentic-execution-protocol.test.mjs',
  'tests/agency-repair-contract.test.mjs', 'tests/discord-bridge-diagnostics.test.mjs',
  'tests/discord-execution-followthrough.test.mjs', 'tests/discord-task-router.test.mjs',
  'tests/typed-goal-workflow.test.mjs', 'tests/self-evolution-research.test.mjs',
  'tests/self-evolution-execution.test.mjs', 'tests/self-evolution-director.test.mjs',
  'tests/self-modification-governance.test.mjs', 'tests/inference-routing-policy.test.mjs',
  'tests/improvement-scorecard.test.mjs', 'tests/improvement-scorecard-wiring.test.mjs'
];

export async function learningIntegrityHashes() {
  const hashes = {};
  for (const file of [...new Set([...learningIntegritySources, ...learningIntegrityTests])]) {
    hashes[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  return hashes;
}

async function main() {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-learning-verification-'));
  const report = { kind: 'operator_learning_integrity_verification', startedAt: new Date().toISOString(),
    sourceHashes: await learningIntegrityHashes(), suites: learningIntegrityTests,
    budgetsIncreased: false, permissionsGranted: false, cloudCallsRequested: false,
    truth: 'UNCERTAIN', status: 'not_completed' };
  try {
    let output;
    try {
      output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', ...learningIntegrityTests], {
        cwd: process.cwd(), windowsHide: true, encoding: 'utf8', timeout: 180000,
        maxBuffer: 20 * 1024 * 1024,
        env: { ...process.env, SOMA_LEARNING_DIR: path.join(sandbox, 'learning') }
      });
      report.exitCode = 0;
    } catch (error) {
      output = String(error.stdout || '') + String(error.stderr || '');
      report.exitCode = error.status ?? null;
      report.error = error.message;
    }
    report.output = output;
    report.tests = Number(output.match(/^# tests (\d+)$/m)?.[1] || 0);
    report.passed = Number(output.match(/^# pass (\d+)$/m)?.[1] || 0);
    report.failed = Number(output.match(/^# fail (\d+)$/m)?.[1] || 0);
    const unchanged = JSON.stringify(report.sourceHashes) === JSON.stringify(await learningIntegrityHashes());
    report.truth = report.exitCode === 0 && report.tests > 0 && report.passed === report.tests && unchanged ? 'TRUE' : 'FALSE';
    report.status = report.truth === 'TRUE' ? 'passed_not_deployed' : 'failed';
    if (report.truth !== 'TRUE') process.exitCode = 1;
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
    const target = path.resolve('data/repair-verification', `learning-integrity-tests-${Date.now()}.json`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, output: undefined, sourceHashes: undefined, report: target }, null, 2));
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
