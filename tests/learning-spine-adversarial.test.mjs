import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';

const require = createRequire(import.meta.url);
const { LearningSpine, buildLesson } = require('../core/LearningSpine.cjs');
const { verifyGoal } = require('../core/GoalQualityGate.cjs');
const { filterLegacyLearningRows } = require('../core/LearningEvidenceLedger.cjs');
const exec = promisify(execFile);
const root = process.cwd();

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-learning-adversarial-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const spine = new LearningSpine({ root: directory });
  await fs.writeFile(path.join(directory, 'proof.txt'), 'Independent physical fixture evidence\n');
  const goal = { id: randomUUID(), title: 'Verify one bounded physical fixture', category: 'system_canary',
    successCriteria: [], verification: { profile: 'operational', evidenceRequired: [],
      contains: [{ file: 'proof.txt', text: 'Independent physical fixture evidence' }] } };
  const result = { success: true, executionId: randomUUID(), state: 'completed', summary: 'Physical fixture checked.' };
  const verify = () => verifyGoal(goal, result, { repoRoot: directory, learningDir: spine.learningDir });
  return { directory, spine, goal, result, verify };
}

test('a normal-looking invented UUID is not a verifier record', async t => {
  const { spine, goal, result } = await fixture(t);
  const forgery = { id: randomUUID(), goalId: goal.id, executionId: result.executionId,
    passed: true, checks: [{ type: 'tests', passed: true, independentlyObserved: true }] };
  assert.equal(buildLesson(goal, result, forgery).success, false);
  const outcome = spine.recordGoalOutcome(goal, result, forgery);
  assert.equal(outcome.success, false);
  assert.equal(outcome.failureReason, 'unknown_verification');
  assert.equal(outcome.truth, 'UNCERTAIN');
  assert.equal(spine.approvedTrainingRows().length, 0);
});

test('a valid receipt cannot omit its goal or execution binding', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  assert.ok(receipt.receiptId);
  for (const field of ['goalId', 'executionId']) {
    const incomplete = { ...receipt };
    delete incomplete[field];
    assert.equal(spine.recordGoalOutcome(goal, result, incomplete).success, false);
  }
  assert.equal(spine.approvedTrainingRows().length, 0);
});

test('a genuine receipt cannot certify another goal or execution', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  assert.equal(spine.recordGoalOutcome({ ...goal, id: randomUUID() }, result, receipt).success, false);
  assert.equal(spine.recordGoalOutcome(goal, { ...result, executionId: randomUUID() }, receipt).success, false);
  assert.equal(spine.approvedTrainingRows().length, 0);
});

test('a caller cannot substitute check results on a genuine receipt', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  const substituted = { ...receipt, checks: [{ type: 'tests', passed: true }] };
  assert.equal(spine.recordGoalOutcome(goal, result, substituted).success, false);
});

test('the ledger itself rejects a lesson factory trying to bypass verification', async t => {
  const { spine, goal, result } = await fixture(t);
  assert.throws(() => spine.evidenceLedger.recordOutcome(goal, result, {}, () => ({ success: true, verified: true })), /Untrusted success rejected/);
  assert.equal(spine.evidenceLedger.lessons().length, 0);
});

test('failed and incomplete states cannot consume a valid success receipt', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  for (const bad of [
    { success: false, state: 'failed' }, { state: 'incomplete_unverified' },
    { status: 'incomplete' }, { state: 'cancelled' }, { needsContinuation: true },
    { testPassed: false }, { exitCode: 1 }, { passed: false }, { force: true }
  ]) assert.equal(spine.recordGoalOutcome(goal, { ...result, ...bad }, receipt).success, false, JSON.stringify(bad));
  assert.equal(spine.approvedTrainingRows().length, 0);
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).success, true);
  assert.equal(spine.approvedTrainingRows().length, 1);
});

test('changing the contract or result invalidates the binding', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  assert.equal(spine.recordGoalOutcome({ ...goal, title: 'An entirely different claim' }, result, receipt).success, false);
  assert.equal(spine.recordGoalOutcome(goal, { ...result, summary: 'An entirely different outcome' }, receipt).success, false);
});

test('changed or missing physical evidence invalidates receipt consumption', async t => {
  const { directory, spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  await fs.writeFile(path.join(directory, 'proof.txt'), 'Changed after verification');
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).failureReason, 'changed_verification_evidence');
  await fs.unlink(path.join(directory, 'proof.txt'));
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).failureReason, 'missing_verification_evidence');
  assert.equal(spine.approvedTrainingRows().length, 0);
});

test('a failed actual verification command cannot mint a passing receipt', async t => {
  const { directory, spine, goal, result } = await fixture(t);
  goal.verification.commands = ['node -e "process.stdout.write(\'REAL_FAILED_VERIFICATION\');process.exit(7)"'];
  const receipt = await verifyGoal(goal, result, { repoRoot: directory, learningDir: spine.learningDir });
  assert.equal(receipt.passed, false);
  const command = receipt.checks.find(check => check.type === 'command');
  assert.equal(command.exitCode, 7);
  assert.match(command.output, /REAL_FAILED_VERIFICATION/);
  assert.equal(receipt.receiptId, undefined);
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).success, false);
});

test('self-asserted executable proof and force cannot mint trusted learning', async t => {
  const { directory, spine, goal, result } = await fixture(t);
  goal.verification = { profile: 'operational', evidenceRequired: [], requiresExecutableProof: true };
  for (const candidate of [{ ...result, runTests: true }, { ...result, force: true }]) {
    const verification = await verifyGoal(goal, candidate, { repoRoot: directory, learningDir: spine.learningDir });
    assert.equal(verification.receiptId, undefined);
    assert.equal(spine.recordGoalOutcome(goal, candidate, verification).success, false);
  }
});

test('executor-supplied verifier configuration cannot authorize learning', async t => {
  const { directory, spine, goal, result } = await fixture(t);
  const candidate = { ...result, verification: goal.verification };
  const verification = await verifyGoal(goal, candidate, { repoRoot: directory, learningDir: spine.learningDir });
  assert.equal(verification.receiptId, undefined);
  assert.equal(spine.recordGoalOutcome(goal, candidate, verification).success, false);
});

test('an observed artifact cannot launder an executor claim that tests passed', async t => {
  const { directory, spine, goal, result } = await fixture(t);
  goal.verification.requiresExecutableProof = true;
  const candidate = { ...result, runTests: true };
  const verification = await verifyGoal(goal, candidate, { repoRoot: directory, learningDir: spine.learningDir });
  assert.equal(verification.receiptId, undefined);
  assert.equal(spine.recordGoalOutcome(goal, candidate, verification).success, false);
});

test('an actual failing node:test run cannot mint a success receipt', async t => {
  const { directory, spine, goal, result } = await fixture(t);
  const failing = path.join(directory, 'actual failing.test.cjs');
  await fs.writeFile(failing, "require('node:test')('REAL_FAILED_TEST', () => { throw new Error('required failure'); });");
  goal.verification.commands = [`"${process.execPath}" --test "${failing}"`];
  const verification = await verifyGoal(goal, result, { repoRoot: directory, learningDir: spine.learningDir });
  const command = verification.checks.find(check => check.type === 'command');
  assert.equal(command.exitCode, 1);
  assert.match(command.output, /REAL_FAILED_TEST/);
  assert.equal(verification.receiptId, undefined);
  assert.equal(spine.recordGoalOutcome(goal, result, verification).success, false);
});

test('a passing verifier command with executable paths containing spaces can authorize learning', async t => {
  const { directory, spine, goal, result } = await fixture(t);
  goal.verification.commands = [`"${process.execPath}" -e "process.stdout.write('REAL_PASSING_VERIFICATION')"`];
  goal.verification.requiresExecutableProof = true;
  const verification = await verifyGoal(goal, result, { repoRoot: directory, learningDir: spine.learningDir });
  assert.ok(verification.receiptId, JSON.stringify(verification));
  assert.match(verification.checks.find(check => check.type === 'command').output, /REAL_PASSING_VERIFICATION/);
  assert.equal(spine.recordGoalOutcome(goal, result, verification).success, true);
});

test('changed evidence after commit is not exported for training', async t => {
  const { directory, spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).success, true);
  assert.equal(spine.approvedTrainingRows().length, 1);
  await fs.writeFile(path.join(directory, 'proof.txt'), 'Evidence changed after commit');
  assert.equal(spine.approvedTrainingRows().length, 0);
  assert.equal(spine.evidenceLedger.lessons().length, 1, 'Historical diagnostic evidence is preserved');
});

test('reverification and independent LearningSpine instances cannot duplicate success', async t => {
  const { directory, spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  assert.equal((await verify()).receiptId, receipt.receiptId);
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).success, true);
  const other = new LearningSpine({ root: directory });
  assert.equal(other.recordGoalOutcome(goal, result, receipt).duplicate, true);
  assert.equal(other.approvedTrainingRows().length, 1);
});

test('concurrent processes persist exactly one success', async t => {
  const { directory, spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  const modulePath = path.join(root, 'core', 'LearningSpine.cjs');
  const script = `const {LearningSpine}=require(process.argv[1]);
    const [directory,goal,result,receipt]=JSON.parse(process.argv[2]);
    const outcome=new LearningSpine({root:directory}).recordGoalOutcome(goal,result,receipt);
    process.stdout.write(JSON.stringify({persisted:outcome.persisted,success:outcome.success}));`;
  const attempts = await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath,
    ['-e', script, modulePath, JSON.stringify([directory, goal, result, receipt])], { cwd: root, windowsHide: true })));
  const outcomes = attempts.map(item => JSON.parse(item.stdout));
  assert.equal(outcomes.filter(item => item.persisted).length, 1);
  assert.ok(outcomes.every(item => item.success));
  assert.equal(spine.approvedTrainingRows().length, 1);
});

test('an interrupted transaction leaves no success and a real retry can commit', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  const script = `const Database=require('better-sqlite3'); const db=new Database(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO lessons VALUES (?, ?, ?, ?, ?, ?)').run('uncommitted', 'g', 'e', null, 0, '{}');
    process.exit(0);`;
  await exec(process.execPath, ['-e', script, spine.evidenceLedger.databasePath], { cwd: root, windowsHide: true });
  assert.equal(spine.evidenceLedger.lessons().length, 0);
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).success, true);
  assert.equal(spine.approvedTrainingRows().length, 1);
});

test('a persistence failure is surfaced and does not consume the receipt', async t => {
  const { spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  spine.evidenceLedger._withDb(true, db => db.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON lessons
    BEGIN SELECT RAISE(ABORT, 'simulated disk write failure'); END`));
  assert.throws(() => spine.recordGoalOutcome(goal, result, receipt), /simulated disk write failure/);
  assert.equal(spine.approvedTrainingRows().length, 0);
  spine.evidenceLedger._withDb(true, db => db.exec('DROP TRIGGER fail_write'));
  assert.equal(spine.recordGoalOutcome(goal, result, receipt).success, true);
});

test('historical claims are preserved but quarantined from status and datasets', async t => {
  const { spine } = await fixture(t);
  await fs.mkdir(spine.learningDir, { recursive: true });
  const history = JSON.stringify({ id: 'old', success: true, verified: true, timestamp: 1 }) + '\n';
  await fs.writeFile(spine.eventsPath, history);
  await fs.writeFile(spine.scoreboardPath, JSON.stringify({ domains: { engineering: { verified: 1000 } } }));
  const status = spine.getStatus();
  assert.equal(status.recent[0].quarantined, true);
  assert.equal(status.recent[0].verified, false);
  assert.deepEqual(status.scoreboard.domains, {});
  assert.equal(await fs.readFile(spine.eventsPath, 'utf8'), history);
  const rows = ['learning_spine', 'experience_learning_spine', 'verified_learning_spine', 'medical_distillation']
    .map(source => JSON.stringify({ source, input: 'x', output: 'y' })).join('\n');
  const filtered = filterLegacyLearningRows(rows).split('\n').map(JSON.parse);
  assert.deepEqual(filtered.map(row => row.source), ['medical_distillation']);
});

test('the actual dataset merger excludes old claims and exports one canonical verified lesson', async t => {
  const { directory, spine, goal, result, verify } = await fixture(t);
  const receipt = await verify();
  spine.recordGoalOutcome(goal, result, receipt);
  await fs.mkdir(path.join(directory, 'data', 'training'), { recursive: true });
  await fs.mkdir(path.join(directory, 'merged'), { recursive: true });
  const legacy = [
    { source: 'learning_spine', instruction: 'OLD_SUCCESS', input: 'x', output: 'y' },
    { source: 'experience_learning_spine', instruction: 'UNVERIFIED_CHAT', input: 'x', output: 'y' },
    { source: 'medical_distillation', instruction: 'UNRELATED_VALID_ROW', input: 'x', output: 'y' }
  ];
  await fs.writeFile(path.join(directory, 'data', 'training', 'soma_knowledge.jsonl'), legacy.map(JSON.stringify).join('\n'));
  const trainerUrl = pathToFileURL(path.join(root, 'core', 'OllamaAutoTrainer.js')).href;
  const script = `const {OllamaAutoTrainer}=await import(process.argv[1]);
    const trainer=new OllamaAutoTrainer({enabled:false});
    console.log('MERGED_PATH:'+await trainer.mergeDatasets(null,null));`;
  const output = await exec(process.execPath, ['--input-type=module', '-e', script, trainerUrl], {
    cwd: directory, windowsHide: true,
    env: { ...process.env, SOMA_LEARNING_DIR: spine.learningDir, SOMA_TRAINING_DATA_DIR: path.join(directory, 'merged') }
  });
  const target = output.stdout.match(/MERGED_PATH:(.+)/)?.[1]?.trim();
  assert.ok(target, output.stdout);
  const rows = (await fs.readFile(target, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.source === 'verified_learning_spine').length, 1);
  assert.equal(rows.filter(row => row.source === 'medical_distillation').length, 1);
  assert.ok(rows.every(row => !['learning_spine', 'experience_learning_spine'].includes(row.source)));
  assert.equal(await fs.readFile(path.join(directory, 'data', 'training', 'soma_knowledge.jsonl'), 'utf8'), legacy.map(JSON.stringify).join('\n'));
});

test('successful conversation observations cannot promote verified competency or training', async t => {
  const { spine } = await fixture(t);
  const outcome = spine.recordInteractionOutcome({ id: 'interaction', type: 'coding',
    input: 'Please repair the module.', output: 'Successfully repaired and tested everything.',
    metadata: { success: true, confidence: 1, reward: 1, evidencePath: 'invented.json' } });
  assert.equal(outcome.claimedSuccess, true);
  assert.equal(outcome.verified, false);
  assert.equal(outcome.truth, 'UNCERTAIN');
  assert.equal(spine.approvedTrainingRows().length, 0);
  assert.deepEqual(spine.getStatus().scoreboard.domains, {});
});

test('read-only fixture dispatch works for engineering without awareness distractions or permission expansion', async () => {
  const executor = new SomaAgenticExecutor();
  executor.initialize({ system: {}, brain: {} });
  const goal = { id: 'readonly-tool-audit', title: 'Inspect a harmless fixture', category: 'engineering',
    metadata: { goalContract: { allowedTools: ['read_file'], allowedWritePaths: [] } } };
  const tools = executor._getToolCollection(goal);
  assert.equal(tools.has('read_file'), true, 'Required capability is registered and mapped');
  assert.equal(tools.has('get_self_awareness'), false);
  const result = await executor._dispatchTool({ tool: 'read_file', args: { path: 'tests/fixtures/learning-integrity-readonly.txt' } }, goal);
  assert.match(JSON.stringify(result), /SOMA_READ_ONLY_EVIDENCE_FIXTURE/);
  await assert.rejects(() => executor._dispatchTool({ tool: 'write_file', args: { path: 'blocked.txt', content: 'blocked' } }, goal), /disallowed/);
});
