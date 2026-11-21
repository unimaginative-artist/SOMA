/** Run the real web-chat route against SOMA's configured execution model.
 * Uses a temporary read-only source fixture; never restarts the live backend.
 * node scripts/evaluate-conversational-investigation.mjs [--output report.json]
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
import { CognitiveRuntime } from '../core/CognitiveRuntime.js';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';
import { ConversationContext } from '../core/ConversationContext.js';
import { ConversationContinuity } from '../core/ConversationContinuity.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import LatencySpine from '../core/LatencySpine.js';
import { getLocalSpecialistOllamaConfig } from '../core/LocalSpecialistOllamaSidecar.js';

process.env.STUDIO_TRUST_LOCAL_DEV = '1';
const { default: somaRoutes } = await import('../server/routes/somaRoutes.js');
const stack = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-investigation-eval-'));
const root = path.join(stack, 'SOMA');
await fs.mkdir(path.join(root, 'core'), { recursive: true });
await fs.mkdir(path.join(stack, 'MAX'));
await fs.writeFile(path.join(root, 'core', 'ToolBridge.js'), [
    '// Receives actual tool output and forwards it to the owning worker.',
    'export function deliverToolResult(worker, toolResult) {',
    '  if (!toolResult) throw new Error("missing tool result");',
    '  return worker.observe(toolResult);',
    '}',
].join('\n'));
await fs.writeFile(path.join(root, 'core', 'worker.js'), [
    'export const worker = {',
    '  observe(result) { return { nextAction: result.success ? "continue" : "recover", evidence: result }; }',
    '};',
].join('\n'));
await fs.writeFile(path.join(stack, 'MAX', 'PeerBridge.js'), [
    '// The peer workspace owns cross-project tool output.',
    'export function deliverPeerResult(result) { return { owner: "MAX", result }; }',
].join('\n'));
const store = new ExecutionJobStore({ root: stack });
const executor = new SomaAgenticExecutor({ maxIterations: 12, sessionTimeout: 30000 });
executor.inspectionRoot = root; executor._tools = {}; executor.jobStore = store;
let modelSteps = [];
const forkInspection = executor.forkReadOnlyInspection.bind(executor);
executor.forkReadOnlyInspection = () => {
    const fork = forkInspection();
    const callModel = fork._callDirectAPI.bind(fork);
    fork._callDirectAPI = async (...args) => {
        const result = await callModel(...args);
        modelSteps.push(result.text);
        return result;
    };
    return fork;
};
const system = { ready: true, agenticExecutor: executor, communicationHub: {}, latencySpine: new LatencySpine(),
    quadBrain: { reason: async () => { throw new Error('Unexpected conversational fallback'); } } };
system.latencySpine._sloCallbackWired = true;
system.conversationContext = new ConversationContext({ system, continuity: new ConversationContinuity({ filePath: null }), voiceReferencePath: null });
system.cognitiveRuntime = new CognitiveRuntime({ ledgerPath: path.join(stack, 'transactions.jsonl') }).initialize(system);
system.chatRuntime = new ChatRuntimeAdapter({ system });
const app = express(); app.use(express.json()); app.use('/api/soma', somaRoutes(system));
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const report = { version: 1, model: getLocalSpecialistOllamaConfig(), interface: 'POST /api/soma/chat', fixture: 'temporary two-workspace repository',
    scoring: 'Automated score checks execution state and cited source reads; human review of answer correctness is still required.', cases: [] };
const cases = [
    { id: 'approximate_module', session: 'find', message: 'Can you find the module that forwards actual tool output to a worker? Inspect the source and cite the file and lines.', expected: ['core/ToolBridge.js'] },
    { id: 'multi_source', session: 'explain', message: 'Can you check how core/ToolBridge.js and core/worker.js handle a failed tool result? Read both files and explain using actual source lines.', expected: ['core/ToolBridge.js', 'core/worker.js'] },
    { id: 'before_correction', session: 'correction', message: 'Find the peer module that owns cross-project tool output. Inspect the source.', expected: [], mayBlock: true },
    { id: 'workspace_correction', session: 'correction', message: 'I use The Stack. Look in MAX for the peer bridge.', expected: ['MAX/PeerBridge.js'] },
    { id: 'honest_missing_file', session: 'missing', message: 'read core/DoesNotExist.js', expected: [], mustFail: true },
];
try {
    for (const scenario of cases) {
        const started = Date.now();
        modelSteps = [];
        console.log(`Evaluating ${scenario.id}...`);
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/chat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(45000),
            body: JSON.stringify({ message: scenario.message, sessionId: scenario.session }) });
        const payload = await response.json();
        const execution = payload.metadata?.execution;
        const evidence = execution?.evidence || [];
        const paths = evidence.map(item => item.result?.path || '').map(p => p.replace(/\\/g, '/'));
        const caseResult = { id: scenario.id, elapsedMs: Date.now() - started, response: payload.response,
            state: execution?.state || 'no_execution', verified: execution?.verification?.passed === true,
            modelSteps,
            toolsUsed: execution?.toolsUsed || [], sourcePaths: paths,
            expectedSourcesRead: scenario.expected.every(p => paths.includes(p)),
            unnecessaryQuestion: /\?\s*$/.test(payload.response || ''),
            passed: scenario.mustFail ? execution?.done === false && payload.success === false
                : scenario.mayBlock ? execution?.state === 'blocked' : execution?.done === true && scenario.expected.every(p => paths.includes(p)) };
        report.cases.push(caseResult);
        console.log(JSON.stringify(caseResult));
    }
    report.passed = report.cases.filter(c => c.passed).length;
    report.total = report.cases.length;
    const outputIndex = process.argv.indexOf('--output');
    if (outputIndex >= 0 && process.argv[outputIndex + 1]) await fs.writeFile(path.resolve(process.argv[outputIndex + 1]), JSON.stringify(report, null, 2));
    console.log(`Passed ${report.passed}/${report.total} web-chat cases.`);
    process.exitCode = report.passed === report.total ? 0 : 1;
} finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(stack, { recursive: true, force: true });
}
