import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MnemonicShadowRetrieval } from '../core/memory/MnemonicShadowRetrieval.js';
import { MemoryAdmissionLedger } from '../core/memory/MemoryAdmissionLedger.js';
import { MemorySubstrateV2 } from '../core/memory/MemorySubstrateV2.js';

const shadow = new MnemonicShadowRetrieval({
  indexDbPath: path.resolve('SOMA/memory-semantic.sqlite'), minimumIntervalMs: 0
});
const receipt = { inspectedAt: new Date().toISOString(), mode: 'read_only_smoke', deployed: false, qualityVerdict: 'UNCERTAIN' };
try {
  shadow.initialize();
  const before = shadow.index.counts();
  const candidate = new MemorySubstrateV2({ forceAuthority: false });
  candidate.index = shadow.index;
  candidate.index.ledger = new MemoryAdmissionLedger({ db: shadow.index.db });
  candidate.initialized = true;
  receipt.recordedPromotionHealth = candidate.promotionHealth();
  receipt.startup = shadow.status();
  receipt.comparisons = [];
  for (const query of ['failed retry evidence', 'memory retrieval', 'creator operator partner']) {
    shadow.observe(query, 5, []);
    const deadline = Date.now() + 1500;
    while (shadow.pending && Date.now() < deadline) await delay(10);
    assert.equal(shadow.pending, null, 'shadow work did not settle');
    assert.equal(shadow.lastComparison?.status, 'compared');
    receipt.comparisons.push({ ...shadow.lastComparison });
  }
  assert.equal(shadow.index.db.readonly, true);
  assert.equal(shadow.index.pipeline, null);
  assert.equal(shadow.index.db.prepare('SELECT total_changes() AS count').get().count, 0);
  receipt.zeroConnectionWrites = true;
  assert.deepEqual(shadow.workerEvidence, { readOnly: true, connectionWrites: 0, encoderLoaded: false });
  receipt.workerEvidence = shadow.workerEvidence;
  receipt.encoderLoaded = false;
  receipt.countsUnchanged = JSON.stringify(before) === JSON.stringify(shadow.index.counts());
  receipt.sources = Object.fromEntries([
    'arbiters/MnemonicArbiter.js', 'core/memory/SemanticMemoryIndex.js',
    'core/memory/MnemonicShadowRetrieval.js', 'core/memory/MnemonicShadowWorker.js',
    'core/memory/MemoryJudgmentPolicy.js', 'core/memory/MemoryAdmissionLedger.js', 'server/loaders/cognitive.js'
  ].map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
} finally {
  shadow.close();
}
const output = path.resolve('data/repair-verification', `mnemonic-shadow-${Date.now()}.json`);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ receipt: output, ...receipt }, null, 2));
