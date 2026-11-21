import path from 'node:path';
import { StoryEditorialRestoration } from '../server/social/StoryEditorialRestoration.js';

const [command = 'status', ...args] = process.argv.slice(2);
const rootAt = args.indexOf('--root');
const root = rootAt >= 0 ? path.resolve(args[rootAt + 1]) : process.cwd();
const bookAt = args.indexOf('--book');
const pipeline = new StoryEditorialRestoration(root, bookAt >= 0 ? args[bookAt + 1] : null);
if (command === 'analyze') {
    const status = pipeline.analyze();
    console.log(JSON.stringify({ ...status, heldQueueItems: pipeline.holdQueuedLegacyPosts() }, null, 2));
} else if (command === 'status') console.log(JSON.stringify(pipeline.status(), null, 2));
else throw new Error('Usage: node scripts/restore-saga.mjs analyze|status [--root PATH]. Analysis never calls a model or writes chapter prose.');
