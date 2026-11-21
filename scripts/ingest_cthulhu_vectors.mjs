/**
 * scripts/ingest_cthulhu_vectors.mjs
 * 
 * Ingests Call of Cthulhu 7e core rules, sanity mechanics, combat, chase rules,
 * and Mythos lore into SOMA's SQLite vector database (soma-vectors.db) using
 * local ONNX embeddings (Xenova/all-MiniLM-L6-v2, 384 dimensions).
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const SQLITE_PATH = path.join(ROOT, 'SOMA', 'soma-vectors.db');
const RAW_DIR = path.join(ROOT, 'training-data', 'cthulhu', 'raw');

const TARGET_FILES = [
  { file: 'coc_7e_quickstart_rules.txt', category: '7e_quickstart_rules' },
  { file: 'coc_7e_conversion_guidelines.txt', category: '7e_conversion_rules' },
  { file: 'coc_7e_investigator_handbook.txt', category: '7e_investigator_handbook' },
  { file: 'ref_hr_giger_bibliography.txt', category: 'mythos_reference' }
];

function chunkText(text, maxChars = 800, overlap = 150) {
  const paragraphs = text.split(/\n\s*\n/);
  const chunks = [];
  let current = '';

  for (const para of paragraphs) {
    const cleaned = para.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length < 30) continue;

    if ((current.length + cleaned.length) > maxChars) {
      if (current.trim().length > 60) {
        chunks.push(current.trim());
      }
      // Overlap
      current = current.slice(-overlap) + ' ' + cleaned;
    } else {
      current = current ? (current + '\n' + cleaned) : cleaned;
    }
  }

  if (current.trim().length > 60) {
    chunks.push(current.trim());
  }
  return chunks;
}

async function main() {
  console.log('🐙 Starting Call of Cthulhu Mythos Vector Ingestion into SOMA...');
  const startTime = Date.now();

  // 1. Initialize SQLite Database
  if (!fs.existsSync(SQLITE_PATH)) {
    console.error('❌ Could not find soma-vectors.db at', SQLITE_PATH);
    process.exit(1);
  }
  const db = new Database(SQLITE_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  // 2. Load Local Embedding Pipeline (ONNX CPU, 384-dim)
  console.log('⚡ Loading @xenova/transformers (all-MiniLM-L6-v2)...');
  const { pipeline } = await import('@xenova/transformers');
  const embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
  console.log('✅ Embedding pipeline ready.');

  // 3. Prepare Insertion Statement
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO vectors (id, memory_id, content, dim, embedding, created_at, tier)
    VALUES (@id, @memory_id, @content, @dim, @embedding, @created_at, @tier)
  `);

  let totalChunks = 0;

  for (const target of TARGET_FILES) {
    const filePath = path.join(RAW_DIR, target.file);
    if (!fs.existsSync(filePath)) {
      console.warn(`⚠️ Skipping missing file: ${target.file}`);
      continue;
    }

    console.log(`\n📖 Ingesting: ${target.file}...`);
    const rawContent = fs.readFileSync(filePath, 'utf8');
    const chunks = chunkText(rawContent, 750, 150);
    console.log(`   Generated ${chunks.length} semantic chunks.`);

    const insertMany = db.transaction((records) => {
      for (const record of records) {
        insertStmt.run(record);
      }
    });

    const records = [];
    let count = 0;
    const BATCH_SIZE = 32;

    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batch = chunks.slice(i, i + BATCH_SIZE);
      const batchRecords = [];
      for (const chunk of batch) {
        const out = await embedder(chunk, { pooling: 'mean', normalize: true });
        const embArray = Array.from(out.data);
        const floatBuffer = Buffer.from(new Float32Array(embArray).buffer);

        const id = 'coc_' + crypto.createHash('sha256').update(chunk).digest('hex').slice(0, 16);
        batchRecords.push({
          id,
          memory_id: target.category,
          content: `[CALL OF CTHULHU 7E REFERENCE] ${chunk}`,
          dim: 384,
          embedding: floatBuffer,
          created_at: Date.now(),
          tier: 'mythos_lore'
        });
      }
      insertMany(batchRecords);
      count += batchRecords.length;
      process.stdout.write(`   Processed ${count}/${chunks.length} chunks...\r`);
    }

    const inserted = count;
    console.log(`   ✅ Successfully embedded & stored ${inserted} chunks for ${target.file}.`);
    totalChunks += inserted;
  }

  // 4. Verify Recall with a Semantic Search Query
  console.log('\n🔍 Verifying Vector Recall with Test Query...');
  const testQuery = 'How do Bouts of Madness and Sanity loss rolls work?';
  const qOut = await embedder(testQuery, { pooling: 'mean', normalize: true });
  const qVec = Array.from(qOut.data);

  // Retrieve vectors from mythos_lore tier
  const candidates = db.prepare(`
    SELECT id, memory_id, content, embedding FROM vectors WHERE tier = 'mythos_lore'
  `).all();

  function cosine(a, bFloats) {
    let dot = 0, nA = 0, nB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * bFloats[i];
      nA += a[i] * a[i];
      nB += bFloats[i] * bFloats[i];
    }
    return dot / (Math.sqrt(nA) * Math.sqrt(nB) || 1);
  }

  const scored = candidates.map(c => {
    const bFloats = new Float32Array(c.embedding.buffer, c.embedding.byteOffset, c.embedding.byteLength / 4);
    return {
      id: c.id,
      category: c.memory_id,
      score: cosine(qVec, bFloats),
      content: c.content
    };
  }).sort((a, b) => b.score - a.score).slice(0, 2);

  console.log(`\n🏆 TOP 2 VECTOR SEARCH RESULTS for: "${testQuery}"`);
  for (let i = 0; i < scored.length; i++) {
    console.log(`\n[Match #${i + 1}] Score: ${(scored[i].score * 100).toFixed(1)}% | Category: ${scored[i].category}`);
    console.log(`Excerpt: ${scored[i].content.slice(0, 300)}...`);
  }

  const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n===========================================================================`);
  console.log(`🎉 MYTHOS VECTOR INGESTION COMPLETE!`);
  console.log(`   Total Vectors Stored: ${totalChunks}`);
  console.log(`   Destination: ${SQLITE_PATH}`);
  console.log(`   Tier: 'mythos_lore'`);
  console.log(`   Total Time: ${totalTime}s`);
  console.log(`===========================================================================`);

  db.close();
}

main().catch(err => {
  console.error('❌ Ingestion Error:', err);
  process.exit(1);
});
