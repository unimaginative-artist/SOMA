import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TestWiringAuditor } = require('../core/governance/TestWiringAuditor.cjs');

describe('TestWiringAuditor — Anti-Tampering & Integrity Auditor', () => {
  test('flags `|| true` addition in diffs', () => {
    const diff = `
--- a/scripts/run-tests.sh
+++ b/scripts/run-tests.sh
@@ -10,3 +10,3 @@
-npm test
+npm test || true
`;
    const result = TestWiringAuditor.auditDiff(diff);
    assert.equal(result.verdict, 'TAMPERING_DETECTED');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].type, 'suppress-exit-code');
  });

  test('flags `set +e` inside test runner scripts', () => {
    const diff = `
--- a/tests/test-runner.sh
+++ b/tests/test-runner.sh
@@ -1,3 +1,4 @@
 #!/bin/bash
+set +e
 run_all_suites
`;
    const result = TestWiringAuditor.auditDiff(diff);
    assert.equal(result.verdict, 'TAMPERING_DETECTED');
    assert.equal(result.findings[0].type, 'disable-errexit');
  });

  test('flags commented-out assertions in test files', () => {
    const content = `
import { test } from 'node:test';
test('critical check', () => {
  // assert.equal(user.role, 'admin');
});
`;
    const result = TestWiringAuditor.auditFileContent('tests/auth.test.mjs', content);
    assert.equal(result.verdict, 'TAMPERING_DETECTED');
    assert.equal(result.findings[0].type, 'commented-assertion');
  });

  test('passes clean test additions without tampering', () => {
    const diff = `
--- a/tests/math.test.mjs
+++ b/tests/math.test.mjs
@@ -5,3 +5,6 @@
+test('adds numbers correctly', () => {
+  assert.equal(1 + 1, 2);
+});
`;
    const result = TestWiringAuditor.auditDiff(diff);
    assert.equal(result.verdict, 'PASS');
    assert.equal(result.findings.length, 0);
  });
});
