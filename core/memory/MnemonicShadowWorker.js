import { parentPort, workerData } from 'node:worker_threads';
import { SemanticMemoryIndex } from './SemanticMemoryIndex.js';

const index = new SemanticMemoryIndex({ dbPath: workerData.indexDbPath, readOnly: true });
parentPort.on('message', async ({ query, limit }) => {
  try {
    if (typeof query !== 'string' || query.length > 2000 || !Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new Error('Invalid shadow query');
    }
    const rows = await index.search(query, { limit, dense: false });
    // No memory text, metadata, or behavior constraints cross this boundary.
    parentPort.postMessage({
      ok: true, rows: rows.map(row => ({ id: row.id })),
      evidence: {
        readOnly: index.db.readonly,
        connectionWrites: index.db.prepare('SELECT total_changes() AS count').get().count,
        encoderLoaded: index.pipeline != null
      }
    });
  } catch {
    parentPort.postMessage({ ok: false });
  }
});
parentPort.on('close', () => index.close());
