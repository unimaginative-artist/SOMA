import path from 'node:path';
import { prepareAdmissionBatch, applyAdmissionBatch } from '../core/memory/MemoryAdmissionBatch.js';

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const apply = argument('apply');
const result = apply ? await applyAdmissionBatch(apply) : await prepareAdmissionBatch({
  sourceDbPath: path.resolve('SOMA/soma-memory.db'), indexDbPath: path.resolve('SOMA/memory-semantic.sqlite'),
  outputDirectory: path.resolve('.soma/backups/memory-admission'), limit: Number(argument('limit') || 25)
});
const data = result.report || result.plan.rehearsal;
const states = {};
for (const row of data.decisions) states[row.state] = (states[row.state] || 0) + 1;
console.log(JSON.stringify({ planPath: result.planPath || apply, resultPath: result.resultPath || null,
  backupPath: result.plan?.backupPath || result.report.backupPath, stats: data.stats, states,
  preservedOtherTables: data.preservedOtherTables, encoderLoaded: data.encoderLoaded,
  liveApplied: Boolean(result.report), scientificVerification: false, deployment: false, promotion: false }, null, 2));
