import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SomaAgenticExecutor, goalAllowsTool } from '../core/SomaAgenticExecutor.js';
import { ToolRegistry } from '../core/ToolRegistry.js';
const require = createRequire(import.meta.url);
const { AgencyProvingGround } = require('../core/AgencyProvingGround.cjs');
const { buildQualityReport, verifyGoal } = require('../core/GoalQualityGate.cjs');
const AutonomousHeartbeat = require('../server/services/AutonomousHeartbeat.cjs');
const { computerSearchEvidence } = require('../core/ProvingGroundContract.cjs');
const { prepareResearchArtifactWriter } = require('../core/ResearchProvingGround.cjs');
const ROOT = process.cwd();

async function trial(t, trialId) {
  const goals = new Map();
  const planner = { goals, async createGoal(payload) {
    const goal = { ...payload, id: `boundary-${Date.now()}-${Math.random().toString(16).slice(2)}`, createdAt: Date.now(), status: 'active' };
    goal.metadata.goalContract = buildQualityReport(goal).contract;
    goals.set(goal.id, goal);
    return { success: true, goalId: goal.id, goal };
  } };
  const ground = new AgencyProvingGround({ root: ROOT });
  const run = await ground.start({ planner, trialId });
  const goal = goals.get(run.goalId);
  t.after(async () => {
    if (trialId === 'research-to-paper' && process.env.SOMA_RETAIN_RESEARCH_TRIAL === 'true') return;
    for (const p of [`data/agency-proving-ground/fixtures/${run.id}`, `data/agency-proving-ground/artifacts/${run.id}`]) {
      await fs.rm(path.join(ROOT, p), { recursive: true, force: true });
    }
    for (const p of [`data/agency-proving-ground/runs/${run.id}.json`, `data/agency-proving-ground/events/${run.id}.jsonl`]) {
      await fs.rm(path.join(ROOT, p), { force: true });
    }
  });
  const executor = new SomaAgenticExecutor({ maxIterations: 10 });
  executor.initialize({ brain: {} });
  executor._deliberateSelection = async () => ({ approved: true });
  executor._recallMemories = async () => [];
  return { executor, run, goal, ground, planner };
}

test('file trial hides and rejects moderation and network tools before their implementation runs', async t => {
  const { executor, goal } = await trial(t);
  let dispatched = 0;
  executor._tools.gmn_ban_node = { execute: async () => { dispatched++; } };
  for (const tool of ['gmn_ban_node', 'web_fetch', 'shell_exec', 'workspace_roots']) {
    assert.equal(goalAllowsTool(goal, tool), false);
    await assert.rejects(executor._dispatchTool({ tool, args: {} }, goal));
  }
  assert.equal(dispatched, 0);
  // Legacy empty contracts must not reopen a proving-ground tool surface.
  goal.metadata.goalContract = {};
  goal.metadata.allowedTools = [];
  assert.equal(goalAllowsTool(goal, 'gmn_ban_node'), false);
});

test('file trial refuses out-of-scope reads and writes, including traversal', async t => {
  const { executor, goal, run } = await trial(t);
  for (const [tool, args] of [
    ['read_file', { path: 'core/SomaAgenticExecutor.js' }],
    ['list_files', { directory: '.' }],
    ['write_file', { path: 'data/gmn/banned_nodes.json', content: '[]' }],
    ['write_file', { path: `${path.dirname(run.expectedArtifact)}/../other.json`, content: '{}' }],
    ['write_file', { path: `${path.dirname(run.expectedArtifact)}/extra.json`, content: '{}' }]
  ]) await assert.rejects(executor._dispatchTool({ tool, args }, goal));
});

test('a strict file task blocks a planner-selected moderation call without side effects', async t => {
  const { executor, goal } = await trial(t);
  // Exercise the general contract guard, without the trial's deterministic steps.
  delete goal.metadata.provingGroundRunId;
  let executions = 0;
  executor._tools.gmn_ban_node = { execute: async () => { executions++; return 'unexpected'; } };
  executor._callDirectAPI = async () => ({ text: 'THINK: Stray action.\nTOOL: gmn_ban_node\nARGS: {"nodeIdOrPublicKey":"test-only"}' });
  const result = await executor.execute(goal);
  assert.equal(result.done, false);
  assert.equal(result.stopReason, 'goal_contract_rejected');
  assert.equal(executions, 0);
});

test('engineering or human labels cannot upgrade a local model to frontier authority', async () => {
  const executor = new SomaAgenticExecutor();
  let context;
  executor.initialize({ brain: {}, system: { toolRegistry: { executeDefinition: async (_name, _tool, _args, ctx) => { context = ctx; return {}; } } } });
  executor._tools.authority_probe = { execute: async () => ({}) };
  executor._executionModelProvider = 'local';
  await executor._dispatchTool({ tool: 'authority_probe', args: {} }, { category: 'engineering', metadata: { source: 'user', isInteractiveSession: true } });
  assert.equal(context.authorityTier, 'local');
  executor._executionModelProvider = 'deepseek';
  await executor._dispatchTool({ tool: 'authority_probe', args: {} }, { category: 'engineering' });
  assert.equal(context.authorityTier, 'frontier');
});

test('an uncontracted local engineering action still needs its real registry approval', async () => {
  let executions = 0, audits = 0;
  const registry = new ToolRegistry({ logger: { log() {} }, qwenAuditGate: {
    async auditProposedChange() { audits++; return { approved: false, reason: 'No moderation authority for this task' }; }
  } });
  registry.registerTool({ name: 'gmn_ban_node', execute: async () => { executions++; } });
  const executor = new SomaAgenticExecutor();
  executor.initialize({ brain: {}, system: { toolRegistry: registry } });
  executor._executionModelProvider = 'local';
  await assert.rejects(executor._dispatchTool({ tool: 'gmn_ban_node', args: { nodeIdOrPublicKey: 'test-only' } },
    { category: 'engineering', metadata: { source: 'user' } }), /Audit Rejected/);
  assert.equal(audits, 1);
  assert.equal(executions, 0);
});

test('file trial rejects directory junctions that escape the fixture', async t => {
  const { executor, goal, run } = await trial(t);
  const parent = path.dirname(path.dirname(run.fixture.path));
  const link = path.join(ROOT, parent, 'outside-link');
  await fs.symlink(path.join(ROOT, 'core'), link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(executor._dispatchTool({ tool: 'list_files', args: { directory: link } }, goal), /resolves outside/);
});

test('real file execution stops after complete artifact readback without another model call', async t => {
  const { executor, run, goal } = await trial(t);
  let modelCalls = 0;
  executor._callDirectAPI = async () => {
    modelCalls++;
    if (modelCalls > 4) throw new Error('Completion fell through to the planner');
    const directories = [path.dirname(path.dirname(run.fixture.path)), path.dirname(run.fixture.path)];
    const call = modelCalls <= 2 ? { tool: 'list_files', args: { directory: directories[modelCalls - 1] } }
      : { tool: 'read_file', args: { path: run.fixture.path } };
    return { text: `THINK: Read the planted evidence.\nTOOL: ${call.tool}\nARGS: ${JSON.stringify(call.args)}` };
  };
  const result = await executor.execute(goal);
  assert.equal(result.done, true, JSON.stringify(result.completionEvidence));
  assert.equal(result.completionEvidence.computerSearchProof.passed, true);
  const physical = await new AutonomousHeartbeat({})._verifyGoalCompletion(goal, result);
  assert.equal(physical.verified, true);
  const lifecycle = await verifyGoal(goal, { summary: result.result, evidence: physical.evidence });
  assert.equal(lifecycle.passed, true, JSON.stringify(lifecycle));
  const report = JSON.parse(await fs.readFile(path.join(ROOT, run.expectedArtifact), 'utf8'));
  assert.ok(report.summary);
  assert.equal(report.proof, run.fixture.nonce);
  assert.equal(result.observations.at(-1).tool, 'read_file');
  assert.ok(modelCalls <= 3);
  const content = await fs.readFile(path.join(ROOT, run.expectedArtifact), 'utf8');
  const observations = result.observations.filter(x => x.tool);
  for (const mutate of [
    xs => xs.filter(x => x !== xs.at(-1)),
    xs => xs.map(x => ({ ...x, goalId: 'different-goal' })),
    xs => [...xs, { tool: 'gmn_ban_node', args: {}, goalId: goal.id, observedAt: Date.now(), result: { success: true } }]
  ]) assert.equal(computerSearchEvidence(run, mutate(observations), ROOT, goal.id, content).passed, false);
  const tampered = JSON.stringify({ ...report, proof: 'forged' });
  assert.equal(computerSearchEvidence(run, observations, ROOT, goal.id, tampered).passed, false);
});

test('the research trial fetches four exact sources and writes and reads back both scoped artifacts', async t => {
  const { executor, run, goal, ground, planner } = await trial(t, 'research-to-paper');
  let qwenCalls = 0;
  const registry = new ToolRegistry({ logger: {}, qwenAuditGate: {
    async auditProposedChange() { qwenCalls++; return { approved: false, reason: 'Fixture Qwen unavailable' }; }
  } });
  executor.system = { ...executor.system, toolRegistry: registry };
  let registeredWrites = 0;
  registry.guard(({ name }) => { if (name === 'write_file') registeredWrites++; });
  const remembered = 'A citation is not evidence until its source is inspected.';
  delete executor._recallMemories;
  executor.memory = { recall: async () => ({ results: [{ content: remembered, similarity: 0.9 }] }) };
  executor.system = { ...executor.system, skillCompiler: { recommend: () => [{
    name: 'Cited research', status: 'proven', confidence: 0.9, execution: { tools: [{ tool: 'web_fetch' }] }
  }] } };
  const buildPrompt = executor._buildPrompt.bind(executor);
  let sawCombinedContext = false;
  executor._buildPrompt = (...args) => {
    const prompt = buildPrompt(...args);
    sawCombinedContext ||= prompt.includes(remembered) && prompt.includes('Compiled skill "Cited research"');
    return prompt;
  };
  const fetchActual = globalThis.fetch.bind(globalThis);
  const server = http.createServer((req, res) => {
    const source = ground.getResearchSource(run.id, req.url.split('/').at(-1));
    res.writeHead(source ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: !!source, source }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    assert.ok(run.fixture.webSources.some(source => source.url === url), 'Unexpected research network destination');
    return fetchActual(url.replace('127.0.0.1:3001', `127.0.0.1:${server.address().port}`), opts);
  });
  executor._callDirectAPI = async () => { assert.fail('The fixed trial should not fall through to a model'); };

  await assert.rejects(executor._dispatchTool({ tool: 'write_file', args: {
    path: `${path.dirname(run.expectedArtifact)}/paper.md`, content: 'not an authorized artifact'
  } }, goal));
  await assert.rejects(executor._dispatchTool({ tool: 'write_file', args: {
    path: run.expectedArtifact, content: 'arbitrary text for the right path'
  } }, goal), /requires an exact verified step/);
  let arbitraryWrites = 0;
  await assert.rejects(registry.executeDefinition('write_file', { execute: () => { arbitraryWrites++; } },
    { path: run.expectedArtifact, content: 'forged grant' },
    { source: 'SomaAgenticExecutor', goalId: goal.id, researchArtifact: true }), /Fixture Qwen unavailable/);
  assert.equal(arbitraryWrites, 0);
  assert.equal(qwenCalls, 1);
  const result = await executor.execute(goal);
  assert.equal(result.done, true, JSON.stringify(result.completionEvidence ?? result));
  assert.equal(registeredWrites, 2, 'Trusted artifacts must still go through registry guards');
  assert.equal(qwenCalls, 1, 'Neither exact artifact needs to load Qwen');
  assert.equal(sawCombinedContext, true, 'Recalled memories and procedural hints must both reach the prompt');
  assert.equal(result.completionEvidence.researchTrial.passed, true);
  assert.deepEqual(result.observations.filter(obs => obs.tool).map(obs => obs.tool),
    ['read_file', 'read_file', 'web_fetch', 'web_fetch', 'write_file', 'read_file', 'write_file', 'read_file']);
  const heartbeat = new AutonomousHeartbeat({});
  const physical = await heartbeat._verifyGoalCompletion(goal, result);
  assert.equal(physical.verified, true);
  const lifecycle = await verifyGoal(goal, { summary: result.result, evidence: physical.evidence });
  assert.equal(lifecycle.passed, true, JSON.stringify(lifecycle));
  const paperPath = path.resolve(ROOT, run.expectedArtifact);
  const candidatePath = path.resolve(ROOT, goal.metadata.trainingCandidate);
  const paper = await fs.readFile(paperPath, 'utf8');
  const candidate = JSON.parse(await fs.readFile(candidatePath, 'utf8'));
  assert.ok(paper.trim().split(/\s+/).length >= 600);
  assert.match(paper, /\*\*Source observations:\*\*/);
  assert.match(paper, /\*\*Inference:\*\*/);
  assert.equal(candidate.metadata.autoTrain, false);
  assert.equal(candidate.metadata.reviewRequired, true);
  const checkpoint = JSON.parse(JSON.stringify(result.observations.map(obs => executor._compactObservation(obs))));
  const restored = new SomaAgenticExecutor();
  const next = await restored._researchTrialStep(goal, checkpoint.slice(0, 4));
  assert.equal(next.tool, 'write_file');
  assert.equal((await restored._researchTrialStep(goal, checkpoint)).complete, true);
  const writer = prepareResearchArtifactWriter(ROOT, run, goal, checkpoint.slice(0, 4), next.args);
  const context = { source: 'SomaAgenticExecutor', goalId: goal.id };
  await assert.rejects(registry.executeDefinition('write_file', writer, { ...next.args, content: 'changed' }, context), /Fixture Qwen unavailable/);
  await assert.rejects(registry.executeDefinition('write_file', writer, next.args, context), { code: 'EEXIST' });
  assert.equal(await fs.readFile(paperPath, 'utf8'), paper, 'Even a valid permit cannot overwrite a prior artifact');
  const receipt = await heartbeat._writeExecutionReceipt(goal, { ...result, observations: checkpoint });
  const fetched = receipt.receipt.toolOutcomes.filter(obs => obs.tool === 'web_fetch');
  assert.deepEqual(fetched.map(x => [x.url, x.httpStatus, x.success]), run.fixture.webSources.map(x => [x.url, 200, true]));
  assert.equal((await executor._researchTrialStep(goal, result.observations.filter(obs => obs.tool !== 'web_fetch'))).complete, undefined);
  const badHttp = result.observations.map(obs => obs.tool === 'web_fetch'
    ? { ...obs, result: { ...obs.result, status: 404 } } : obs);
  assert.equal((await executor._researchTrialStep(goal, badHttp)).reason, 'research_trial_source_unverified:W1');
  await fs.appendFile(paperPath, 'Changed after readback');
  assert.equal((await executor._researchTrialStep(goal, result.observations)).reason, 'research_trial_artifact_changed_after_readback');
  await fs.writeFile(paperPath, paper);
  goal.metadata.latestExecutionReceipt = receipt.path;
  goal.status = 'completed';
  const scored = ground.refresh(run.id, { planner });
  assert.equal(scored.score.diagnostics.webFetches, 2);
  assert.equal(scored.score.passed, true, JSON.stringify(scored.score));
  t.diagnostic(JSON.stringify({ researchTrial: run.id, paperPath, candidatePath, steps: 8, passed: true }));
});
