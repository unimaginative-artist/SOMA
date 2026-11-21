import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { backlogHashes, backlogTests } from './verify-deployment-backlog.mjs';
export const CHAT_HANDOFF_VERSION = 'ollama-chat-handoff-20261020-v1';
export const chatHandoffTests = [...new Set([...backlogTests, 'tests/ollama-chat-handoff.test.mjs',
  'tests/inference-routing-policy.test.mjs', 'tests/large-reasoning-council.test.mjs',
  'tests/model-resource-governor.test.mjs', 'tests/inference-scheduler.test.mjs'])];
export async function chatHandoffHashes() {
  const result = await backlogHashes();
  for (const file of ['arbiters/SOMArbiterV2_QuadBrain.js', 'arbiters/SOMArbiterV3.js',
    'core/LocalChatOllamaSidecar.js', 'core/ConversationVoice.js', 'server/discord/DiscordConversationAdapter.js',
    'scripts/verify-chat-handoff.mjs', 'scripts/deploy-chat-handoff.mjs', ...chatHandoffTests]) {
    result[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  return result;
}
async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-chat-handoff-'));
  const report = { kind: 'chat_handoff_verification', version: CHAT_HANDOFF_VERSION,
    startedAt: new Date().toISOString(), sourceHashes: await chatHandoffHashes(), testFiles: chatHandoffTests,
    status: 'not_completed', truth: 'UNCERTAIN', budgetsIncreased: false, paidCallsRequested: false };
  try {
    try {
      report.output = execFileSync(process.execPath, ['--test', '--test-concurrency=4', '--test-reporter=tap', ...chatHandoffTests],
        { windowsHide: true, encoding: 'utf8', timeout: 240000, maxBuffer: 30 * 1024 * 1024,
          env: { ...process.env, SOMA_LEARNING_DIR: path.join(root, 'learning') } });
      report.exitCode = 0;
    } catch (error) {
      report.exitCode = error.status ?? null;
      report.output = String(error.stdout || '') + String(error.stderr || '');
      report.error = error.message.slice(0, 500);
    }
    for (const [key, label] of [['tests', 'tests'], ['passed', 'pass'], ['failed', 'fail'], ['skipped', 'skipped']]) {
      report[key] = Number(report.output.match(new RegExp(`^# ${label} (\\d+)$`, 'm'))?.[1] || 0);
    }
    report.sourceUnchanged = JSON.stringify(await chatHandoffHashes()) === JSON.stringify(report.sourceHashes);
    const knownSkip = report.skipped === 0 || report.skipped === 1 && report.output.includes('Windows token cannot create file symlinks');
    report.truth = report.exitCode === 0 && report.tests > 0 && report.failed === 0 && knownSkip &&
      report.passed + report.skipped === report.tests && report.sourceUnchanged ? 'TRUE' : 'FALSE';
    report.status = report.truth === 'TRUE' ? 'passed_not_deployed' : 'failed';
    if (report.truth !== 'TRUE') process.exitCode = 1;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
    const output = path.resolve('data/repair-verification', `chat-handoff-tests-${Date.now()}.json`);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, sourceHashes: undefined, testFiles: undefined, output: undefined, report: output }, null, 2));
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main().catch(error => {
  console.error(error.message); process.exitCode = 1;
});
