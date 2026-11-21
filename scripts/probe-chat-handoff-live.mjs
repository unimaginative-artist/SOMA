import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isRuntimeFailureText } = require('../core/ModelResultGuard.cjs');
const sessionId = `operator-chat-handoff-probe-${Date.now()}`;
const report = { kind: 'live_chat_handoff_probe', startedAt: new Date().toISOString(), sessionId,
  truth: 'UNCERTAIN', status: 'not_completed', paidCallsRequested: false, discordMessageSent: false };
const output = path.resolve('data/repair-verification', `${sessionId}.json`);
const intentPath = path.resolve('data/trading/trading-intent.json');
const intentBefore = await fs.readFile(intentPath, 'utf8');
try {
  const discord = await fetch('http://127.0.0.1:3001/api/social/discord/bot/status', { signal: AbortSignal.timeout(8000) }).then(r => r.json());
  if (!discord.online || discord.localChatTransportVersion !== 'ollama-chat-handoff-20261020-v1') throw new Error('Repaired transport is not live');
  const started = Date.now();
  const response = await fetch('http://127.0.0.1:3001/api/soma/chat', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-axis-user-id': 'codex-chat-repair-probe' },
    body: JSON.stringify({ message: 'Hello SOMA. Just a short greeting, please.', sessionId, history: [] }),
    signal: AbortSignal.timeout(55000)
  });
  report.elapsedMs = Date.now() - started;
  report.httpStatus = response.status;
  report.response = await response.json();
  if (!response.ok || report.response.success !== true || report.response.metadata?.degraded ||
      !report.response.message || isRuntimeFailureText(report.response.message) ||
      report.response.metadata?.provider !== 'local') throw new Error('Live conversational model did not produce a usable local reply');
  const reader = createInterface({ input: createReadStream('SOMA/cognitive-transactions.jsonl'), crlfDelay: Infinity });
  for await (const line of reader) {
    if (!line.includes(sessionId)) continue;
    const transaction = JSON.parse(line);
    if (transaction.input?.sessionId !== sessionId) continue;
    const result = transaction.decision?.result;
    report.transaction = { id: transaction.id, lane: transaction.classification?.lane,
      endpoint: result?.endpoint, model: result?.model, provider: result?.provider,
      toolsUsed: transaction.observed?.toolsUsed || [], verified: transaction.observed?.verified };
  }
  if (report.transaction?.lane !== 'inference' || report.transaction.endpoint !== 'http://127.0.0.1:11435' ||
      report.transaction.toolsUsed.length) throw new Error('Actual endpoint/no-execution evidence is missing');
  report.status = 'local_conversation_verified_not_discord_delivery'; report.truth = 'TRUE';
} catch (error) { report.error = error.message; process.exitCode = 1; }
report.tradingIntentUnchanged = await fs.readFile(intentPath, 'utf8') === intentBefore;
if (!report.tradingIntentUnchanged) { report.truth = 'UNCERTAIN'; report.error = 'Trading intent changed during the probe'; process.exitCode = 1; }
report.finishedAt = new Date().toISOString();
await fs.writeFile(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, report: output }, null, 2));
