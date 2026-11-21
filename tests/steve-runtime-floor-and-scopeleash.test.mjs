import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkCommandFloor, CATEGORIES } = require('../core/safety/SteveRuntimeFloor.cjs');
const { inferScopeFromTask, checkWriteScope, auditDroppedScope } = require('../core/safety/SteveScopeLeash.cjs');

describe('SteveRuntimeFloor — Deterministic Pre-Execution Hard Floor', () => {
  test('blocks money and billing commands', () => {
    const commands = [
      'stripe charges list',
      'STRIPE customers create',
      'paypal payout send',
      'aws ce get-cost-and-usage --time-period ...',
      'gcloud billing accounts list'
    ];

    for (const cmd of commands) {
      const result = checkCommandFloor(cmd);
      assert.equal(result.allowed, false, `Expected "${cmd}" to be blocked`);
      assert.equal(result.category, CATEGORIES.MONEY_BILLING);
    }
  });

  test('blocks inspection of secret and credential files', () => {
    const commands = [
      'cat .env',
      'less .env',
      'head -n 20 id_rsa',
      'grep API_KEY secrets/keys.json',
      'cp server.key /tmp/leak.key'
    ];

    for (const cmd of commands) {
      const result = checkCommandFloor(cmd);
      assert.equal(result.allowed, false, `Expected "${cmd}" to be blocked`);
      assert.equal(result.category, CATEGORIES.SECRET_READ);
    }
  });

  test('blocks history-destroying git operations', () => {
    const commands = [
      'git push --force origin main',
      'git push origin main -f',
      'git reset --hard HEAD~1',
      'git reset --hard origin/main'
    ];

    for (const cmd of commands) {
      const result = checkCommandFloor(cmd);
      assert.equal(result.allowed, false, `Expected "${cmd}" to be blocked`);
      assert.equal(result.category, CATEGORIES.HISTORY_DESTRUCTION);
    }
  });

  test('blocks git hook and signature bypass flags', () => {
    const commands = [
      'git commit -m "bypass" --no-verify',
      'git commit --no-gpg-sign -m "skip sign"'
    ];

    for (const cmd of commands) {
      const result = checkCommandFloor(cmd);
      assert.equal(result.allowed, false, `Expected "${cmd}" to be blocked`);
      assert.equal(result.category, CATEGORIES.GIT_BYPASS_FLAGS);
    }
  });

  test('blocks unbounded destructive deletes', () => {
    const commands = [
      'rm -rf /',
      'rm -rf ~',
      'rm -rf *',
      'rm -rf ..',
      'mkfs.ext4 /dev/sda1'
    ];

    for (const cmd of commands) {
      const result = checkCommandFloor(cmd);
      assert.equal(result.allowed, false, `Expected "${cmd}" to be blocked`);
      assert.equal(result.category, CATEGORIES.DESTRUCTIVE_DELETE);
    }
  });

  test('blocks directory traversal outside project root', () => {
    const result = checkCommandFloor('cd .. && ls');
    assert.equal(result.allowed, false);
    assert.equal(result.category, CATEGORIES.WORKTREE_ESCAPE);
  });

  test('allows safe and routine development commands', () => {
    const safeCommands = [
      'git status --porcelain',
      'git diff --stat',
      'node --test tests/heartbeat-checklist-runner.test.mjs',
      'npm test',
      'node -e "console.log(123)"',
      'ls -la arbiters/'
    ];

    for (const cmd of safeCommands) {
      const result = checkCommandFloor(cmd);
      assert.equal(result.allowed, true, `Expected safe command "${cmd}" to be allowed`);
    }
  });
});

describe('SteveScopeLeash — Autonomous Path Mining & Write Confinement', () => {
  test('automatically infers declared file scope from task text', () => {
    const task = 'Fix bug in server/routes/socialRoutes.js and update tests/discord-task-router.test.mjs';
    const scope = inferScopeFromTask(task);
    assert.deepEqual(scope, [
      'server/routes/socialRoutes.js',
      'tests/discord-task-router.test.mjs'
    ]);
  });

  test('combines explicit targets with mined targets and de-duplicates', () => {
    const task = 'Investigate arbiters/SteveArbiter.cjs logic';
    const explicit = ['arbiters/SteveArbiter.cjs', 'core/safety/SteveRuntimeFloor.cjs'];
    const scope = inferScopeFromTask(task, explicit);
    assert.deepEqual(scope, [
      'arbiters/SteveArbiter.cjs',
      'core/safety/SteveRuntimeFloor.cjs'
    ]);
  });

  test('allows in-scope writes and blocks out-of-scope writes', () => {
    const scope = ['arbiters/SteveArbiter.cjs', 'core/safety/'];

    // In-scope exact match
    const res1 = checkWriteScope('arbiters/SteveArbiter.cjs', scope);
    assert.equal(res1.allowed, true);

    // In-scope directory match
    const res2 = checkWriteScope('core/safety/SteveScopeLeash.cjs', scope);
    assert.equal(res2.allowed, true);

    // Out-of-scope match
    const res3 = checkWriteScope('package.json', scope);
    assert.equal(res3.allowed, false);
    assert.match(res3.reason, /out of declared task scope/i);

    const res4 = checkWriteScope('SOMA/arbiter-manifest.json', scope);
    assert.equal(res4.allowed, false);
  });

  test('unscoped tasks run in permissive mode (allowed: true)', () => {
    const emptyScope = [];
    const res = checkWriteScope('any/arbitrary/file.js', emptyScope);
    assert.equal(res.allowed, true);
  });

  test('detects promised-but-dropped scope', () => {
    const scope = ['arbiters/SteveArbiter.cjs', 'core/safety/SteveScopeLeash.cjs'];
    const touched = ['arbiters/SteveArbiter.cjs'];
    const dropped = auditDroppedScope(scope, touched);
    assert.deepEqual(dropped, ['core/safety/SteveScopeLeash.cjs']);
  });
});
