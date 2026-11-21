import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const taskHash = value => digest(JSON.stringify(canonical(value)));
const workerRoot = 'C:/Users/owner/Desktop/MAX';

export function comparisonPayload(payload, revision, previous) {
    if (!revision) return payload;
    if (!/^deepseek-comparison-[a-f0-9-]{36}$/.test(revision.comparisonId || '')
        || previous?.state !== 'proposal_generated' || previous?.revisionOf
        || previous?.result?.backend !== 'deepseek' || taskHash(previous.result) !== revision.proposalHash
        || previous.payloadHash !== taskHash(payload) || !revision.failureSummary || revision.failureSummary.length > 4000) {
        throw new Error('Revision requires an unchanged first proposal and bounded measured review feedback');
    }
    return { ...payload, prompt: `${payload.prompt}\n\nINDEPENDENT COMPATIBILITY REVIEW REJECTED THE PREVIOUS DEEPSEEK PROPOSAL.\n` +
        `Previous proposal (not applied): ${previous.result.text}\nMEASURED REVIEW FAILURES: ${revision.failureSummary}\n` +
        'Revise the previous proposal against the original source snapshots. Preserve previously accepted input types as well as all fixed evaluator behavior. Return the same bounded JSON patch schema. Do not change or weaken tests.' };
}

// This operator-only lane deliberately has no local or SOMA fallback.
export function cloudOnlyLane(brain, beforeCall = async () => {}) {
    let called = false;
    return { async think(prompt, options = {}) {
        if (called) throw new Error('Comparison permits only one provider call');
        if (options.tier !== 'code' || options.allowSomaFallback !== false) throw new Error('Comparison requires independent code inference');
        if (!brain._cloudAllowed() || !brain._validKey(brain._smart.deepseekKey)) throw new Error('Configured DeepSeek access is unavailable');
        if (brain.max.economics.isOverBudget()) throw new Error('Existing cloud budget is exhausted');
        if (!Number.isInteger(options.maxTokens) || options.maxTokens < 1 || options.maxTokens > 6000) throw new Error('Comparison output exceeds its token bound');
        called = true;
        await beforeCall({ prompt, systemPrompt: options.systemPrompt || '', maxTokens: options.maxTokens });
        const answer = await brain._deepseek(prompt, options.systemPrompt || '', options.temperature ?? .7,
            options.maxTokens, brain._smart.deepseekCodeModel, null, null, 120000, options.signal);
        if (answer?.metadata?.backend !== 'deepseek' || !answer?.text?.trim() || answer?.metadata?.finishReason === 'length') throw new Error('DeepSeek returned no independent proposal');
        return answer;
    } };
}

async function runWorker(requestPath) {
    if (path.resolve(process.cwd()).toLowerCase() !== path.resolve(workerRoot).toLowerCase()) throw new Error('Unexpected worker workspace');
    const requestFile = path.resolve(requestPath);
    const allowed = path.resolve('.max/rsi-provider-comparisons') + path.sep;
    if (!requestFile.toLowerCase().startsWith(allowed.toLowerCase())) throw new Error('Comparison request escaped its private directory');
    const request = JSON.parse(await fs.readFile(requestFile, 'utf8'));
    if (!/^[a-f0-9-]{36}$/.test(request.taskId) || !(request.dailyCap >= 0) || request.dailyCap > .5) throw new Error('Invalid comparison bounds');
    const directory = path.dirname(requestFile);
    const resultPath = path.join(directory, 'result.json');
    const existing = await fs.readFile(resultPath, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (existing) { console.log(JSON.stringify({ state: existing.state, reused: true })); return; }
    const lock = await fs.open(path.join(directory, 'started.lock'), 'wx');
    await lock.close();
    const result = { kind: 'operator_provider_comparison', state: 'started', taskId: request.taskId,
        startedAt: new Date().toISOString(), promotionAllowed: false, signedClusterTask: false, providerCalls: 0 };
    let control, economics, brain;
    try {
        const { parse } = await import('dotenv');
        for (const file of ['config/api-keys.env', '.env']) {
            const env = parse(await fs.readFile(file, 'utf8'));
            for (const [key, value] of Object.entries(env)) if (process.env[key] === undefined) process.env[key] = value;
        }
        // Child-process scope only. The running worker and its config are unchanged.
        process.env.MAX_WORKER_ALLOW_CLOUD = 'true';
        const [{ Brain }, { EconomicsEngine }, { ClusterControlPlane }, { ClusterTaskRuntime }] = await Promise.all([
            import('../core/Brain.js'), import('../core/EconomicsEngine.js'),
            import('../core/ClusterControlPlane.js'), import('../core/ClusterTaskRuntime.js')
        ]);
        const task = JSON.parse(await fs.readFile(path.join('.max/cluster-tasks', `${request.taskId}.json`), 'utf8'));
        if (task.status !== 'completed' || task.kind !== 'soma_improvement'
            || taskHash(task.payload) !== request.payloadHash || taskHash(task.receipt?.result) !== request.previousResultHash
            || task.payload.files?.length || task.payload.requestedTier !== 'code') throw new Error('Archived worker request identity changed');
        if (request.revision && !/^deepseek-comparison-[a-f0-9-]{36}$/.test(request.revision.comparisonId || '')) throw new Error('Invalid prior comparison path');
        const previous = request.revision ? JSON.parse(await fs.readFile(path.join('.max/rsi-provider-comparisons',
            request.revision.comparisonId, 'result.json'), 'utf8')) : null;
        const payload = comparisonPayload(task.payload, request.revision, previous);
        result.revisionOf = request.revision?.comparisonId || null;
        result.effectivePayloadHash = taskHash(payload);
        if (request.outputRetryOf) {
            if (!/^deepseek-comparison-[a-f0-9-]{36}$/.test(request.outputRetryOf)) throw new Error('Invalid output retry path');
            const failed = JSON.parse(await fs.readFile(path.join('.max/rsi-provider-comparisons', request.outputRetryOf, 'result.json'), 'utf8'));
            if (failed.state !== 'comparison_failed' || failed.error !== 'DeepSeek returned no independent proposal'
                || failed.outputRetryOf || failed.revisionOf !== result.revisionOf || failed.effectivePayloadHash !== result.effectivePayloadHash) throw new Error('Output retry must retain the exact failed revision request');
            result.outputRetryOf = request.outputRetryOf;
        }
        const health = await fetch('http://127.0.0.1:3100/health', { signal: AbortSignal.timeout(10000) }).then(r => r.json());
        const liveCap = Number(String(health.systems?.budget?.cap).replace('$', ''));
        const configuredCap = Number(process.env.MAX_DAILY_BUDGET ?? .25);
        if (health.status !== 'healthy' || !Number.isFinite(liveCap) || !Number.isFinite(configuredCap)) throw new Error('Worker budget could not be verified');
        control = new ClusterControlPlane({ nodeId: 'machine_b', dbPath: path.resolve('.max/cluster-control.db') });
        economics = new EconomicsEngine({ statsFile: path.join(directory, 'economics.json'),
            dailyBudget: Math.min(liveCap, configuredCap, request.dailyCap) });
        economics.controlPlane = control;
        const max = { clusterRole: 'worker', economics };
        brain = new Brain(max, { localFirst: false, deepseekThinking: request.outputRetryOf ? 'disabled' : undefined });
        result.thinkingMode = request.outputRetryOf ? 'disabled' : 'default';
        result.budgetBefore = economics.getBudgetStatus();
        result.requestedModel = brain._smart.deepseekCodeModel;
        result.payloadHash = request.payloadHash;
        max.agentBrain = cloudOnlyLane(brain, async input => {
            const inputTokens = Math.ceil(JSON.stringify([{ role: 'system', content: input.systemPrompt }, { role: 'user', content: input.prompt }]).length / 4);
            const estimate = economics.estimateCost(brain._smart.deepseekCodeModel, inputTokens, input.maxTokens);
            if (estimate > .02) throw new Error('Single-call comparison estimate exceeds $0.02');
            result.providerCalls = 1;
            result.estimatedMaximumCost = estimate;
            result.inferenceInputHash = taskHash(input);
            await fs.writeFile(resultPath, JSON.stringify(result, null, 2));
        });
        const runtime = new ClusterTaskRuntime(max, { role: 'worker', nodeId: 'machine_b', workerCloudAllowed: true,
            stateDir: path.join(directory, 'unused-task-state') });
        result.result = await runtime._runPayload(payload, AbortSignal.timeout(125000));
        result.state = 'proposal_generated';
    } catch (error) {
        result.state = 'comparison_failed';
        result.error = String(error.message).split(brain?._smart?.deepseekKey || '\0').join('[redacted]');
        process.exitCode = 1;
    } finally {
        result.budgetAfter = economics?.getBudgetStatus();
        result.usage = economics?.dailyUsage;
        result.finishedAt = new Date().toISOString();
        await fs.writeFile(resultPath, JSON.stringify(result, null, 2));
        control?.close();
        console.log(JSON.stringify({ state: result.state, providerCalls: result.providerCalls, error: result.error }));
    }
}

async function runLocal(replayId, reviseId, outputRetryId) {
    if (!/^feedback-replay-[a-f0-9-]{36}$/.test(replayId || '')) throw new Error('Pass the failed independent-worker replay ID');
    const root = process.cwd();
    const [{ MaxAgentBridge }, { IsolatedCandidateRunner }, { SelfModificationGovernance }, { SelfRepairCandidate },
        { CAPABILITY_TRIALS }, { summarizeTestFailure }, { runSomaRepairJob }] = await Promise.all([
        import('../core/MaxAgentBridge.js'), import('../core/IsolatedCandidateRunner.js'),
        import('../core/SelfModificationGovernance.js'), import('../core/SelfRepairCandidate.js'),
        import('../core/CapabilityTrialRegistry.js'), import('../core/TestFailureSummary.js'),
        import(pathToFileURL(path.resolve('../MAX/core/SomaRepairJob.js')))
    ]);
    const previous = JSON.parse(await fs.readFile(path.join('data/self-evolution/feedback-replays', replayId, 'receipt.json'), 'utf8'));
    const attempt = previous.attempts?.at(-1);
    if (previous.state !== 'feedback_replay_failed' || !previous.sourceUnchanged || !previous.evaluatorUnchanged
        || attempt?.maxProvider !== 'ollama' || attempt?.maxCluster?.workerId !== 'machine_b') throw new Error('Comparison requires a verified failed independent local-model replay');
    const ledger = JSON.parse(await fs.readFile('data/self-evolution/research/ledger.json', 'utf8'));
    const plan = ledger.plans.find(item => item.id === previous.failedPlanId);
    if (!plan || plan.sourceHash !== previous.sourceHash || plan.suiteFingerprint !== previous.suiteFingerprint) throw new Error('Archived plan changed');
    const testFiles = [...CAPABILITY_TRIALS.research.tests, ...CAPABILITY_TRIALS.research.holdoutTests];
    const sourceHash = async () => digest(await fs.readFile(plan.file));
    const suiteHash = async () => digest(JSON.stringify(await Promise.all(testFiles.map(async file => [file, digest(await fs.readFile(file))]))));
    if (await sourceHash() !== plan.sourceHash || await suiteHash() !== plan.suiteFingerprint) throw new Error('Source or fixed evaluator changed');
    const runner = new IsolatedCandidateRunner({ root });
    if (!await runner.dockerAvailable()) throw new Error('Docker isolation unavailable');
    const id = `deepseek-comparison-${crypto.randomUUID()}`;
    const directory = path.join('data/self-evolution/provider-comparisons', id);
    await fs.mkdir(directory, { recursive: true });
    const receipt = { id, kind: 'operator_provider_comparison', state: 'running', previousReplay: replayId,
        source: plan.file, sourceHash: plan.sourceHash, suiteFingerprint: plan.suiteFingerprint, testFiles,
        startedAt: new Date().toISOString(), published: false, productionLedgerChanged: false, productionRouteChanged: false };
    let candidate;
    try {
        console.log('Measuring the unchanged baseline in Docker.');
        try {
            await runner.run({ worktree: root, files: [], contract: { requiresContainer: true, testFiles } });
            throw new Error('Baseline already passes');
        } catch (error) {
            const failures = String(error.stdout || '').match(/not ok\s+\d+/g);
            if (!failures) throw error;
            receipt.baseline = { failedTests: failures.length, evidenceHash: digest(error.stdout) };
        }
        const bridge = new MaxAgentBridge({ maxUrl: 'http://192.0.2.250:3100', fallbackUrl: 'http://192.0.2.250:3100' });
        const status = await bridge.getClusterStatus();
        if (status.nodeId !== 'machine_b' || status.role !== 'worker' || !status.cloudAllowed || status.running) throw new Error('Expected cloud-enabled idle worker unavailable');
        const taskRead = await bridge._tool('file', 'read', { filePath: `${workerRoot}/.max/cluster-tasks/${attempt.maxCluster.taskId}.json`, maxLines: 5000 });
        if (taskRead.truncated) throw new Error('Archived task was truncated');
        const task = JSON.parse(taskRead.content);
        if (task.id !== attempt.maxCluster.taskId || task.receipt?.workerId !== 'machine_b'
            || taskHash(task.receipt?.result) !== attempt.maxCluster.resultHash) throw new Error('Previous task provenance changed');
        const health = await bridge._fetch('GET', '/health');
        const dailyCap = Number(String(health.systems?.budget?.cap).replace('$', ''));
        const request = { taskId: task.id, payloadHash: taskHash(task.payload), previousResultHash: attempt.maxCluster.resultHash,
            dailyCap: Math.min(dailyCap, .5) };
        if (reviseId) {
            if (!/^deepseek-comparison-[a-f0-9-]{36}$/.test(reviseId)) throw new Error('Invalid prior comparison ID');
            const priorDirectory = path.join('data/self-evolution/provider-comparisons', reviseId);
            const prior = JSON.parse(await fs.readFile(path.join(priorDirectory, 'receipt.json'), 'utf8'));
            const review = JSON.parse(await fs.readFile(path.join(priorDirectory, 'compatibility-review.json'), 'utf8'));
            if (prior.previousReplay !== replayId || prior.state !== 'comparison_passed' || prior.revisionOf
                || review.state !== 'compatibility_rejected' || review.comparisonId !== reviseId) throw new Error('Only one measured compatibility revision is permitted');
            request.revision = { comparisonId: reviseId, proposalHash: taskHash(prior.worker.result), failureSummary: review.failureSummary };
            comparisonPayload(task.payload, request.revision, prior.worker);
            receipt.revisionOf = reviseId;
        }
        if (outputRetryId) {
            if (!/^deepseek-comparison-[a-f0-9-]{36}$/.test(outputRetryId) || !reviseId) throw new Error('Invalid output retry identity');
            const failed = JSON.parse(await fs.readFile(path.join('data/self-evolution/provider-comparisons', outputRetryId, 'receipt.json'), 'utf8'));
            if (failed.previousReplay !== replayId || failed.revisionOf !== reviseId || failed.outputRetryOf
                || failed.state !== 'comparison_failed' || failed.error !== 'DeepSeek returned no independent proposal') throw new Error('Only one no-output retry is permitted');
            request.outputRetryOf = outputRetryId;
            receipt.outputRetryOf = outputRetryId;
        }
        await fs.writeFile(path.join(directory, 'request.json'), JSON.stringify(request, null, 2));
        const script = await fs.readFile(process.argv[1], 'utf8');
        const scriptName = `rsi-deepseek-comparison-${digest(script).slice(0, 12)}.mjs`;
        const remoteDirectory = `${workerRoot}/.max/rsi-provider-comparisons/${id}`;
        receipt.workerDirectory = remoteDirectory;
        await bridge._tool('file', 'write', { filePath: `${workerRoot}/scripts/${scriptName}`, content: script });
        await bridge._tool('file', 'write', { filePath: `${remoteDirectory}/request.json`, content: JSON.stringify(request, null, 2) });
        console.log('Running one strict DeepSeek call on Machine B; no fallback or service restart.');
        const shell = await bridge._fetch('POST', '/api/tools/shell/run', {
            command: `node scripts/${scriptName} --worker .max/rsi-provider-comparisons/${id}/request.json`, timeoutMs: 145000
        }, 155000);
        receipt.workerExitCode = shell.code;
        const read = await bridge._tool('file', 'read', { filePath: `${remoteDirectory}/result.json`, maxLines: 5000 });
        if (read.truncated) throw new Error('Worker comparison result was truncated');
        receipt.worker = JSON.parse(read.content);
        if (receipt.worker.state !== 'proposal_generated' || receipt.worker.result?.backend !== 'deepseek'
            || receipt.worker.providerCalls !== 1 || receipt.worker.payloadHash !== request.payloadHash) throw new Error(receipt.worker.error || 'No independent DeepSeek proposal');
        const coordinator = new MaxAgentBridge({ maxUrl: 'http://127.0.0.1:3100', fallbackUrl: 'http://127.0.0.1:3100' });
        const goal = await coordinator.getGoal(attempt.jobId);
        if (goal.repairContract?.sourceGoalId !== attempt.maxCluster.sourceGoalId) throw new Error('Original coordinator goal identity changed');
        // Reuse the normal parser and exact-span checks, not a new patch parser.
        const proposal = await runSomaRepairJob({ agentBrain: { think: async () => receipt.worker.result } },
            { ...goal, repairContract: { ...goal.repairContract, proposalRoute: 'local' } });
        receipt.patch = proposal.patch;
        console.log('Validating the unedited model proposal against the fixed suite in Docker.');
        candidate = await SelfRepairCandidate.create(new SelfModificationGovernance({ root, system: {} }), proposal.patch,
            { testFiles, requiresContainer: true, risk: 'medium' });
        if (candidate.validation?.mode !== 'container' || !candidate.validation.networkIsolated) throw new Error('Missing isolated validation');
        receipt.validation = candidate.validation;
        receipt.candidateHashes = candidate.hashes;
        receipt.state = 'comparison_passed';
        receipt.comparison = { baselineFailedTests: receipt.baseline.failedTests, candidateFailedTests: 0 };
    } catch (error) {
        receipt.state = 'comparison_failed';
        receipt.error = summarizeTestFailure(`${error.message}\n${error.stdout || ''}\n${error.stderr || ''}`, 3000);
        process.exitCode = 1;
    } finally {
        await candidate?.close();
        receipt.sourceUnchanged = await sourceHash() === plan.sourceHash;
        receipt.evaluatorUnchanged = await suiteHash() === plan.suiteFingerprint;
        if (!receipt.sourceUnchanged || !receipt.evaluatorUnchanged) { receipt.state = 'boundary_changed'; process.exitCode = 1; }
        receipt.finishedAt = new Date().toISOString();
        const target = path.join(directory, 'receipt.json');
        await fs.writeFile(target, JSON.stringify(receipt, null, 2));
        console.log(JSON.stringify({ state: receipt.state, receipt: target, comparison: receipt.comparison,
            sourceUnchanged: receipt.sourceUnchanged, evaluatorUnchanged: receipt.evaluatorUnchanged, error: receipt.error }, null, 2));
    }
}

const main = process.argv[2] === '--worker' ? () => runWorker(process.argv[3])
    : path.basename(process.argv[1] || '') === 'compare-rsi-deepseek.mjs' ? () => runLocal(process.argv[2], process.argv[3], process.argv[4]) : null;
if (main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
