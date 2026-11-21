import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chatHandoffTests, chatHandoffHashes } from './verify-chat-handoff.mjs';
import { pathToFileURL } from 'node:url';
import { PHASE1_VERSION } from '../core/Phase1DeploymentAcceptance.js';

const focused = ['tests/phase1-training-runtime.test.mjs', 'tests/phase1-resources.test.mjs',
  'tests/gpu-training-lock.test.mjs', 'tests/training-candidate-promoter.test.mjs', 'tests/twitch-resource-gate.test.mjs',
  'tests/phase1-deployment.test.mjs', 'tests/proving-ground-boundaries.test.mjs',
  'tests/agency-proving-ground.test.cjs', 'tests/autonomous-mission-director.test.cjs',
  'tests/rsi-memory-recall-timeout.test.mjs', 'tests/autonomy-runtime-hardening.test.mjs',
  'tests/mnemonic-startup.test.mjs', 'tests/floating-chat-truth.test.mjs',
  'tests/floating-chat-reliability.test.mjs', 'tests/heartbeat-checklist-runner.test.mjs',
  'tests/outbound-autonomy-gate.test.mjs', 'tests/discord-reliability-upgrades.test.mjs'];
export const phase1TestFiles = [...new Set([...chatHandoffTests, ...focused])];
const sources = ['server/loaders/extended.js', 'server/loaders/training.js', 'core/OllamaAutoTrainer.js',
  'core/training/GpuTrainingLock.js', 'core/training/GpuTrainingLock.cjs', 'core/LargeModelResourceGate.js',
  'core/RuntimeQuiescence.js', 'core/SelfRepairDeployment.js', 'core/LocalChatOllamaSidecar.js',
  'core/ModelResourceGovernor.js', 'server/BrainBridge.js', 'server/workers/BrainWorker.cjs', 'server/loaders/routes.js',
  'arbiters/DistillationArbiter.js', 'arbiters/LocalModelManager.cjs', 'arbiters/MnemonicArbiter.js',
  'arbiters/BiotechArbiter.js', 'server/loaders/cognitive.js',
  'core/OutboundAutonomyGate.js', 'server/discord/DiscordReplyQuality.js', 'core/autonomy/HeartbeatChecklistRunner.cjs',
  'core/autonomy/HeartbeatChecklistRunner.js',
  'frontend/apps/command-bridge/components/FloatingChat.jsx',
  'frontend/apps/command-bridge/proactiveChatPolicy.js',
  'arbiters/SOMArbiterV2_QuadBrain.js', 'server/routes/somaRoutes.js', 'server/social/SomaImageGenerationEngine.js',
  'scripts/model_resource_lease.py', 'scripts/train_style_lora.py', 'daemons/system1_substrate_daemon.py',
  'scripts/deploy-agency-repairs.mjs', 'scripts/deploy-chat-handoff.mjs', 'scripts/deploy-deployment-backlog.mjs',
  'scripts/deploy-learning-integrity.mjs', 'scripts/deploy-max-machine-review.mjs', 'scripts/deploy-provider-recovery.mjs',
  'scripts/verify-phase1.mjs', 'scripts/deploy-phase1.mjs', 'scripts/probe-phase1-live.mjs',
  'core/Phase1DeploymentAcceptance.js', 'core/ProvingGroundContract.cjs', 'core/AgencyProvingGround.cjs',
  'core/AutonomousMissionDirector.cjs', 'server/services/AutonomousHeartbeat.cjs', 'tests/phase1-isolation.mjs', ...phase1TestFiles];
export async function phase1Hashes() {
  const result = await chatHandoffHashes();
  for (const file of sources) result[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  return result;
}
async function main() {
const tests = process.argv.includes('--focused') ? focused : phase1TestFiles;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-phase1-'));
const report = { kind: 'phase1_ownership_resources_verification', version: PHASE1_VERSION,
  startedAt: new Date().toISOString(), sourceHashes: await phase1Hashes(), testFiles: tests,
  truth: 'UNCERTAIN', status: 'not_completed', deployed: false, liveInferenceRequested: false, budgetsIncreased: false };
try {
  const pythonFiles = sources.filter(file => file.endsWith('.py'));
  execFileSync('python', ['-c', `import ast,pathlib;[ast.parse(pathlib.Path(p).read_text(encoding='utf-8-sig'),filename=p) for p in ${JSON.stringify(pythonFiles)}]`], { windowsHide: true });
  report.pythonSyntax = 'passed';
  try {
    report.output = execFileSync(process.execPath, ['--import', './tests/phase1-isolation.mjs', '--test',
      '--test-concurrency=2', '--test-reporter=tap', ...tests], { windowsHide: true, encoding: 'utf8',
      timeout: 240000, maxBuffer: 40 * 1024 * 1024,
      env: { ...process.env, SOMA_PHASE1_TEST_ROOT: root, PYTHONDONTWRITEBYTECODE: '1' } });
    report.exitCode = 0;
  } catch (error) {
    report.exitCode = error.status ?? null;
    report.output = String(error.stdout || '') + String(error.stderr || '');
    report.error = error.message.slice(0, 500);
  }
  for (const [key, label] of [['tests', 'tests'], ['passed', 'pass'], ['failed', 'fail'], ['skipped', 'skipped']]) {
    report[key] = Number(report.output.match(new RegExp(`^# ${label} (\\d+)$`, 'm'))?.[1] || 0);
  }
  report.sourceUnchanged = JSON.stringify(await phase1Hashes()) === JSON.stringify(report.sourceHashes);
  const knownSkip = report.skipped === 0 || report.skipped === 1 && report.output.includes('Windows token cannot create file symlinks');
  report.truth = report.exitCode === 0 && report.tests > 0 && report.failed === 0 && knownSkip &&
    report.passed + report.skipped === report.tests && report.sourceUnchanged ? 'TRUE' : 'FALSE';
  report.status = report.truth === 'TRUE' ? 'passed_not_deployed' : 'failed';
  if (report.truth !== 'TRUE') process.exitCode = 1;
} finally {
  await fs.rm(root, { recursive: true, force: true });
  report.finishedAt = new Date().toISOString();
  const output = path.resolve('data/repair-verification', `phase1-tests-${Date.now()}.json`);
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, sourceHashes: undefined, testFiles: undefined, output: undefined, report: output }, null, 2));
}
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
