import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { phase1Hashes, phase1TestFiles } from './verify-phase1.mjs';
import { inspectRestartResources } from '../core/RuntimeQuiescence.js';
import { standardModelResourceAvailability } from '../core/LargeModelResourceGate.js';
import { PHASE1_VERSION, assertPhase1Verification, phase1ReadinessFailures, assertLocalConversation, contentHash } from '../core/Phase1DeploymentAcceptance.js';

async function request(route, options = {}, timeoutMs = 8000) {
    const response = await fetch(`http://127.0.0.1:3001${route}`, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.json();
    if (!response.ok) throw new Error(`${route}: HTTP ${response.status}: ${body.error || 'request failed'}`);
    return body;
}
async function transactionFor(sessionId) {
    let found;
    const reader = createInterface({ input: createReadStream('SOMA/cognitive-transactions.jsonl'), crlfDelay: Infinity });
    for await (const line of reader) {
        if (!line.includes(sessionId)) continue;
        try { const row = JSON.parse(line); if (row.input?.sessionId === sessionId) found = row; } catch { /* An append may be incomplete. */ }
    }
    return found;
}
async function optionalBytes(file) {
    try { return await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function liveProbeAdmission(local, runtime, availability) {
    const allowed = new Set(['model_resources_busy', 'inference_jobs_pending', 'brain_requests_pending']);
    return local?.version === 1 && runtime?.version === 1 &&
        Array.isArray(local.reasons) && Array.isArray(runtime.reasons) &&
        [...local.reasons, ...runtime.reasons].every(reason => allowed.has(reason)) &&
        (availability?.available === true || availability?.reason === 'inference_resource_busy');
}

async function main() {
    const file = process.argv.find(arg => arg.startsWith('--verification='))?.slice('--verification='.length);
    if (!file) throw new Error('Supply --verification=<passing full Phase 1 receipt>');
    const sessionId = `operator-phase1-live-${Date.now()}`;
    const report = { kind: 'phase1_live_acceptance', version: PHASE1_VERSION, startedAt: new Date().toISOString(),
        sessionId, truth: 'UNCERTAIN', status: 'not_completed', paidCallsRequested: false,
        discordMessageSent: false, trainingRequested: false, autonomousGoalVerified: false };
    const intentPath = path.resolve('data/trading/trading-intent.json');
    const beforeIntent = await optionalBytes(intentPath);
    try {
        const checked = JSON.parse(await fs.readFile(file, 'utf8'));
        assertPhase1Verification(checked, await phase1Hashes(), phase1TestFiles);
        report.stage = 'runtime_readiness';
        const ready = await request('/api/soma/runtime/readiness', {}, 15000);
        const failures = phase1ReadinessFailures(ready);
        if (failures.length) throw new Error(failures.join(', '));
        report.readiness = ready.training;
        const deadline = Date.now() + 90000;
        report.stage = 'inference_admission';
        do {
            try {
                const resources = await inspectRestartResources();
                const live = await request('/api/soma/runtime/readiness', {}, 15000);
                const availability = await standardModelResourceAvailability();
                if (liveProbeAdmission(resources, live.resources, availability) && live.training?.trainer?.busy === false) {
                    report.inferenceAdmission = availability.available ? 'idle' : 'queued_behind_existing_inference';
                    break;
                }
                report.lastResourceState = { local: resources.reasons, runtime: live.resources?.reasons, availability };
            } catch (error) { report.lastResourceError = error.message; }
            if (Date.now() >= deadline) throw new Error('Resources did not become idle; no model probe was started');
            await new Promise(resolve => setTimeout(resolve, 2000));
        } while (true);

        const fixture = 'tests/fixtures/learning-integrity-readonly.txt';
        report.stage = 'read_only_tool_dispatch';
        const expected = await fs.readFile(fixture, 'utf8');
        const tool = await request('/api/tools/execute', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'read_file', args: { path: fixture } }) });
        if (tool.success !== true || tool.result !== expected || await fs.readFile(fixture, 'utf8') !== expected) {
            throw new Error('Read-only tool dispatch did not return the unchanged fixture bytes');
        }
        report.fixture = { tool: 'read_file', path: fixture, sha256: contentHash(expected), toolDispatchVerified: true };

        const started = Date.now();
        report.stage = 'local_conversation';
        const reply = await request('/api/soma/chat', { method: 'POST',
            headers: { 'content-type': 'application/json', 'x-axis-user-id': 'codex-phase1-live-probe' },
            body: JSON.stringify({ message: 'Hello SOMA. Please give me one short greeting.', sessionId, history: [] }) }, 55000);
        report.conversationElapsedMs = Date.now() - started;
        const transaction = await transactionFor(sessionId);
        assertLocalConversation(reply, transaction);
        report.conversation = { message: reply.message, provider: reply.metadata?.provider,
            transactionId: transaction.id, endpoint: transaction.decision.result.endpoint,
            model: transaction.decision.result.model, toolsUsed: transaction.observed?.toolsUsed || [] };
        const health = await request('/api/autonomy/health');
        if (health.ok !== true) throw new Error('Autonomy health checks did not pass');
        report.healthChecks = health.checks;
        assertPhase1Verification(checked, await phase1Hashes(), phase1TestFiles);
        report.truth = 'TRUE'; report.status = 'live_runtime_conversation_and_tool_dispatch_verified'; report.stage = 'complete';
    } catch (error) { report.error = error.message; process.exitCode = 1; }
    const afterIntent = await optionalBytes(intentPath);
    report.tradingIntentUnchanged = beforeIntent === null ? afterIntent === null : afterIntent !== null && beforeIntent.equals(afterIntent);
    if (!report.tradingIntentUnchanged) { report.truth = 'UNCERTAIN'; report.status = 'not_completed'; report.error = 'Trading intent changed during acceptance'; process.exitCode = 1; }
    report.finishedAt = new Date().toISOString();
    const output = path.resolve('data/repair-verification', `${sessionId}.json`);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, report: output }, null, 2));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
