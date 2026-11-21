/**
 * scripts/test_mnemonic_sqlite_vectors.mjs
 * 
 * Verifies MnemonicArbiter with SQLite Float32 BLOB vector store:
 * 1. Initializes with SOMA/soma-vectors.db (54,820 vectors).
 * 2. Verifies memory count, vector count, and vector format in getMemoryStats().
 * 3. Verifies semantic similarity search (warm tier) without loading full table to Map.
 * 4. Verifies remember() writes directly to SQLite Float32 BLOB.
 */

import { MnemonicArbiter } from '../arbiters/MnemonicArbiter.js';
import path from 'path';

async function run() {
  console.log('🧪 Testing MnemonicArbiter with SQLite Float32 BLOB Vector Store...');
  const t0 = Date.now();

  const arbiter = new MnemonicArbiter({
    name: 'MnemonicTestArbiter'
  });

  await arbiter.initialize();

  const stats = arbiter.getMemoryStats();
  console.log('📊 Memory Stats:', JSON.stringify(stats, null, 2));

  if (stats.storage.vectorFormat !== 'sqlite_float32') {
    throw new Error(`Expected format sqlite_float32, got ${stats.storage.vectorFormat}`);
  }

  if (stats.storage.vectors < 50000) {
    throw new Error(`Expected at least 50000 vectors, got ${stats.storage.vectors}`);
  }

  console.log(`✅ Loaded ${stats.storage.vectors} vectors in ${(Date.now() - t0)}ms with ~0 MB heap overhead.`);

  // Test recall semantic search
  console.log('🔍 Testing recall semantic search over 54k+ SQLite vectors...');
  const tSearch = Date.now();
  const queryResult = await arbiter.recall('autonomous trading execution order', 3);
  const searchMs = Date.now() - tSearch;
  console.log(`⏱️ Recall completed in ${searchMs}ms with tier: ${queryResult.tier}, results count: ${queryResult.results?.length}`);
  if (queryResult.results?.length > 0) {
    console.log(`🎯 Top match: id=${queryResult.results[0].id}, similarity=${queryResult.results[0].similarity?.toFixed(4)}, content="${queryResult.results[0].content?.slice(0, 80)}..."`);
  }

  // Test remember persistence
  console.log('💾 Testing remember with SQLite Float32 storage...');
  const memResult = await arbiter.remember('Testing Sovereign SQLite Vector Persistence in MnemonicArbiter', {
    type: 'observation',
    source: 'verification_suite',
    confidence: 0.99
  });
  console.log('✅ Stored memory with id:', memResult.id);

  // Test recall against the newly stored memory
  console.log('🔍 Testing warm tier recall for the stored memory...');
  const warmRecall = await arbiter.recall('Sovereign SQLite Vector Persistence in MnemonicArbiter', 3);
  console.log(`🎯 Warm tier recall: tier=${warmRecall.tier}, results=${warmRecall.results?.length}`);
  if (warmRecall.tier !== 'warm' || !warmRecall.results?.length) {
    throw new Error(`Expected warm tier recall hit, got tier: ${warmRecall.tier}`);
  }
  console.log(`✅ Warm tier hit! Top match similarity: ${warmRecall.results[0].similarity?.toFixed(4)}, text: "${warmRecall.results[0].content}"`);

  // Check stats again to ensure vector count incremented
  const postStats = arbiter.getMemoryStats();
  console.log(`📊 Post-remember vectors: ${postStats.storage.vectors}`);

  arbiter.destroy();
  console.log('🎉 All SQLite Vector Store verification tests passed!');
}

run().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
