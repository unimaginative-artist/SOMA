import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { summarizeTestFailure } from '../core/TestFailureSummary.js';
import { researchEvaluatorContext } from '../core/SelfEvolutionResearch.js';
import { CapabilityTrialRegistry, CAPABILITY_TRIALS } from '../core/CapabilityTrialRegistry.js';

const passingOutput = Array.from({ length: 30 }, (_, index) =>
    `# Subtest: passing ${index}\nok ${index + 1} - passing ${index}\n  duration_ms: 3\n  type: test`).join('\n');
const failedOutput = `${'Command failed: docker.exe run '.repeat(40)}\nTAP version 13\n${passingOutput}
# Subtest: typed identifiers retain case
not ok 31 - typed identifiers retain case
  ---
  error: 'Expected 3 identifiers, received 1'
  code: 'ERR_ASSERTION'
  expected: 3
  actual: 1
  stack: |-
    TestContext.<anonymous> (file:///workspace/tests/fixed.mjs:1:1)
  ...
# Subtest: malformed URLs preserve fallback identity
not ok 32 - malformed URLs preserve fallback identity
  ---
  error: 'Malformed URL receipt was merged'
  code: 'ERR_ASSERTION'
  expected: 3
  actual: 1
  ...
1..32
# tests 32
# pass 30
# fail 2`;

test('failure summary preserves late assertions before applying the context budget', () => {
    const summary = summarizeTestFailure(failedOutput, 650);
    assert.ok(summary.length <= 650);
    assert.match(summary, /FAIL: typed identifiers retain case/);
    assert.match(summary, /FAIL: malformed URLs preserve fallback identity/);
    assert.match(summary, /expected: 3/);
    assert.match(summary, /actual: 1/);
    assert.doesNotMatch(summary, /docker\.exe|passing \d|TestContext/);
    assert.equal(summarizeTestFailure(summary, 650), summary);
});

test('runtime exceptions remain useful without a TAP failure block', () => {
    const summary = summarizeTestFailure('Command failed: node\nReferenceError: missingBinding is not defined\n at unrelated stack\nReferenceError: missingBinding is not defined');
    assert.equal(summary, 'ReferenceError: missingBinding is not defined');
});

test('candidate feedback retains each failed spec case once with its assertion evidence', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-spec-feedback-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'candidate.test.cjs');
    await fs.writeFile(file, [
        "const test = require('node:test'), assert = require('node:assert/strict');",
        "test('control passes', () => {});",
        "test('distinct paths survive', () => assert.equal(1, 2));",
        "test('missing source stays unknown', () => assert.equal('fabricated', 'unknown'));",
    ].join('\n'));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', file], { encoding: 'utf8', env });
    assert.equal(run.status, 1);
    const summary = summarizeTestFailure(run.stdout + run.stderr, 800);
    assert.equal(summary.match(/FAIL: distinct paths survive/g)?.length, 1);
    assert.equal(summary.match(/FAIL: missing source stays unknown/g)?.length, 1);
    assert.match(summary, /1 !== 2/);
    assert.match(summary, /fabricated/);
    assert.doesNotMatch(summary, /control passes|TestContext|failing tests:|duration_ms/);
    assert.ok(summary.length <= 800);
});

test('evaluator context retains late case names and prioritizes the failing public case', () => {
    const early = Array.from({ length: 40 }, (_, index) => `test('passing ${index}', () => { assert.equal(1, 1); });`).join('\n');
    const late = "test('typed identifiers retain case', () => { assert.equal(dedupeResearchItems([{id:'A'}, {id:'a'}]).length, 2); });";
    const context = researchEvaluatorContext('tests/fixed.mjs', `${early}\n${late}`, 'FAIL: typed identifiers retain case');
    assert.equal(context.caseNames.length, 41);
    assert.ok(context.caseNames.includes('typed identifiers retain case'));
    assert.ok(context.content.startsWith(late.slice(0, -1)));
});

test('real benchmark receipts retain failing assertions beyond the output tail', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-failure-receipt-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'tests'));
    for (const file of CAPABILITY_TRIALS.research.tests.concat(CAPABILITY_TRIALS.research.holdoutTests)) {
        const tests = file.endsWith('research-source-outcomes.test.mjs')
            ? "test('typed identity must survive', () => { assert.equal(1, 3); });\n" +
                Array.from({ length: 40 }, (_, index) => `test('later passing ${index}', () => {});`).join('\n')
            : "test('other registered check', () => {});";
        const imports = file.endsWith('.cjs')
            ? "const test = require('node:test'); const assert = require('node:assert/strict');\n"
            : "import test from 'node:test'; import assert from 'node:assert/strict';\n";
        await fs.writeFile(path.join(root, file), imports + tests);
    }
    const registry = await new CapabilityTrialRegistry({ root }).initialize();
    const receipt = await registry.run('research');
    assert.equal(receipt.valid, true);
    assert.equal(receipt.failed, 1);
    assert.match(receipt.failureSummary, /typed identity must survive/);
    assert.match(receipt.failureSummary, /expected: 3/);
    assert.doesNotMatch(receipt.outputTail.join('\n'), /typed identity must survive/);
});
