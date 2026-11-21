import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { GpuTrainingLock } from '../core/training/GpuTrainingLock.js';
import { AutonomousTrainingOrchestrator } from '../core/training/AutonomousTrainingOrchestrator.js';

const TEST_LOCK_PATH = path.join(process.cwd(), '.soma', 'test_gpu_training.lock');
const TEST_DATA_DIR = path.join(process.cwd(), '.soma', 'test_distillation');

test.beforeEach(() => {
  try { if (fs.existsSync(TEST_LOCK_PATH)) fs.unlinkSync(TEST_LOCK_PATH); } catch {}
  try { if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
});

test.afterEach(() => {
  try { if (fs.existsSync(TEST_LOCK_PATH)) fs.unlinkSync(TEST_LOCK_PATH); } catch {}
  try { if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
});

test('GpuTrainingLock - Acquires and releases cleanly', () => {
  const lock = new GpuTrainingLock(TEST_LOCK_PATH);
  assert.equal(lock.isLocked(), false);

  const acquired = lock.acquire('test_runner');
  assert.equal(acquired, true);
  assert.equal(lock.isLocked(), true);

  const status = lock.getStatus();
  assert.equal(status.locked, true);
  assert.equal(status.owner, 'test_runner');

  const secondAcquire = lock.acquire('another_runner');
  assert.equal(secondAcquire, false, 'Second acquire must fail');

  lock.release();
  assert.equal(lock.isLocked(), false);
});

test('GpuTrainingLock - Auto-reclaims stale lock past timeout', () => {
  const lock = new GpuTrainingLock(TEST_LOCK_PATH, 50); // 50ms timeout for test

  // Write simulated stale lock from 200ms ago
  fs.mkdirSync(path.dirname(TEST_LOCK_PATH), { recursive: true });
  fs.writeFileSync(
    TEST_LOCK_PATH,
    JSON.stringify({ owner: 'crashed_process', pid: 99999, time: Date.now() - 200 })
  );

  assert.equal(lock.isLocked(), false, 'Stale lock must be auto-cleared');
  const acquired = lock.acquire('new_process');
  assert.equal(acquired, true, 'New process should acquire after stale lock is cleared');
  lock.release();
});

test('AutonomousTrainingOrchestrator - Distills experiences into SFT and DPO buffers', async () => {
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  const expFile = path.join(TEST_DATA_DIR, 'system1_experience.jsonl');

  const sampleSuccess = {
    input: 'list all active pods in kubernetes',
    plan: { actions: ['kubectl get pods'] },
    success: true,
    score: 1.0,
    timestamp: Date.now()
  };

  const sampleDivergence = {
    input: 'restart database container',
    plan: 'docker restart db',
    success: false,
    score: -1.0,
    divergence: {
      groundTruth: 'systemctl restart postgresql',
      misroute: 'docker restart db'
    },
    timestamp: Date.now()
  };

  fs.writeFileSync(expFile, `${JSON.stringify(sampleSuccess)}\n${JSON.stringify(sampleDivergence)}\n`);

  const orchestrator = new AutonomousTrainingOrchestrator({
    dataDir: TEST_DATA_DIR,
    dpoDir: path.join(TEST_DATA_DIR, 'dpo')
  });

  const result = await orchestrator.processExperiences();
  assert.equal(result.processedCount, 2);
  assert.equal(result.sftCount, 1);
  assert.equal(result.dpoCount, 1);

  // Check that SFT buffer was populated
  const sftContent = fs.readFileSync(path.join(TEST_DATA_DIR, 'sft_curated_buffer.jsonl'), 'utf8');
  assert.match(sftContent, /kubectl get pods/);

  // Check that DPO buffer was populated
  const dpoContent = fs.readFileSync(path.join(TEST_DATA_DIR, 'dpo', 'autonomous_contrastive.jsonl'), 'utf8');
  assert.match(dpoContent, /systemctl restart postgresql/);
});
