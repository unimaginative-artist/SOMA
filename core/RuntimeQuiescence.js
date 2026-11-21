import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import resourceLocks from './training/GpuTrainingLock.cjs';
import inferenceScheduler from '../server/core/InferenceScheduler.js';
import { acquireLargeModelLease, releaseLargeModelLease } from './LargeModelResourceGate.js';
import { PHASE1_VERSION } from './Phase1DeploymentAcceptance.js';

const execFileAsync = promisify(execFile);
const TRAINER = /(?:^|[\\/\s"'])(?:train_style_lora|train-soma-llama|train_lobe|train_dpo|finetune_gemma3|export_lobe_gguf)\.py(?:\s|["']|$)/i;

export function isTrainingCommand(command) { return TRAINER.test(String(command || '')); }

export async function listTrainingProcesses() {
    if (process.platform === 'win32') {
        const script = "$ErrorActionPreference = 'Stop'\n@(Get-CimInstance Win32_Process -Filter \"Name='python.exe' OR Name='pythonw.exe'\" | Select-Object -ExpandProperty CommandLine) | ConvertTo-Json -Compress";
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 5000 });
        const rows = stdout.trim() ? JSON.parse(stdout) : [];
        const commands = Array.isArray(rows) ? rows : [rows];
        if (commands.some(command => typeof command !== 'string' || !command.trim())) throw new Error('Training process identity unavailable');
        return commands.filter(isTrainingCommand);
    }
    const { stdout } = await execFileAsync('ps', ['-eo', 'args='], { timeout: 3000 });
    return stdout.split(/\r?\n/).filter(isTrainingCommand);
}

export async function inspectRestartResources({ system = {}, inspectProcesses = listTrainingProcesses, ownedLease = null } = {}) {
    const reasons = [];
    try {
        if (resourceLocks.gpuTrainingLock.isLocked(ownedLease)) reasons.push('model_resources_busy');
        if (system.ollamaAutoTrainer?.currentJob) reasons.push('training_job_active');
        if (system.quadBrain?.getStatus?.()?.bridge?.pendingCalls > 0) reasons.push('brain_requests_pending');
        if (Object.values(inferenceScheduler.getStatus().resources).some(resource => resource.active.length || resource.queued.length)) {
            reasons.push('inference_jobs_pending');
        }
        if (system.discordArbiter?.conversationJobs?.pending?.().length > 0) reasons.push('discord_conversations_pending');
        if ((await inspectProcesses()).length) reasons.push('training_process_active');
    } catch { reasons.push('resource_inspection_unavailable'); }
    return { version: 1, checkedAt: Date.now(), safe: reasons.length === 0, reasons };
}

const restartLeases = new Map();
const restartResponses = new WeakMap();
let exitHookInstalled = false;

export function releaseRestartBarrier(lease) {
    if (!lease) return false;
    restartLeases.delete(lease.token);
    return new resourceLocks.GpuTrainingLock().release(lease);
}

export async function withRestartBarrier(operation, { system = {}, inspectResources = inspectRestartResources, retain = false } = {}) {
    const idle = await inspectResources({ system });
    if (idle.safe !== true) throw new Error(`Deployment waits for resources: ${idle.reasons?.join(', ') || 'unknown'}`);
    const lease = await acquireLargeModelLease({ owner: 'SOMA restart barrier', kind: 'restart' });
    let retained = false;
    try {
        const checked = await inspectResources({ system, ownedLease: lease });
        if (checked.safe !== true) throw new Error(`Deployment admission changed: ${checked.reasons?.join(', ') || 'unknown'}`);
        const value = await operation();
        if (retain) {
            restartLeases.set(lease.token, lease);
            retained = true;
            if (!exitHookInstalled) {
                process.once('exit', () => {
                    for (const held of restartLeases.values()) {
                        try { releaseRestartBarrier(held); } catch { /* Dead-process recovery remains available. */ }
                    }
                });
                exitHookInstalled = true;
            }
        }
        return { value, lease };
    } finally {
        if (!retained) await releaseLargeModelLease(lease);
    }
}

export async function guardedSupervisorRestart(url, options, { fetchImpl = fetch, ...dependencies } = {}) {
    const result = await withRestartBarrier(async () => {
        const response = await fetchImpl(url, options);
        if (!response.ok) throw new Error(`Supervisor restart failed: HTTP ${response.status}`);
        return response;
    }, { ...dependencies, retain: true });
    restartResponses.set(result.value, result.lease);
    return result.value;
}

export function completeSupervisorRestart(response) {
    const lease = restartResponses.get(response);
    restartResponses.delete(response);
    return releaseRestartBarrier(lease);
}

export function trainingRuntimeReadiness(system) {
    const trainer = system.ollamaAutoTrainer;
    const reviewerReady = typeof system.nemesis?.evaluateLobeCandidate === 'function';
    return { version: PHASE1_VERSION,
        identitiesDistinct: Boolean(trainer && system.distillationArbiter && system.localModelManager)
            && new Set([trainer, system.distillationArbiter, system.localModelManager]).size === 3,
        trainer: { constructed: Boolean(trainer), name: trainer?.name || null,
            aliasConsistent: Boolean(trainer) && trainer === system.ollamaTrainer,
            monitoring: Boolean(trainer?.monitoringInterval), busy: Boolean(trainer?.currentJob),
            reviewerReady, promotionReady: Boolean(trainer) && reviewerReady && trainer._nemesis === system.nemesis },
        distillation: { constructed: Boolean(system.distillationArbiter), name: system.distillationArbiter?.name || null },
        modelManager: { constructed: Boolean(system.localModelManager), name: system.localModelManager?.name || null },
        invoked: 'not_measured_here', independentlyVerified: false };
}

export function memoryRuntimeReadiness(system) {
    const memory = system.mnemonicArbiter;
    return {
        version: memory?.startupPolicyVersion || null,
        lightweightRequested: memory?.config?.skipEmbedder === true,
        embedderLoaded: Boolean(memory?.embedder),
        rerankerLoaded: Boolean(memory?.reranker),
        coldStorageOnline: memory?.db?.open === true
    };
}
