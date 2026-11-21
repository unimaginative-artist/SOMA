/** Exercise the real computer and web-chat route without restarting the live backend.
 * node scripts/evaluate-computer-file-discovery.mjs [--output report.json]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { ComputerFileDiscovery } from '../core/ComputerFileDiscovery.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import LatencySpine from '../core/LatencySpine.js';

process.env.STUDIO_TRUST_LOCAL_DEV = '1';
const { default: somaRoutes } = await import('../server/routes/somaRoutes.js');
const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-real-file-discovery-'));
const executor = new SomaAgenticExecutor({ maxIterations: 8, sessionTimeout: 25000 });
executor._tools = {}; executor.jobStore = new ExecutionJobStore({ root: stateRoot });
const service = new ComputerFileDiscovery();
const system = { ready: true, agenticExecutor: executor, computerFileDiscovery: service, communicationHub: {}, latencySpine: new LatencySpine(),
    quadBrain: { reason: async () => { throw new Error('Concrete file discovery must execute, not generate a language-only answer'); } } };
system.latencySpine._sloCallbackWired = true;
system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(stateRoot, 'transactions.jsonl') }).initialize(system);
system.chatRuntime = new ChatRuntimeAdapter({ system });
const app = express(); app.use(express.json()); app.use('/api/soma', somaRoutes(system));
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
try {
    const started = Date.now(), message = 'hey looking for a file that have concieve in it';
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ message, sessionId: 'real-computer-file-discovery', stream: true }),
    });
    const contentType = response.headers.get('content-type') || '';
    let events, payload;
    if (contentType.includes('text/event-stream')) {
        events = [];
        const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '';
        for (;;) {
            const { value, done } = await reader.read(); if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let split;
            while ((split = buffer.indexOf('\n\n')) >= 0) {
                const raw = buffer.slice(0, split).replace(/^data:\s*/, ''); buffer = buffer.slice(split + 2);
                const event = JSON.parse(raw); events.push(event);
                if (event.progress) console.log(event.message);
                if (event.done) payload = event;
            }
        }
    } else { payload = await response.json(); events = []; }
    const execution = payload?.metadata?.execution;
    const search = execution?.evidence?.find(item => item.tool === 'computer_search')?.result;
    const report = { message, interface: 'POST /api/soma/chat (SSE)', environment: 'actual local-computer roots; no planted files or model mocks for tool execution',
        elapsedMs: Date.now() - started, progress: events.filter(e => e.progress), response: payload?.response, execution,
        verifiedReturnedPaths: [] };
    for (const match of search?.matches || []) {
        try { report.verifiedReturnedPaths.push({ path: match.path, exists: (await fs.stat(match.path)).isFile(), matchType: match.matchType }); }
        catch { report.verifiedReturnedPaths.push({ path: match.path, exists: false, matchType: match.matchType }); }
    }
    const outputIndex = process.argv.indexOf('--output');
    if (outputIndex >= 0 && process.argv[outputIndex + 1]) await fs.writeFile(path.resolve(process.argv[outputIndex + 1]), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ elapsedMs: report.elapsedMs, state: execution?.state, count: search?.count, coverage: search?.coverage,
        examples: search?.matches?.slice(0, 6), allReturnedPathsExist: report.verifiedReturnedPaths.length > 0 && report.verifiedReturnedPaths.every(p => p.exists) }, null, 2));
    if (!search?.count || report.verifiedReturnedPaths.some(p => !p.exists)) process.exitCode = 1;
} finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(stateRoot, { recursive: true, force: true });
}
