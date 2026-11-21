import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { InteractiveAgenticBridge } from '../core/InteractiveAgenticBridge.js';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { SelfModificationGovernance } from '../core/SelfModificationGovernance.js';
import { SelfRepairDeployment } from '../core/SelfRepairDeployment.js';
import { ImprovementScorecard } from '../core/ImprovementScorecard.js';
import { improvementStatusReply } from '../server/discord/DiscordOperationalEvidence.js';
import { deploymentGate } from '../scripts/deploy-agency-repairs.mjs';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agency-repair-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const store = new ExecutionJobStore({ root, logger: { log() {}, warn() {} } });
    const replies = [];
    const msg = { id: 'request', channelId: 'channel', author: { id: 'owner', username: 'Owner' },
        reply: async value => { replies.push(value); return { id: 'ack', edit: async text => replies.push(text) }; } };
    return { root, store, replies, msg };
}

test('interactive duplicate deliveries and a new bridge instance never execute the same message twice', async t => {
    const { store, msg } = await fixture(t);
    let executions = 0;
    const system = { executionJobStore: store, agenticExecutor: { execute: async () => {
        executions++;
        await new Promise(resolve => setTimeout(resolve, 10));
        return { state: 'completed', verification: { passed: true }, evidence: ['build receipt'], toolsUsed: ['run_tests'] };
    } } };
    const bridge = new InteractiveAgenticBridge({ system });
    await Promise.all([bridge.handleDiscordDirective(msg, 'build a small app', { isAdmin: true }),
        bridge.handleDiscordDirective(msg, 'build a small app', { isAdmin: true })]);
    await new InteractiveAgenticBridge({ system }).handleDiscordDirective(msg, 'build a small app', { isAdmin: true });
    assert.equal(executions, 1);
    assert.equal(store.listJobs()[0].status, 'completed');
    assert.equal(store.listJobs()[0].metadata.requestedById, 'owner');
});

test('success-shaped executor text without verified evidence remains incomplete', async t => {
    const { store, msg, replies } = await fixture(t);
    const bridge = new InteractiveAgenticBridge({ system: { executionJobStore: store,
        agenticExecutor: { execute: async () => ({ success: true, state: 'completed', result: 'I fixed everything.' }) } } });
    const response = await bridge.handleDiscordDirective(msg, 'fix the conversation adapter', { isAdmin: true });
    assert.equal(response.result.success, false);
    assert.equal(store.listJobs()[0].status, 'incomplete');
    assert.equal(store.listJobs()[0].verification.passed, false);
    assert.doesNotMatch(replies.at(-1).content, /Task Completed|I fixed everything/);
    assert.match(replies.at(-1).content, /No tool call was recorded/);
});

test('a missing Discord receipt retries the reply to the original message, never the task', async t => {
    const { store, root, msg } = await fixture(t);
    let executions = 0, immediate;
    const bridge = new InteractiveAgenticBridge({system:{executionJobStore:store,agenticExecutor:{execute:async()=>{
        executions++; return {state:'incomplete',toolsUsed:[],summary:'Incomplete: reasoning only'};
    }}}});
    msg.reply = async payload => { if (typeof payload === 'string') return {id:'ack'}; immediate=payload; };
    const {goal} = await bridge.handleDiscordDirective(msg,'fix the conversation adapter',{isAdmin:true});
    assert.notEqual(store.getJob(goal.id).reporting.discord,'delivered');
    const reopened = new ExecutionJobStore({root});
    const [entry] = reopened.getOutboxEntries();
    const sent = [];
    const system = {discordArbiter:{connected:true,client:{channels:{fetch:async id=>{
        assert.equal(id,msg.channelId); return {send:async payload=>{sent.push(payload);return {id:'final-receipt'};}};
    }}}}};
    await reopened.dispatchOutboxEntry(entry,system);
    await reopened.dispatchOutboxEntry(entry,system);
    assert.equal(executions,1);
    assert.equal(sent.length,1);
    assert.equal(sent[0].reply.messageReference,msg.id);
    assert.equal(sent[0].content,immediate.content);
    assert.equal(sent[0].nonce,immediate.nonce);
    assert.equal(reopened.getJob(goal.id).reporting.discordMessageId,'final-receipt');
});

test('restart after saving an unsent terminal reply recovers only the new reply', async t => {
    const {store,root} = await fixture(t);
    for (const id of ['unsent','acknowledged','historical']) {
        store.createJob({jobId:id,task:'inspect',source:'discord',metadata:{interactiveExecution:true, sourceChannelId:'channel',sourceMessageId:'original'}});
        store.updateJob(id,{status:'incomplete',...(id !== 'historical' ? {discordFinal:{eventType:'execution_incomplete',content:'No tool call was recorded.'}} : {}),
            ...(id === 'acknowledged' ? {reporting:{discord:'delivered',discordMessageId:'sent'}} : {})});
    }
    const reopened = new ExecutionJobStore({root});
    reopened.recoverStaleJobs();
    reopened.recoverStaleJobs();
    assert.deepEqual(reopened.getOutboxEntries().map(e=>e.jobId),['unsent']);
});

test('an interrupted interactive job is reconciled as incomplete and is never blindly replayed', async t => {
    const { root, store, msg } = await fixture(t);
    let executions = 0;
    const bridge = new InteractiveAgenticBridge({ system: { executionJobStore: store,
        agenticExecutor: { execute: async () => { executions++; return { state: 'incomplete' }; } } } });
    const response = await bridge.handleDiscordDirective(msg, 'fix the conversation adapter', { isAdmin: true });
    store.updateJob(response.goal.id, { status: 'executing' });
    const restarted = new ExecutionJobStore({ root, logger: { log() {}, warn() {} } });
    restarted.recoverStaleJobs();
    const next = new InteractiveAgenticBridge({ system: { ...bridge.system, executionJobStore: restarted } });
    const duplicate = await next.handleDiscordDirective(msg, 'fix the conversation adapter', { isAdmin: true });
    assert.equal(duplicate.job.status, 'incomplete');
    assert.equal(executions, 1);
});

test('an owner cancellation cannot be converted back to completed by a late tool result', async t => {
    const { store, msg } = await fixture(t);
    let bridge;
    const system = { executionJobStore: store, agenticExecutor: { execute: async goal => {
        assert.equal(bridge.cancelSession({ channelId: 'other', userId: 'owner' }), null);
        assert.equal(bridge.cancelSession({ channelId: 'channel', userId: 'other' }), null);
        assert.equal(bridge.cancelSession({ channelId: 'channel', userId: 'owner' }), goal.id);
        return { state: 'completed', verification: { passed: true }, evidence: ['late result'] };
    } } };
    bridge = new InteractiveAgenticBridge({ system });
    await bridge.handleDiscordDirective(msg, 'fix the conversation adapter', { isAdmin: true });
    assert.equal(store.listJobs()[0].status, 'cancelled');
    assert.equal(store.listJobs()[0].verification.passed, false);
});

test('bare approvals cannot revive stale, other-user or other-bot proposals', () => {
    const bridge = new InteractiveAgenticBridge();
    const now = Date.now();
    const history = [{ authorId: 'owner', bot: false, content: 'The adapter is broken', createdAt: now - 2000 },
        { authorId: 'self', bot: true, content: 'I can fix the adapter.', createdAt: now - 1000 }];
    const context = { userId: 'owner', selfUserId: 'self', runningHistory: history };
    assert.ok(bridge.resolveTask('yes', context));
    for (const replacement of [{ ...history[1], createdAt: now - 20 * 60_000 }, { ...history[1], authorId: 'peer' }]) {
        assert.equal(bridge.resolveTask('yes', { ...context, runningHistory: [history[0], replacement] }), null);
    }
    assert.equal(bridge.resolveTask('yes', { ...context, userId: 'stranger' }), null);
    assert.equal(bridge.resolveTask('yes', { runningHistory: [] }), null);
});

test('persistent task intake uses one stable goal for concurrent and repeated deliveries', async t => {
    const { msg } = await fixture(t);
    const goals = new Map();
    let created = 0;
    const planner = { goals, createGoal: async goal => { created++; await new Promise(resolve => setTimeout(resolve, 5));
        goals.set(goal.id, { ...goal, status: 'active' }); return { success: true, goalId: goal.id }; } };
    const arbiter = new DiscordArbiter({ masterId: 'owner', goalPlanner: planner });
    await Promise.all([arbiter._handleAdminOperationalAction(msg, 'Build a small app'), arbiter._handleAdminOperationalAction(msg, 'Build a small app')]);
    await new DiscordArbiter({ masterId: 'owner', goalPlanner: planner })._handleAdminOperationalAction(msg, 'Build a small app');
    assert.equal(created, 1);
    assert.equal([...goals.values()][0].metadata.requestedById, 'owner');
});

test('model-proposed work and chat setup cannot grant execution or ownership', async t => {
    const { msg } = await fixture(t);
    let saved = false;
    const arbiter = new DiscordArbiter({ masterId: 'real-owner' });
    arbiter._saveState = async () => { saved = true; };
    msg.content = '!setup master';
    await arbiter._handleIncomingMessage(msg);
    assert.equal(arbiter.masterId, 'real-owner');
    assert.equal(saved, false);
    assert.match(await arbiter._queueAdminEngineeringGoal('Fix the adapter', null, 'channel'), /Access denied/);
});

test('a successful SSE publish does not erase failed Discord result delivery; retry sends once', async t => {
    const { store } = await fixture(t);
    store.createJob({ jobId: 'delivery', task: 'verified task', source: 'discord', metadata: { sourceChannelId: 'channel' } });
    store.updateJob('delivery', { status: 'completed', verification: { passed: true }, evidence: ['receipt'], summary: 'Tests passed.' });
    const entry = store.queueNotification('delivery', 'execution_complete');
    const system = { messageBroker: { publish: async () => {} } };
    await store.flushOutbox(system);
    assert.equal(store.getOutboxEntries()[0].status, 'pending');
    assert.equal(store.getJob('delivery').reporting.discord, 'failed');
    let sent = 0;
    system.discordArbiter = { connected: true, client: { channels: { fetch: async id => {
        assert.equal(id, 'channel'); return { send: async payload => { sent++; assert.deepEqual(payload.allowedMentions, { parse: [] }); return { id: 'actual-message' }; } };
    } } } };
    await Promise.all([store.dispatchOutboxEntry(entry, system), store.dispatchOutboxEntry(entry, system)]);
    await store.dispatchOutboxEntry(entry, system);
    assert.equal(sent, 1);
    assert.equal(store.getJob('delivery').reporting.discord, 'delivered');
});

test('replacement process cannot accept probation before its real observation deadline', async t => {
    const { root } = await fixture(t);
    const governance = new SelfModificationGovernance({ root });
    governance.records = [{ id: 'repair', status: 'probation', deployment: { status: 'succeeded' },
        probationEndsAt: new Date(Date.now() + 60_000).toISOString() }];
    governance._probationDependenciesReady = () => assert.fail('Must not evaluate early');
    assert.equal((await governance.evaluateProbation('repair')).evaluationReason, 'probation_observation_window_pending');
    assert.equal(governance.records[0].status, 'probation');
});

test('automatic deployment waits for unrelated work, but not its own awaiting-deployment experiment', async t => {
    const { root } = await fixture(t);
    let requests = 0;
    const record = { id: 'repair', goalId: 'repaired-goal', status: 'probation', promotedAt: new Date(Date.now() - 60000).toISOString(),
        deployment: { manifest: 'deploy/manifest.json', status: 'pending' } };
    const governance = { root, records: [record], _persist: async () => {}, appendLedger: async () => {} };
    const system = { asiKernel: { getStatus: () => ({ busy: true }) }, selfEvolutionDirector: { getStatus: () => ({ active: [{ goalId: 'repaired-goal' }] }) } };
    const deployment = new SelfRepairDeployment({ governance, system,
        inspectResources: async () => ({ safe: true }),
        fetchImpl: async url => ({ ok: true, json: async () => url.endsWith('/ping') ? { deployment_contract_version: 2 } : (++requests, { promotion_id: 'repair' }) }) });
    t.after(() => deployment.stop());
    await deployment.tick();
    assert.equal(requests, 0);
    system.asiKernel.getStatus = () => ({ busy: false });
    await deployment.tick();
    assert.equal(requests, 1);
    assert.equal(record.deployment.status, 'requested');
});

test('retention metrics require deployed, accepted and measured RSI evidence and retract live rollback', async t => {
    const { root } = await fixture(t);
    const promotion = { id: 'repair', status: 'accepted', goalId: 'goal', asiCycleId: 'cycle', commit: 'version',
        acceptedAt: new Date().toISOString(), deployment: { status: 'succeeded', receipt: { status: 'succeeded' } },
        contractResult: { passed: true } };
    const system = { selfModificationGovernance: { records: [promotion] } };
    const card = new ImprovementScorecard({ root, system });
    await card.registerPromotion(promotion);
    assert.equal(card.getStatus().summary.verifiedRetainedRsi, 0);
    await card.recordExperimentEvaluation({ id: 'experiment', cycleId: 'cycle', state: 'promoted', governancePromotions: ['repair'],
        comparison: { fixedSuite: true, checksPassed: true, executableDelta: .1 } });
    assert.equal(card.getStatus().summary.verifiedRetainedRsi, 1);
    promotion.deployment.status = 'rollback_pending';
    assert.equal(card.getStatus().summary.verifiedRetainedRsi, 0);
    await card.syncPromotions();
    const restarted = new ImprovementScorecard({ root });
    await restarted.initialize();
    clearInterval(restarted._timer);
    assert.equal(restarted.getStatus().summary.verifiedRetainedRsi, 0);
    assert.equal(restarted.getStatus().summary.originUnclassified, 1);
});

test('a historical successful-cycle counter cannot masquerade as retained improvement', () => {
    const reply = improvementStatusReply({ asiKernel: { getStatus: () => ({ successCycles: 1000 }) },
        selfEvolutionDirector: { getStatus: () => ({ active: [], recent: [] }) } });
    assert.match(reply, /Retained verified RSI improvements: unavailable/);
    assert.match(reply, /does not prove retention/);
});

test('operator deployment refuses missing health, an active experiment or conversation', () => {
    const healthy = { asi: { kernel: { busy: false }, selfEvolution: { active: [] } },
        executor: { success: true, executing: false }, discord: { conversationJobs: { pending: 0 } },
        resources: { version: 1, safe: true, checkedAt: Date.now() } };
    assert.equal(deploymentGate(healthy), true);
    assert.equal(deploymentGate({ ...healthy, asi: {} }), false);
    assert.equal(deploymentGate({ ...healthy, asi: { ...healthy.asi, selfEvolution: { active: [{ id: 'active' }] } } }), false);
    assert.equal(deploymentGate({ ...healthy, discord: { conversationJobs: { pending: 1 } } }), false);
});

test('a thrown read-only inspection ends its durable job as failed', async t => {
    const { store, msg } = await fixture(t);
    const arbiter = new DiscordArbiter({ masterId: 'owner', system: { executionJobStore: store,
        agenticExecutor: { forkReadOnlyInspection: () => ({ execute: async () => { throw new Error('tool offline'); } }) } } });
    const result = await arbiter._runVerifiedDiscordTask('list folders', {}, msg);
    assert.equal(result.success, false);
    assert.equal(store.getJob(result.jobId).status, 'failed');
});
