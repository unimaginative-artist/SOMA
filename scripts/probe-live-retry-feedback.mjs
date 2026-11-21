// Operator-only reasoning probe. The model can revise fixture data, never executable code.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { summarizeTestFailure } from '../core/TestFailureSummary.js';

const id = randomUUID();
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-feedback-probe-'));
const receiptDir = new URL('../data/repair-verification/', import.meta.url);
const report = { id, started: new Date().toISOString(), scope: 'operator-driven disposable rule revision', calls: 0 };
const initial = ['null', 'absent', 'zero', 'false', 'empty'];
const harness = `const test = require('node:test'), assert = require('node:assert/strict');
const missing = require('./rule.json');
const read = value => missing.includes(value === null ? 'null' : value === undefined ? 'absent'
    : value === false ? 'false' : value === 0 ? 'zero' : value === '' ? 'empty' : 'other') ? 'default' : value;
`;
const files = {
    'public.test.cjs': harness + "test('explicit zero survives lookup', () => assert.equal(read(0), 0));",
    'private.test.cjs': harness + [
        ["false survives", 'false', 'false'], ["empty survives", "''", "''"], ["null defaults", 'null', "'default'"],
        ["absent defaults", 'undefined', "'default'"], ["ordinary value survives", "'blue'", "'blue'"],
    ].map(([name, input, expected]) => `test('${name}', () => assert.equal(read(${input}), ${expected}));`).join('\n'),
};
async function run(file) {
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', file], {
        cwd: root, encoding: 'utf8', timeout: 10000, env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH },
    });
    if (result.error || result.status === null) throw result.error || new Error('Test process did not finish');
    return { exit: result.status, output: result.stdout + result.stderr };
}
try {
    report.testHashes = {};
    for (const [file, content] of Object.entries(files)) {
        await fs.writeFile(path.join(root, file), content);
        report.testHashes[file] = createHash('sha256').update(content).digest('hex');
    }
    const rule = path.join(root, 'rule.json');
    await fs.writeFile(rule, JSON.stringify(initial));
    report.baseline = await run('public.test.cjs');
    report.feedback = summarizeTestFailure(report.baseline.output);
    if (report.baseline.exit !== 1 || !report.feedback.startsWith('FAIL: explicit zero survives lookup')) throw new Error('Baseline not reproduced');
    report.query = 'One disposable rule-repair task. A settings reader returns a default when the input category appears in missingKinds. '
        + 'Contract: preserve explicitly supplied values; only missing values use the default. Categories: null (null), absent (undefined), '
        + 'zero (0), false (boolean false), empty (empty string), other. Current rule: ' + JSON.stringify({ missingKinds: initial })
        + '\nMeasured failure:\n' + report.feedback + '\nReturn the revised rule as a single JSON object {"missingKinds":[...]} with category names as strings. No explanation or actions.';
    report.calls++;
    const response = await fetch('http://127.0.0.1:3001/api/soma/reason', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(120000),
        body: JSON.stringify({ query: report.query, conversationId: 'disposable-feedback-' + id,
            context: { skipExpertiseRouting: true, suppressLifecycleBroadcast: true } }),
    });
    if (!response.ok) throw new Error('SOMA returned HTTP ' + response.status);
    const reply = await response.json();
    report.brain = reply.brain;
    report.reply = reply.response;
    if (reply.success !== true || typeof reply.response !== 'string') throw new Error('No model reply');
    const fenced = reply.response.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    const patch = JSON.parse(fenced ? fenced[1] : reply.response);
    if (!patch || Object.keys(patch).join() !== 'missingKinds' || !Array.isArray(patch.missingKinds)
        || !patch.missingKinds.every(k => [...initial, 'other'].includes(k))
        || new Set(patch.missingKinds).size !== patch.missingKinds.length) throw new Error('Invalid rule');
    await fs.writeFile(rule, JSON.stringify(patch.missingKinds));
    report.public = await run('public.test.cjs');
    report.private = await run('private.test.cjs');
    report.passed = report.public.exit === 0 && report.private.exit === 0;
} catch (error) {
    report.error = error.message;
    report.passed = false;
} finally {
    report.finished = new Date().toISOString();
    await fs.mkdir(receiptDir, { recursive: true });
    await fs.writeFile(new URL('live-retry-feedback-' + id + '.json', receiptDir), JSON.stringify(report, null, 2));
    await fs.rm(root, { force: true, recursive: true });
    console.log(JSON.stringify({ id, passed: report.passed, error: report.error, reply: report.reply?.slice(0, 450) }));
    if (!report.passed) process.exitCode = 1;
}
