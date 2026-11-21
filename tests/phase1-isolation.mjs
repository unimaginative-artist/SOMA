import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isMainThread } from 'node:worker_threads';

if (!process.env.SOMA_PHASE1_TEST_ROOT) {
    process.env.SOMA_PHASE1_TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-phase1-standalone-'));
}
const parent = path.resolve(process.env.SOMA_PHASE1_TEST_ROOT);
if (!parent.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`) || !path.basename(parent).startsWith('soma-phase1-')) {
    throw new Error('Resource tests require a dedicated soma-phase1-* temporary directory');
}
const root = path.join(parent, String(process.pid));
fs.mkdirSync(root, { recursive: true });
process.env.SOMA_RESOURCE_ROOT = root;
process.env.SOMA_LARGE_MODEL_LEASE_PATH = path.join(root, 'data', 'lease.json');
process.env.SOMA_LEARNING_DIR = path.join(root, 'learning');
if (isMainThread) {
    process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
}
