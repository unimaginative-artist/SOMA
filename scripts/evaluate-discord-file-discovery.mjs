/** Real computer/Discord ingress smoke test. Delivery is captured locally;
 * this script never logs in or posts to Discord.
 * node scripts/evaluate-discord-file-discovery.mjs [--output report.json]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { ComputerFileDiscovery } from '../core/ComputerFileDiscovery.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';

const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-real-discord-discovery-'));
try {
    const executor = new SomaAgenticExecutor({ maxIterations: 8, sessionTimeout: 25000 });
    executor._tools = {}; executor.jobStore = new ExecutionJobStore({ root: stateRoot });
    const system = { agenticExecutor: executor, computerFileDiscovery: new ComputerFileDiscovery(),
        quadBrain: { reason: async () => { throw new Error('Concrete file discovery must execute real tools'); } } };
    system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
    system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(stateRoot, 'transactions.jsonl') }).initialize(system);
    system.chatRuntime = new ChatRuntimeAdapter({ system });
    const arbiter = new DiscordArbiter({ masterId: 'local-evaluation-owner' }); arbiter.system = system;
    const deliveries = [];
    const message = 'hey looking for a file that have concieve in it';
    const msg = { id: 'local-evaluation-message', channelId: 'local-evaluation-channel', guildId: 'local-evaluation-guild',
        author: { id: 'local-evaluation-owner' }, reply: async payload => {
            deliveries.push({ type: 'reply', ...payload });
            return { edit: async payload => { deliveries.push({ type: 'edit', ...payload }); } };
        } };
    const started = Date.now();
    const result = await arbiter._handleDiscordCommand(msg, message);
    const searches = result.result?.observations?.filter(o => o.tool === 'computer_search' && o.outcome?.ok) || [];
    const paths = searches.flatMap(o => o.result.matches || []);
    const verifiedReturnedPaths = await Promise.all(paths.map(async match => {
        try { return { path: match.path, exists: (await fs.stat(match.path)).isFile() }; }
        catch { return { path: match.path, exists: false }; }
    }));
    const report = { message, interface: 'DiscordArbiter._handleDiscordCommand',
        environment: 'actual computer roots; no planted files; delivery captured locally; no Discord connection or live backend restart',
        elapsedMs: Date.now() - started, deliveries, result, verifiedReturnedPaths };
    const outputIndex = process.argv.indexOf('--output');
    if (outputIndex >= 0 && process.argv[outputIndex + 1]) await fs.writeFile(path.resolve(process.argv[outputIndex + 1]), JSON.stringify(report, null, 2));
    const allReturnedPathsExist = paths.length > 0 && verifiedReturnedPaths.every(p => p.exists);
    console.log(JSON.stringify({ elapsedMs: report.elapsedMs, state: result.result?.state, matches: paths.length,
        coverage: searches.at(-1)?.result.coverage, deliveryParts: deliveries.length, allReturnedPathsExist }, null, 2));
    if (!allReturnedPathsExist || !result.handled) process.exitCode = 1;
} finally {
    await fs.rm(stateRoot, { recursive: true, force: true });
}
