import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import Rea from '../arbiters/ReverseEngineeringArbiter.js';

// Inspect an already-fetched reference; never starts Agnai or installs its dependencies.
const source = path.resolve('workspace/vendor-references/roleplay/agnai');
const slice = path.resolve('workspace/vendor-references/roleplay/agnai-rea-slice');
const evidenceDir = path.resolve('data/knowledge/evidence/roleplay-reference');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8', windowsHide: true }).trim();
const files = [];
for (const file of ['common/memory.ts', 'common/prompt-order.ts', 'LICENSE.md']) {
    const buffer = await fs.readFile(path.join(source, file));
    await fs.mkdir(path.dirname(path.join(slice, file)), { recursive: true });
    await fs.writeFile(path.join(slice, file), buffer);
    files.push({ path: file, bytes: buffer.length,
        sha256: createHash('sha256').update(buffer).digest('hex') });
}
const provenance = { origin: 'https://github.com/agnaistic/agnai', revision, files,
    scope: 'Two source files and license; unresolved imports remain outside this selected slice' };
await fs.writeFile(path.join(slice, 'SOURCE.json'), `${JSON.stringify(provenance, null, 2)}\n`);
const rea = new Rea({ evidenceDir, logger: { log() {}, warn() {} } });
const result = await rea.analyzeApplication({ targetPath: slice });
const audit = { at: new Date().toISOString(), ...provenance,
    method: 'Read source directly and use REA for bounded static inspection',
    rea: { success: result.success, evidenceId: result.evidenceId || null,
        evidencePath: result.evidencePath || null, error: result.error || null,
        statistics: result.data?.normalized_result?.statistics || null },
    limitations: ['This is not a reconstruction of the whole application or its models.',
        'No dependencies were installed, services started, or code integrated into SOMA runtime.'],
    recommendation: 'Study memory selection and explicit prompt sections; implement a SOMA-owned context builder with audience filtering and rollback provenance.' };
await fs.mkdir(evidenceDir, { recursive: true });
const output = path.join(evidenceDir, 'agnai-audit.json');
await fs.writeFile(output, `${JSON.stringify(audit, null, 2)}\n`);
console.log(JSON.stringify({ output, revision, ...audit.rea }, null, 2));
if (!result.success) process.exitCode = 1;
