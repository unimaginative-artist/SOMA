import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ExecutionJobStore } from './ExecutionJobStore.js';
import { reaProjectDigest } from './ReaProjectRunner.js';
import { attemptReaPatch } from './ReaPatchLane.js';
import { ReverseEngineeringArbiter } from '../arbiters/ReverseEngineeringArbiter.js';

const ROOT = process.cwd();
const PROJECTS = path.join(ROOT, 'workspace', 'projects');
const SOURCE_EXT = /\.(?:js|cjs|mjs|jsx|ts|tsx|json|html|css|md)$/i;
const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.env', 'data']);
const slash = value => String(value).replace(/\\/g, '/');

export function isReaChatRequest(message = '') {
    return /\b(?:reverse[ -]?engineer|use\s+rea\b|rea\s+(?:inspect|analy[sz]e)|inspect\s+(?:this|the|an?)\s+(?:app|asar|binary|assembly|capture))\b/i.test(String(message));
}

export function extractReaTarget(message = '') {
    const text = String(message);
    const quoted = text.match(/["'`]([A-Za-z]:[\\/][^"'`]+|\.{0,2}[\\/][^"'`]+)["'`]/);
    if (quoted) return quoted[1].trim();
    const absolute = text.match(/(?:^|\s)([A-Za-z]:[\\/][^\r\n]+?)(?=\s+(?:and|then|please|with|using|so\s+that)\b|[.!?]\s*$|$)/i);
    return absolute?.[1]?.trim().replace(/[.!?]+$/, '') || null;
}

async function resolveTarget(message, explicitPath) {
    const selected = explicitPath || extractReaTarget(message);
    if (selected) return fs.realpath(path.resolve(ROOT, selected)).catch(() => null);
    const name = String(message).replace(/^.*?\b(?:reverse[ -]?engineer|use\s+rea\b)\s*/i, '')
        .replace(/\b(?:please|for\s+me|and\s+fix\s+it|and\s+test\s+it)\b.*$/i, '').trim();
    if (!name || name.length > 80 || /[\\/:*?"<>|]/.test(name)) return null;
    const candidates = [];
    for (const base of [PROJECTS, path.join(ROOT, 'data', 'rea_targets')]) {
        const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (entry.name.toLowerCase() === name.toLowerCase()) candidates.push(path.join(base, entry.name));
        }
    }
    return candidates.length === 1 ? fs.realpath(candidates[0]).catch(() => null) : null;
}

async function stageSource(target, projectDir) {
    await fs.mkdir(projectDir, { recursive: true });
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) return { copiedFiles: 0, bytes: 0 };
    let copiedFiles = 0, bytes = 0;
    const pending = [{ source: target, relative: '' }];
    while (pending.length) {
        const { source, relative } = pending.shift();
        for (const entry of await fs.readdir(source, { withFileTypes: true })) {
            if (SKIP.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
            const nextRel = path.join(relative, entry.name);
            const nextSource = path.join(source, entry.name);
            if (entry.isDirectory()) { pending.push({ source: nextSource, relative: nextRel }); continue; }
            if (!entry.isFile() || !SOURCE_EXT.test(entry.name)) continue;
            const info = await fs.stat(nextSource);
            if (info.size > 256 * 1024) continue;
            if (copiedFiles >= 500 || bytes + info.size > 16 * 1024 * 1024) {
                throw new Error('REA source staging limit reached (500 files / 16 MiB); narrow the target');
            }
            const destination = path.join(projectDir, nextRel);
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.copyFile(nextSource, destination);
            copiedFiles++;
            bytes += info.size;
        }
    }
    return { copiedFiles, bytes };
}

async function sourceHashes(projectDir) {
    const hashes = new Map();
    const pending = [projectDir];
    while (pending.length) {
        const dir = pending.pop();
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { pending.push(full); continue; }
            if (!entry.isFile() || !/\.(?:js|cjs|mjs|jsx|ts|tsx|html|css)$/i.test(entry.name)) continue;
            hashes.set(path.relative(projectDir, full), crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex'));
        }
    }
    return hashes;
}

function inspectionMethod(target) {
    const ext = path.extname(target).toLowerCase();
    if (['.har', '.saz', '.qlog'].includes(ext)) return ['inspectNetworkCapture', { capturePath: target }];
    if (['.dll', '.exe'].includes(ext)) return ['inspectManagedArtifact', { assemblyPath: target }, ['inspectBinary', { binaryPath: target }]];
    if (['.so', '.dylib', '.node', '.bin'].includes(ext)) return ['inspectBinary', { binaryPath: target }];
    if (ext === '.asar' || !ext) return ['analyzeApplication', { targetPath: target }];
    return null;
}

export async function startReaChatJob({ system, message, targetPath, store = null, defer = setImmediate, projectsRoot = PROJECTS } = {}) {
    if (!isReaChatRequest(message)) return null;
    const target = await resolveTarget(message, targetPath);
    if (!target) return { needsTarget: true, response: 'Give me the local app directory, ASAR, .NET assembly, or saved capture path to inspect. I could not identify one unambiguously.' };
    const stats = await fs.stat(target);
    const method = stats.isDirectory() ? ['analyzeApplication', { targetPath: target }] : inspectionMethod(target);
    if (!method) return { unsupported: true, response: 'REA cannot inspect this artifact type through the configured local workflow.' };
    let arbiter = system?.reverseEngineeringArbiter;
    if (!arbiter) {
        arbiter = new ReverseEngineeringArbiter({ system });
        await arbiter.initialize();
        if (arbiter.ready && system) system.reverseEngineeringArbiter = arbiter;
    } else if (!arbiter.ready && typeof arbiter.initialize === 'function') {
        await arbiter.initialize();
    }
    if (!arbiter?.ready || typeof arbiter[method[0]] !== 'function') return { unavailable: true, response: 'REA CLI is not ready; no inspection was started.' };
    const executor = system?.agenticExecutor;
    if (!executor?.execute) return { unavailable: true, response: 'The governed executor is unavailable; no inspection was started.' };
    const jobStore = store || system.executionJobStore || (system.executionJobStore = new ExecutionJobStore());
    const jobId = `rea-chat-${crypto.randomUUID()}`;
    const projectDir = path.join(projectsRoot, jobId);
    jobStore.createJob({ jobId, task: message, mode: 'modify', source: 'command_bridge_rea', metadata: { targetPath: target, projectDir } });
    defer(() => runReaChatJob({ system, jobStore, jobId, message, target, projectDir, method }).catch(error => {
        jobStore.updateJob(jobId, { status: 'failed', stopReason: 'workflow_exception', errors: [error.message], summary: error.message });
    }));
    return { jobId, status: 'queued', response: `REA job ${jobId} queued for ${target}. I will report completion only after its saved evidence and execution checks are verified.` };
}

export async function runReaChatJob({ system, jobStore, jobId, message, target, projectDir, method, patchLane = attemptReaPatch }) {
    jobStore.updateJob(jobId, { status: 'running' });
    const heartbeat = setInterval(() => {
        try { jobStore.touchHeartbeat(jobId); } catch { /* terminal status wins */ }
    }, 10000);
    heartbeat.unref?.();
    try {
        let rea = await system.reverseEngineeringArbiter[method[0]](method[1]);
        if (!rea?.success && method[2] && typeof system.reverseEngineeringArbiter[method[2][0]] === 'function') {
            rea = await system.reverseEngineeringArbiter[method[2][0]](method[2][1]);
        }
        if (!rea?.success || !rea.evidenceId || !rea.evidencePath) throw new Error(rea?.error || 'REA returned no evidence');
        const persisted = JSON.parse(await fs.readFile(rea.evidencePath, 'utf8'));
        if (persisted.evidence_id !== rea.evidenceId) throw new Error('REA evidence ID does not match its persisted receipt');
        jobStore.appendEvent(jobId, { type: 'rea_evidence_saved', evidenceId: rea.evidenceId, evidencePath: rea.evidencePath });
        const staged = await stageSource(target, projectDir);
        const before = await sourceHashes(projectDir);
        const sourceFiles = [...before.keys()].sort();
        const mainSource = sourceFiles.find(file => !/\.(?:test|spec)\.(?:js|cjs|mjs)$/i.test(file));
        const existingTest = sourceFiles.find(file => /\.(?:test|spec)\.(?:js|cjs|mjs)$/i.test(file));
        const wantsEdit = /\b(?:fix|edit|patch|modify|improve|repair|change|implement)\b/i.test(message);
        if (!wantsEdit) {
            const normalized = persisted.normalized_result || {};
            const report = `# REA inspection\n\nEvidence: ${rea.evidenceId}\nTarget: ${target}\n\n` +
                `Summary: ${JSON.stringify(normalized.summary || {}).slice(0, 5000)}\n\n` +
                `Statistics: ${JSON.stringify(normalized.statistics || {}).slice(0, 2500)}\n\n` +
                `Limitations: ${JSON.stringify(normalized.limitations || []).slice(0, 2500)}\n`;
            const analysisPath = path.join(projectDir, 'analysis.md');
            await fs.writeFile(analysisPath, report, 'utf8');
            const summary = `REA inspected ${path.basename(target)} and saved evidence ${rea.evidenceId}. Analysis: ${slash(analysisPath)}. No source was edited or executed.`;
            jobStore.updateJob(jobId, { status: 'completed', stopReason: 'rea_inspection_verified', summary,
                result: summary, evidence: [{ type: 'rea', evidenceId: rea.evidenceId, evidencePath: rea.evidencePath }],
                toolsUsed: ['rea'], verification: { passed: true, changedFiles: [], isolatedRuns: [] } });
            system.ws?.broadcast?.('soma_proactive', { message: `${summary} Job: ${jobId}`, jobId, status: 'completed' });
            return jobStore.getJob(jobId);
        }
        let patchAttempt = null;
        if (wantsEdit) {
            patchAttempt = await patchLane({ system, message, evidence: persisted, projectDir, sourceFiles: before })
                .catch(error => ({ completed: false, reason: `patch_lane_error: ${error.message}` }));
            jobStore.appendEvent(jobId, { type: 'bounded_patch_attempt', completed: patchAttempt.completed,
                reason: patchAttempt.reason || null, baselineReceiptId: patchAttempt.baseline?.receiptId || null,
                candidateReceiptId: patchAttempt.candidate?.receiptId || null });
            if (patchAttempt.completed) {
                const candidate = JSON.parse(await fs.readFile(patchAttempt.candidate.evidencePath, 'utf8'));
                const baseline = JSON.parse(await fs.readFile(patchAttempt.baseline.evidencePath, 'utf8'));
                const digest = await reaProjectDigest(projectDir);
                if (candidate.passed && !baseline.passed && candidate.isolation === 'docker'
                    && candidate.network === 'none' && candidate.projectDir === projectDir && candidate.sourceDigest === digest
                    && patchAttempt.changedFiles.length > 0) {
                    const evidence = [{ type: 'rea', evidenceId: rea.evidenceId, evidencePath: rea.evidencePath },
                        { type: 'baseline', receiptId: baseline.receiptId, evidencePath: patchAttempt.baseline.evidencePath },
                        { type: 'isolated_run', receiptId: candidate.receiptId, evidencePath: patchAttempt.candidate.evidencePath }];
                    const summary = `REA evidence ${rea.evidenceId} verified. ${patchAttempt.changedFiles.length} staged source file(s) changed; the failing baseline test now passes in Docker.`;
                    jobStore.updateJob(jobId, { status: 'completed', stopReason: 'rea_patch_docker_verified', summary,
                        result: summary, evidence, toolsUsed: ['rea', 'structured_patch', 'run_isolated_project'],
                        verification: { passed: true, changedFiles: patchAttempt.changedFiles, isolatedRuns: [candidate.receiptId] } });
                    system.ws?.broadcast?.('soma_proactive', { message: `${summary} Job: ${jobId}`, jobId, status: 'completed' });
                    return jobStore.getJob(jobId);
                }
                patchAttempt = { ...patchAttempt, completed: false, reason: 'patch_receipt_verification_failed' };
            }
            if (patchAttempt.baseline && !patchAttempt.baseline.passed
                && /^(?:patch_proposal_unusable|patch_proposal_contract_failed|patch_scope_or_hash_failed|candidate_test_failed|patch_receipt_verification_failed)/.test(patchAttempt.reason || '')) {
                const summary = `REA evidence ${rea.evidenceId} saved. The staged app's baseline test failed; the bounded repair stopped: ${patchAttempt.reason}.`;
                const evidence = [{ type: 'rea', evidenceId: rea.evidenceId, evidencePath: rea.evidencePath },
                    ...(patchAttempt.baseline.evidencePath ? [{ type: 'baseline', receiptId: patchAttempt.baseline.receiptId,
                        evidencePath: patchAttempt.baseline.evidencePath }] : []),
                    ...(patchAttempt.candidate?.evidencePath ? [{ type: 'candidate', receiptId: patchAttempt.candidate.receiptId,
                        evidencePath: patchAttempt.candidate.evidencePath }] : [])];
                jobStore.updateJob(jobId, { status: 'blocked', stopReason: 'bounded_patch_rejected', summary,
                    result: summary, evidence, toolsUsed: ['rea', 'structured_patch', 'run_isolated_project'],
                    verification: { passed: false, changedFiles: [], isolatedRuns: [] }, errors: [patchAttempt.reason] });
                system.ws?.broadcast?.('soma_proactive', { message: `${summary} Job: ${jobId}`, jobId, status: 'blocked' });
                return jobStore.getJob(jobId);
            }
        }
        const goal = {
            id: jobId, title: `Repair staged ${path.basename(target)}`, description:
                `User request: ${message}\nREA evidence: ${rea.evidenceId} at ${slash(rea.evidencePath)}. ` +
                `Working copy: ${slash(projectDir)} (${staged.copiedFiles} source files). ` +
                `The original target is already inspected and must not be opened or edited. ` +
                `The first source and test have been read for you. Write an evidence-backed analysis to ${slash(path.join(projectDir, 'analysis.md'))}. ` +
                `Decide whether a specific improvement is justified. ${wantsEdit ? 'The user requested an edit; implement it in the working copy.' : 'If no justified edit exists, report that and stop after analysis.'} ` +
                `For every code edit, use or create an explicit JavaScript *.test.* file and run it with run_isolated_project. ` +
                (patchAttempt?.reason ? `The bounded patch attempt stopped: ${patchAttempt.reason}. Try a different repair. ` : '') +
                `Do not execute the original target or write outside the working copy. Do not claim success from text alone.`,
            source: 'command_bridge_rea', category: 'software_engineering', priority: 90,
            metadata: { jobManaged: true, executionMode: 'active', isInteractiveSession: true, targetDir: slash(projectDir),
                expectedArtifact: slash(path.join(projectDir, 'analysis.md')),
                workflow: { enforce: true, toolPlan: [
                    { tool: 'read_file', args: { path: slash(rea.evidencePath), startLine: 1, endLine: 100 } },
                    { tool: 'list_files', args: { directory: slash(projectDir) } },
                    ...(mainSource ? [{ tool: 'read_file', args: { path: slash(path.join(projectDir, mainSource)), startLine: 1, endLine: 100 } }] : []),
                    ...(existingTest ? [{ tool: 'read_file', args: { path: slash(path.join(projectDir, existingTest)), startLine: 1, endLine: 100 } }] : [])
                ] },
                goalContract: { strict: true, evidenceProfile: 'research', evidenceRequired: ['summary', 'artifact'],
                    allowedTools: ['read_file', 'list_files', 'write_file', 'verify_syntax', 'run_isolated_project', 'save_progress'],
                    allowedWritePaths: [`${slash(projectDir)}/**`] } }
        };
        const execution = await system.agenticExecutor.execute(goal);
        const after = await sourceHashes(projectDir);
        const changedFiles = [...after].filter(([file, hash]) => before.get(file) !== hash && !/\.(?:test|spec)\.(?:js|cjs|mjs)$/i.test(file)).map(([file]) => file);
        const currentDigest = await reaProjectDigest(projectDir);
        const observations = execution?.observations || [];
        const runReceipts = observations.filter(item => item.tool === 'run_isolated_project' && item.result?.passed && item.result?.evidencePath);
        const verifiedRuns = [];
        for (const item of runReceipts) {
            const receipt = await fs.readFile(item.result.evidencePath, 'utf8').then(JSON.parse).catch(() => null);
            if (receipt?.passed && receipt.isolation === 'docker' && receipt.network === 'none'
                && receipt.projectDir === projectDir && receipt.sourceDigest === currentDigest) {
                verifiedRuns.push({ receiptId: receipt.receiptId, evidencePath: item.result.evidencePath });
            }
        }
        const analysisPath = path.join(projectDir, 'analysis.md');
        const analysis = await fs.readFile(analysisPath, 'utf8').catch(() => '');
        const passed = execution?.success === true && analysis.trim().length > 20
            && (!wantsEdit || changedFiles.length > 0) && (!changedFiles.length || verifiedRuns.length > 0);
        const status = passed ? 'completed' : execution?.state === 'blocked' ? 'blocked' : 'failed';
        const stopReason = passed ? 'rea_and_execution_verified'
            : !analysis.trim() ? 'analysis_receipt_missing'
                : wantsEdit && !changedFiles.length ? 'requested_edit_missing'
                    : changedFiles.length && !verifiedRuns.length ? 'isolated_execution_missing_or_failed'
                        : execution?.stopReason || 'executor_unverified';
        const evidence = [{ type: 'rea', evidenceId: rea.evidenceId, evidencePath: rea.evidencePath }, ...verifiedRuns.map(item => ({ type: 'isolated_run', ...item }))];
        const summary = passed ? `REA evidence ${rea.evidenceId} verified. ${changedFiles.length} changed source files; ${verifiedRuns.length} isolated test runs passed.`
            : `REA evidence ${rea.evidenceId} saved, but the job is ${status}: ${stopReason}.`;
        jobStore.updateJob(jobId, { status, stopReason, summary, result: summary, evidence,
            toolsUsed: ['rea', ...(execution?.toolsUsed || [])], verification: { passed, changedFiles, isolatedRuns: verifiedRuns },
            toolResults: observations.slice(-20).map(item => ({ step: item.step, tool: item.tool || null,
                success: item.outcome?.ok !== false && !item._formatError && !item.result?.error,
                error: item.result?.error || (item._formatError ? item.thought : null) })),
            errors: passed ? [] : [stopReason, ...(patchAttempt?.reason ? [patchAttempt.reason] : []), ...(execution?.errors || []).slice(-5)] });
        system.ws?.broadcast?.('soma_proactive', { message: `${summary} Job: ${jobId}`, jobId, status });
        return jobStore.getJob(jobId);
    } catch (error) {
        jobStore.updateJob(jobId, { status: 'failed', stopReason: 'rea_or_staging_failed', summary: error.message, errors: [error.message] });
        system.ws?.broadcast?.('soma_proactive', { message: `REA job ${jobId} failed: ${error.message}`, jobId, status: 'failed' });
        return jobStore.getJob(jobId);
    } finally {
        clearInterval(heartbeat);
    }
}
