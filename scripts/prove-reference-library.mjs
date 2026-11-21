// Bounded live proof through the real web-chat route and model/tool protocol.
// --local-destination isolates filing when the server share is unavailable.
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { ReferenceLibrary } from '../server/research/ReferenceLibrary.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import LatencySpine from '../core/LatencySpine.js';

process.env.SOMA_AGENTIC_FORCE_LOCAL = 'true';
process.env.STUDIO_TRUST_LOCAL_DEV = '1';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = path.resolve('data/tabletop/reference-proof', stamp);
await fs.mkdir(root, { recursive: true });
const local = process.argv.includes('--local-destination');
const webOnly = process.argv.includes('--web-only');
const config = local ? { sourceRoot: path.join(root, 'books'), acquisitionRoot: path.join(root, 'books', 'acquired'), cataloguePath: path.join(root, 'catalogue.json') } : undefined;
if (local) await fs.mkdir(config.sourceRoot);
const library = new ReferenceLibrary({ config });
const executor = new SomaAgenticExecutor({ maxIterations: 10, sessionTimeout: 180000 });
executor._tools = executor._buildTools(); // Existing executor web capabilities.
const system = { ready: true, referenceLibrary: library, agenticExecutor: executor, communicationHub: {},
    quadBrain: { reason: async () => { throw new Error('The proof must use the research tool loop.'); } } };
executor.system = system;
executor.forkReferenceResearch = () => {
    const fork = SomaAgenticExecutor.prototype.forkReferenceResearch.call(executor);
    fork._callDirectAPI = async (...args) => {
        const start = Date.now(); const result = await SomaAgenticExecutor.prototype._callDirectAPI.call(fork, ...args);
        console.log(JSON.stringify({ modelStepMs: Date.now() - start, modelAction: result.text?.slice(0, 1800) }));
        return result;
    };
    return fork;
};
system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: path.join(root, 'continuity.json') }), voiceReferencePath: null });
system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(root, 'transactions.jsonl') }).initialize(system);
system.chatRuntime = new ChatRuntimeAdapter({ system });
system.latencySpine = new LatencySpine(); system.latencySpine._sloCallbackWired = true;
const routes = (await import('../server/routes/somaRoutes.js')).default;
const app = express(); app.use(express.json()); app.use('/api/soma', routes(system));
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const post = async (message, sessionId) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, sessionId }), signal: AbortSignal.timeout(190000) });
    const result = await response.json();
    await fs.writeFile(path.join(root, `${sessionId}.json`), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ sessionId, success: result.success, execution: result.metadata?.execution,
        response: result.response }).slice(0, 5000));
    return result;
};
try {
    console.log(JSON.stringify({ proofRoot: root, localDestination: local, webOnly }));
    if (webOnly) {
        const result = await post('Search the web for the H. P. Lovecraft Archive History of the Necronomicon, read its actual webpage with your existing web tools, and briefly explain what that text is. No file download or library access is needed.', 'existing-web-tools');
        const tools = result.metadata?.execution?.toolsUsed || [];
        const record = { root, webOnly: true, completed: result.metadata?.execution?.done === true, tools,
            usedExistingPageTool: tools.some(name => ['fetch_url', 'web_fetch', 'web_scrape', 'stealth_browse', 'browse_objective'].includes(name)),
            libraryAcquisitionUsed: tools.includes('library_acquire') };
        await fs.writeFile(path.join(root, 'verification.json'), JSON.stringify(record, null, 2));
        console.log(JSON.stringify(record));
        if (!record.completed || !record.usedExistingPageTool || record.libraryAcquisitionUsed) process.exitCode = 1;
    } else {
    const acquired = await post('Find one official Chaosium reference PDF called Lightless Beacon plain text handouts, save it in my game library, read page 1 and tell me what that page contains. One source is enough.', 'acquisition');
    // Reconstruct both the service and conversation runtime for the recall check.
    system.referenceLibrary = new ReferenceLibrary({ config });
    system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(root, 'fresh-transactions.jsonl') }).initialize(system);
    const recalled = await post('Search my saved references for Lightless Beacon and tell me what page 1 says. Use the saved source; do not download it again.', 'fresh-recall');
    const record = { root, localDestination: local, acquired: acquired.metadata?.execution?.done === true,
        recalled: recalled.metadata?.execution?.done === true,
        serverDestinationVerified: !local && acquired.metadata?.execution?.done === true };
    await fs.writeFile(path.join(root, 'verification.json'), JSON.stringify(record, null, 2));
    console.log(JSON.stringify(record));
    if (!record.acquired || !record.recalled) process.exitCode = 1;
    }
} finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    // Imported application modules may own background timers. This dedicated
    // proof process must stop after its requests, not become another SOMA host.
    process.exit(process.exitCode || 0);
}
