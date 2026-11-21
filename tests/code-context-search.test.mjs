import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { searchSourceTerms } from '../core/CodeContextSearch.js';

test('code grounding finds source terms without launching Git or a shell', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-code-search-'));
    t.after(async () => {
        const resolved = path.resolve(root);
        if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
            await fs.rm(resolved, { recursive: true, force: true });
        }
    });
    await fs.mkdir(path.join(root, 'core'));
    await fs.mkdir(path.join(root, 'server'));
    await fs.mkdir(path.join(root, 'core', 'node_modules'));
    await fs.writeFile(path.join(root, 'core', 'Strategy.js'), '// header\nconst stopLossPct = 0.02;\nconst takeProfitPct = 0.04;\n');
    await fs.writeFile(path.join(root, 'server', 'Risk.mjs'), 'const stopLossPct = 0.03;\n');
    await fs.writeFile(path.join(root, 'core', 'node_modules', 'Noise.js'), 'const takeProfitPct = 999;\n');
    const result = await searchSourceTerms(root, ['stopLossPct', 'takeProfitPct']);
    assert.equal(result.indexedFiles, 2);
    assert.equal(result.fileData.get(path.join('core', 'Strategy.js')).terms.get('stopLossPct'), 2);
    assert.equal(result.fileData.get(path.join('core', 'Strategy.js')).terms.get('takeProfitPct'), 3);
    assert.equal(result.termFileFreq.get('stopLossPct'), 2);
    assert.equal(result.termFileFreq.get('takeProfitPct'), 1);
});
