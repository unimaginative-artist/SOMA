/**
 * scripts/migrate_vectors_to_sqlite.mjs
 *
 * Converts flat soma-vectors.json (227 MB JSON text) into a compact,
 * high-performance SQLite database storing raw Float32 binary BLOBs.
 * Reduces disk footprint ~3x and prevents 350+ MB V8 heap bloat.
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const JSON_PATH = path.join(ROOT, 'soma-vectors.json');
const SQLITE_PATH = path.join(ROOT, 'SOMA', 'soma-vectors.db');

async function migrate() {
    console.log('🔄 Starting Vector Store Migration: JSON -> SQLite Float32 BLOBs...');
    if (!fs.existsSync(JSON_PATH)) {
        console.error('❌ Could not find soma-vectors.json at', JSON_PATH);
        process.exit(1);
    }

    const jsonSizeMB = (fs.statSync(JSON_PATH).size / (1024 * 1024)).toFixed(2);
    console.log(`📦 Source: ${JSON_PATH} (${jsonSizeMB} MB)`);

    const raw = fs.readFileSync(JSON_PATH, 'utf8');
    const vectors = JSON.parse(raw);
    const keys = Object.keys(vectors);
    console.log(`📊 Found ${keys.length} vectors to migrate.`);

    // Ensure SOMA dir exists
    fs.mkdirSync(path.dirname(SQLITE_PATH), { recursive: true });

    // Open target SQLite DB
    const db = new Database(SQLITE_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');

    db.exec(`
        CREATE TABLE IF NOT EXISTS vectors (
            id TEXT PRIMARY KEY,
            memory_id TEXT,
            content TEXT,
            dim INTEGER,
            embedding BLOB NOT NULL,
            created_at INTEGER,
            tier TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_vectors_memory_id ON vectors(memory_id);
        CREATE INDEX IF NOT EXISTS idx_vectors_tier ON vectors(tier);
    `);

    const insertStmt = db.prepare(`
        INSERT OR REPLACE INTO vectors (id, memory_id, content, dim, embedding, created_at, tier)
        VALUES (@id, @memory_id, @content, @dim, @embedding, @created_at, @tier)
    `);

    const insertMany = db.transaction((items) => {
        for (const item of items) {
            insertStmt.run(item);
        }
    });

    console.log('⚡ Inserting records into SQLite...');
    const t0 = Date.now();
    const batch = [];
    let count = 0;

    for (const key of keys) {
        const item = vectors[key];
        const vec = item.vector || item.embedding || [];
        const float32 = new Float32Array(vec);
        const blob = Buffer.from(float32.buffer, float32.byteOffset, float32.byteLength);

        batch.push({
            id: item.id || key,
            memory_id: item.memoryId || item.memory_id || null,
            content: item.content || '',
            dim: float32.length,
            embedding: blob,
            created_at: item.createdAt || item.created_at || Date.now(),
            tier: item.tier || 'warm'
        });

        count++;
        if (batch.length >= 5000) {
            insertMany(batch);
            batch.length = 0;
            process.stdout.write(`   ...migrated ${count}/${keys.length} records\r`);
        }
    }

    if (batch.length > 0) {
        insertMany(batch);
    }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(`\n✅ Migration complete in ${elapsed}s!`);

    const sqliteSizeMB = (fs.statSync(SQLITE_PATH).size / (1024 * 1024)).toFixed(2);
    console.log(`📦 Destination: ${SQLITE_PATH} (${sqliteSizeMB} MB)`);
    console.log(`📉 Space Savings: ${jsonSizeMB} MB -> ${sqliteSizeMB} MB (~${(100 - (sqliteSizeMB / jsonSizeMB * 100)).toFixed(1)}% reduction)`);

    // Verification check
    const countRow = db.prepare('SELECT count(*) as c FROM vectors').get();
    console.log(`🔍 Verification count in SQLite: ${countRow.c}`);

    const sample = db.prepare('SELECT id, dim, length(embedding) as blob_len FROM vectors LIMIT 1').get();
    console.log(`🔬 Sample row: id=${sample.id}, dim=${sample.dim}, blob_len=${sample.blob_len} bytes (expected ${sample.dim * 4})`);

    db.close();
}

migrate().catch(e => {
    console.error('Migration failed:', e);
    process.exit(1);
});
