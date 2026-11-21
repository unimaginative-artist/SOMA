import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReverseEngineeringArbiter } from '../arbiters/ReverseEngineeringArbiter.js';

async function fixture(t, cliSource) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma rea & '));
    t.after(async () => {
        const resolved = path.resolve(root);
        if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
            await fs.rm(resolved, { recursive: true, force: true });
        }
    });
    const target = path.join(root, 'app & sample');
    const evidenceDir = path.join(root, 'evidence');
    const cliPath = path.join(root, 'rea-fixture.mjs');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'main.js'), 'export const answer = 42;\n');
    await fs.writeFile(cliPath, cliSource);
    return { root, target, evidenceDir, cliPath };
}

test('REA runs a path with spaces and ampersands without a shell and persists verified evidence', async t => {
    const { target, evidenceDir, cliPath } = await fixture(t, `
        import fs from 'node:fs';
        const args = process.argv.slice(2);
        if (args[0] !== 'analyze-javascript-application' || !fs.existsSync(args[1]) ||
            args[2] !== '--format' || args[3] !== 'json') process.exit(2);
        process.stdout.write(JSON.stringify({
            evidence_id: 'ev_aabbcc',
            provider: { id: 'rea-javascript-application' },
            normalized_result: { statistics: { parsed_javascript_files: 1 } }
        }));
    `);
    const arbiter = new ReverseEngineeringArbiter({ cliPath, evidenceDir, logger: { log() {} } });
    const result = await arbiter.analyzeApplication({ targetPath: target });
    assert.equal(result.success, true);
    assert.equal(result.evidenceId, 'ev_aabbcc');
    assert.equal(result.data.normalized_result.statistics.parsed_javascript_files, 1);
    assert.equal(JSON.parse(await fs.readFile(result.evidencePath, 'utf8')).evidence_id, result.evidenceId);
});

test('REA refuses a successful process that returned no evidence', async t => {
    const { target, evidenceDir, cliPath } = await fixture(t, 'process.stdout.write("all done");');
    const result = await new ReverseEngineeringArbiter({ cliPath, evidenceDir, logger: { log() {} } })
        .analyzeApplication({ targetPath: target });
    assert.equal(result.success, false);
    assert.match(result.error, /evidence/);
});

test('REA capture invocation passes the required producer format', async t => {
    const { root, evidenceDir, cliPath } = await fixture(t, `
        const args = process.argv.slice(2);
        if (args[0] !== 'inspect-web-network-capture' || args[2] !== 'har') process.exit(2);
        process.stdout.write(JSON.stringify({ evidence_id: 'ev_ddeeff', normalized_result: {} }));
    `);
    const capturePath = path.join(root, 'saved capture.har');
    await fs.writeFile(capturePath, '{"log":{"entries":[]}}');
    const result = await new ReverseEngineeringArbiter({ cliPath, evidenceDir, logger: { log() {} } })
        .inspectNetworkCapture({ capturePath });
    assert.equal(result.success, true);
    assert.equal(result.evidenceId, 'ev_ddeeff');
});
