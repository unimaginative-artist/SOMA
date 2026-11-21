import fs from 'node:fs';
import path from 'node:path';
import { auditMemoryCoverage } from '../core/memory/MemoryCoverageAudit.js';

const report = {
  auditedAt: new Date().toISOString(),
  ...auditMemoryCoverage({ sourceDbPath: path.resolve('SOMA/soma-memory.db'), indexDbPath: path.resolve('SOMA/memory-semantic.sqlite') })
};
const receipt = path.resolve('data/repair-verification', `memory-coverage-${Date.now()}.json`);
fs.mkdirSync(path.dirname(receipt), { recursive: true });
fs.writeFileSync(receipt, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ receipt, ...report }, null, 2));
