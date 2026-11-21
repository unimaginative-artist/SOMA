/**
 * AutonomousTrainingOrchestrator.js
 * 
 * Closed-loop training orchestrator for SOMA.
 * Converts verified execution traces into high-quality supervised instruction sets
 * and DPO (Direct Preference Optimization) contrastive pairs.
 * 
 * Manages background LoRA training on the RTX 5070 using GpuTrainingLock.
 */

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { gpuTrainingLock } from './GpuTrainingLock.js';

export class AutonomousTrainingOrchestrator {
  constructor(opts = {}) {
    this.name = 'AutonomousTrainingOrchestrator';
    this.logger = opts.logger || console;
    this.system = opts.system || null;

    this.minBatchSize = opts.minBatchSize || 20; // Minimum samples to trigger training
    this.dataDir = opts.dataDir || path.join(process.cwd(), 'data', 'distillation');
    this.experienceFile = path.join(this.dataDir, 'system1_experience.jsonl');
    this.dpoDir = opts.dpoDir || path.join(process.cwd(), 'SOMA', 'training-data', 'dpo');
    this.sftBufferPath = path.join(this.dataDir, 'sft_curated_buffer.jsonl');
  }

  /**
   * Process pending experience records and synthesize training datasets.
   */
  async processExperiences() {
    if (!fs.existsSync(this.experienceFile)) {
      return { processedCount: 0, sftCount: 0, dpoCount: 0 };
    }

    let lines = [];
    try {
      const raw = fs.readFileSync(this.experienceFile, 'utf8');
      lines = raw.split('\n').filter(Boolean);
    } catch (e) {
      this.logger.warn(`[${this.name}] Failed to read experience file: ${e.message}`);
      return { processedCount: 0, sftCount: 0, dpoCount: 0 };
    }

    if (lines.length === 0) return { processedCount: 0, sftCount: 0, dpoCount: 0 };

    const validExperiences = [];
    for (const line of lines) {
      try {
        validExperiences.push(JSON.parse(line));
      } catch {}
    }

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.dpoDir, { recursive: true });

    let sftCount = 0;
    let dpoCount = 0;

    const dpoFile = path.join(this.dpoDir, 'autonomous_contrastive.jsonl');

    for (const exp of validExperiences) {
      const input = exp.input || exp.query || '';
      if (!input || input.length < 5) continue;

      if (exp.success === true && exp.score !== -1) {
        // High quality ground-truth SFT entry
        const sftSample = {
          instruction: input,
          output: typeof exp.plan?.actions === 'object' && exp.plan.actions.length > 0
            ? JSON.stringify(exp.plan)
            : String(exp.output || exp.result || ''),
          metadata: {
            source: 'closed_loop_ground_truth',
            factors: exp.factors || {},
            timestamp: exp.timestamp || Date.now()
          }
        };
        fs.appendFileSync(this.sftBufferPath, JSON.stringify(sftSample) + '\n');
        sftCount++;
      } else if (exp.success === false && exp.divergence) {
        // Hard negative contrastive pair
        const dpoSample = {
          prompt: input,
          chosen: exp.divergence.groundTruth || exp.plan,
          rejected: exp.divergence.misroute || exp.output,
          reason: 'closed_loop_divergence',
          timestamp: exp.timestamp || Date.now()
        };
        fs.appendFileSync(dpoFile, JSON.stringify(dpoSample) + '\n');
        dpoCount++;
      }
    }

    // Rotate processed experience file
    try {
      const archiveDir = path.join(this.dataDir, 'archived');
      fs.mkdirSync(archiveDir, { recursive: true });
      fs.renameSync(
        this.experienceFile,
        path.join(archiveDir, `experience_${Date.now()}.jsonl`)
      );
    } catch {}

    this.logger.info(`[${this.name}] Distillation pass complete: +${sftCount} SFT samples, +${dpoCount} DPO contrastive pairs.`);
    return { processedCount: validExperiences.length, sftCount, dpoCount };
  }

  /**
   * Check if training should run, and trigger if GPU mutex is free.
   */
  async maybeTriggerTraining() {
    if (!fs.existsSync(this.sftBufferPath)) return false;

    let sampleCount = 0;
    try {
      const content = fs.readFileSync(this.sftBufferPath, 'utf8');
      sampleCount = content.split('\n').filter(Boolean).length;
    } catch {
      return false;
    }

    if (sampleCount < this.minBatchSize) {
      this.logger.info(`[${this.name}] Training buffer has ${sampleCount}/${this.minBatchSize} samples. Accumulating...`);
      return false;
    }

    if (!gpuTrainingLock.acquire(this.name)) {
      this.logger.warn(`[${this.name}] GPU training lock held by another process. Backing off.`);
      return false;
    }

    this.logger.info(`[${this.name}] 🔒 Acquired GPU lock. Triggering background Unsloth LoRA fine-tuning with ${sampleCount} samples...`);

    return new Promise((resolve) => {
      const pythonExe = path.resolve(process.cwd(), '.soma_train_venv', 'Scripts', 'python.exe');
      const fallbackPython = path.resolve(process.cwd(), '.soma_venv', 'Scripts', 'python.exe');
      const bin = fs.existsSync(pythonExe) ? pythonExe : fallbackPython;
      const trainerScript = path.resolve(process.cwd(), 'train-soma-llama.py');

      if (!fs.existsSync(bin) || !fs.existsSync(trainerScript)) {
        this.logger.warn(`[${this.name}] Python training runtime or trainer script not found at ${bin}`);
        gpuTrainingLock.release();
        return resolve(false);
      }

      const args = [
        trainerScript,
        '--data', this.sftBufferPath,
        '--lobe', 'logos',
        '--epochs', '1',
        '--batch-size', '1',
        '--max-samples', String(sampleCount)
      ];

      const proc = spawn(bin, args, {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      proc.stdout.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) this.logger.info(`[AutoTrainer] ${msg}`);
      });

      proc.stderr.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) this.logger.warn(`[AutoTrainer] ${msg}`);
      });

      proc.on('close', (code) => {
        gpuTrainingLock.release();
        this.logger.info(`[${this.name}] 🔓 GPU training completed with code ${code}. Lock released.`);
        resolve(code === 0);
      });

      proc.on('error', (err) => {
        gpuTrainingLock.release();
        this.logger.error(`[${this.name}] Trainer spawn error: ${err.message}. Lock released.`);
        resolve(false);
      });
    });
  }
}

export const autonomousTrainingOrchestrator = new AutonomousTrainingOrchestrator();
export default AutonomousTrainingOrchestrator;
