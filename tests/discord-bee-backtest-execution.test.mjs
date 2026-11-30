import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { ToolRegistry } from '../core/ToolRegistry.js';
import { runBreezyPaperBacktest } from '../server/trading/BeePaperBacktest.js';
import { isBreezyBacktestRequest, isDirectedBacktestRequest } from '../server/discord/DiscordBeeTaskPolicy.js';
import { queueBreezyBacktest, redactBacktestText } from '../server/discord/DiscordBeeBacktestJob.js';
import { classifyTurnIntent, INTENT_TYPES } from '../server/discord/DiscordTurnPolicy.js';
import { sendMaxPeerMessage } from '../server/discord/MaxPeerMessage.js';
import { guardUnverifiedExecutionReply } from '../server/discord/DiscordExecutionClaimGuard.js';

function historicalBars(count = 840) {
    const start = Date.UTC(2026, 7, 1);
    return Array.from({ length: count }, (_, index) => {
        const close = 120 + index * 0.02 + Math.sin(index / 16) * 2;
        return { timestamp: start + index * 3_600_000, open: close - 0.1,
            high: close + 0.8, low: close - 0.8, close, volume: 100 + index };
    });
}

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-bee-backtest-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return { root, bars: historicalBars(), provenance: { symbol: 'SOL-USD', timeframe: '1H', venue: 'test_spot_fixture' } };
}

test('Discord backtest intent is explicit; general trading discussion is not executable', () => {
    assert.equal(isBreezyBacktestRequest('Run a paper backtest on Breezy Bee and compare the baseline'), true);
    assert.equal(isDirectedBacktestRequest('Yeah run some backtests and see if we need to tweak'), true);
    assert.equal(isBreezyBacktestRequest('Breezy Bee is losing money; what do you think?'), false);
    assert.equal(classifyTurnIntent('Run backtests on Breezy Bee').intent, INTENT_TYPES.NEW_TASK);
});

test('Breezy proxy experiment persists contract, per-step receipts, and verified comparison without touching an active ledger', async t => {
    const { root, bars, provenance } = await fixture(t);
    const activeLedger = path.join(root, 'data', 'trading', 'soma_bee_ledger.json');
    await fs.mkdir(path.dirname(activeLedger), { recursive: true });
    await fs.writeFile(activeLedger, '{"sentinel":"unchanged"}');
    const result = await runBreezyPaperBacktest({ root, bars, provenance, jobId: 'test-job-123', experimentId: 'test-exp-123', now: bars.at(-1).timestamp + 3_600_000 });
    const contract = JSON.parse(await fs.readFile(result.contractPath, 'utf8'));
    const steps = JSON.parse(await fs.readFile(result.stepsPath, 'utf8'));
    const report = JSON.parse(await fs.readFile(result.artifactPath, 'utf8'));
    assert.equal(contract.mode, 'paper_backtest');
    assert.equal(contract.deploymentAllowed, false);
    assert.equal(contract.candidateConfigs.length, 5);
    assert.equal(steps.length, 12);
    assert.ok(steps.every(step => step.status === 'completed' && step.startedAt && step.completedAt));
    assert.equal(report.runs.length, 6);
    assert.equal(report.verification.passed, true);
    assert.equal(report.verification.historicalLayaReplay, false);
    assert.equal(report.verification.promotionEligible, false);
    assert.equal(report.verification.sourceIntegrityPassed, true);
    assert.equal(report.verification.sourceFreshnessPassed, true);
    assert.equal(report.trainTestSplit.method, 'chronological');
    assert.equal(await fs.readFile(activeLedger, 'utf8'), '{"sentinel":"unchanged"}');
});

test('A durable Discord job queues, invokes the registered tool, and ends with artifact evidence', async t => {
    const { root, bars, provenance } = await fixture(t);
    const store = new ExecutionJobStore({ root });
    const registry = new ToolRegistry({ logger: { log() {}, error() {} } });
    registry.registerTool({ name: 'bee_paper_backtest', execute: args => runBreezyPaperBacktest({ ...args, root, bars, provenance, now: bars.at(-1).timestamp + 3_600_000 }) });
    const { job, run } = queueBreezyBacktest({ store, registry,
        request: 'Run Breezy Bee backtests. api_key=sk-abcdefghijklmnopqrstuvwxyz',
        channelId: 'test-channel', messageId: 'discord-message-1' });
    assert.equal(job.mode, 'paper_backtest');
    assert.equal(job.metadata.authorization.authorized, true);
    assert.equal(job.metadata.authorization.modificationsAllowed, false);
    assert.doesNotMatch(JSON.stringify(job), /sk-abcdefghijklmnopqrstuvwxyz/);
    const final = await run;
    assert.equal(final.status, 'completed');
    assert.equal(final.verification.passed, true);
    assert.ok(final.evidence.some(item => String(item).endsWith('comparison.json')));
    assert.ok(store.getEvents(job.jobId).some(event => event.type === 'tool_started'));
    assert.ok(store.getEvents(job.jobId).some(event => event.type === 'tool_finished' && event.success));
    assert.equal(final.metadata.promotionEligible, false);
    assert.equal(await fs.stat(final.metadata.artifactPath).then(stat => stat.size > 0), true);
});

test('Discord mention and contextual follow-up route to the real job, not a plan-only model reply', async t => {
    const { root, bars, provenance } = await fixture(t);
    const store = new ExecutionJobStore({ root });
    const registry = new ToolRegistry({ logger: { log() {}, error() {} } });
    registry.registerTool({ name: 'bee_paper_backtest', execute: args => runBreezyPaperBacktest({ ...args, root, bars, provenance, now: bars.at(-1).timestamp + 3_600_000 }) });
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const arbiter = new DiscordArbiter({ masterId: 'owner', system: { executionJobStore: store, toolRegistry: registry } });
    arbiter._recordDiscordInteraction = async () => {};
    arbiter.readMessages = async () => [{ id: 'prior', authorId: 'owner', content: 'Breezy Bee is underperforming', createdAt: Date.now() }];
    const replies = [];
    const msg = { id: 'discord-2', channelId: 'bee-channel', author: { id: 'owner', username: 'Undeca' },
        reply: async value => { replies.push(value); return { id: `reply-${replies.length}` }; } };
    const routed = await arbiter._handleDiscordCommand(msg, 'Yeah run some backtests and see if we need to tweak, please.');
    assert.equal(routed.handled, true);
    assert.match(replies[0], /Created Breezy paper-backtest job/);
    assert.match(replies[0], /State: (queued|executing)/);
    assert.doesNotMatch(replies[0], /Would you like me to proceed|I.ll get started/i);
    const job = store.listJobs({ limit: 1 })[0];
    assert.equal(job.mode, 'paper_backtest');
    for (let index = 0; index < 100 && !['completed', 'failed'].includes(store.getJob(job.jobId).status); index++) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(store.getJob(job.jobId).status, 'completed');
    assert.match(await arbiter._buildStateAwareStatusReply('How is the Breezy backtest?', msg), new RegExp(job.jobId));
});

test('No durable job/tool means Discord reports unavailable, never that execution started', async () => {
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const arbiter = new DiscordArbiter({ masterId: 'owner', system: {} });
    const replies = [];
    const msg = { id: 'missing-tool', channelId: 'bee-channel', author: { id: 'owner' }, reply: async text => replies.push(text) };
    const routed = await arbiter._handleDiscordCommand(msg, 'Run backtests on Breezy Bee');
    assert.equal(routed.handled, true);
    assert.match(replies[0], /unavailable.*No job was started/i);
    assert.doesNotMatch(replies[0], /created|executing/i);
});

test('Discord acknowledgment failure does not deny an already-created backtest job', async t => {
    const { root } = await fixture(t);
    const store = new ExecutionJobStore({ root });
    const registry = new ToolRegistry({ logger: { log() {}, error() {} } });
    registry.registerTool({ name: 'bee_paper_backtest', execute: async () => { throw new Error('fixture backtest failed'); } });
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const arbiter = new DiscordArbiter({ masterId: 'owner', system: { executionJobStore: store, toolRegistry: registry } });
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    const msg = { id: 'discord-ack-failed', channelId: 'bee-channel', author: { id: 'owner' },
        reply: async value => { replies.push(value); throw new Error('Discord unavailable'); } };
    const result = await arbiter._handleBreezyPaperBacktest(msg, 'Run Breezy Bee backtests');
    assert.equal(result.handled, true);
    const job = store.listJobs({ limit: 1 })[0];
    assert.ok(job?.jobId);
    assert.ok(replies.some(reply => String(reply).includes(job.jobId)));
    assert.ok(replies.every(reply => !String(reply).includes('No execution was claimed')));
});

test('Failed tool execution is terminal and reports the exact step without a completed claim', async t => {
    const { root } = await fixture(t);
    const store = new ExecutionJobStore({ root });
    const registry = { execute: async () => { throw new Error('historical cache unavailable'); } };
    const { job, run } = queueBreezyBacktest({ store, registry, request: 'Run Breezy Bee backtests', channelId: 'c', messageId: 'm' });
    const final = await run;
    assert.equal(final.status, 'failed');
    assert.equal(final.stopReason, 'backtest_execution_failed');
    assert.match(final.summary, /historical cache unavailable/);
    assert.match(final.nextStep, /retry a bounded paper experiment/i);
    assert.equal(final.verification.passed, false);
    assert.equal(store.getJob(job.jobId).status, 'failed');
});

test('ExecutionJobStore toolResults are a snapshot, preventing repeated history amplification', async t => {
    const { root } = await fixture(t);
    const store = new ExecutionJobStore({ root });
    const { jobId } = store.createJob({ jobId: 'snapshot-test-123', task: 'inspect' });
    for (let index = 1; index <= 100; index++) {
        store.updateJob(jobId, { toolResults: Array.from({ length: index }, (_, step) => ({ step: step + 1 })) });
    }
    assert.equal(store.getJob(jobId).toolResults.length, 100);
});

test('credential redaction covers provider keys and bearer tokens', () => {
    const safe = redactBacktestText('api_key=sk-abcdefghijklmnopqrstuvwxyz Bearer abc123 secret: xyz');
    assert.doesNotMatch(safe, /sk-abcdefghijklmnopqrstuvwxyz|abc123|xyz/);
});

test('Image provider timeout creates a durable failed job and no delivered-artifact claim', async t => {
    const { root } = await fixture(t);
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const originalGenerate = imageEngine.generate;
    imageEngine.generate = async () => { throw new Error('Inference request deadline exceeded'); };
    t.after(() => { imageEngine.generate = originalGenerate; });
    const store = new ExecutionJobStore({ root });
    const arbiter = new DiscordArbiter({ masterId: 'owner', imageReceiptRoot: root, system: { executionJobStore: store } });
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    await arbiter._replyWithGeneratedImage({ id: 'image-request-1', channelId: 'c', author: { id: 'owner', username: 'Undeca' },
        reply: async text => { replies.push(text); return { id: 'reply' }; } }, 'a magical spell');
    const job = store.getJob('image-image-request-1');
    assert.equal(job.status, 'failed');
    assert.equal(job.stopReason, 'timeout');
    assert.equal(job.metadata.attachmentDelivered, false);
    assert.match(replies[0], /could not generate.*job/i);
    assert.doesNotMatch(replies[0], /Here (?:it|you) (?:is|go)/i);
});

test('Image provider 500 retries once, then records a terminal failure', async t => {
    const { root } = await fixture(t);
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const originalGenerate = imageEngine.generate;
    let attempts = 0;
    imageEngine.generate = async () => { attempts++; throw new Error('Image endpoint failed: 500 Internal Server Error'); };
    t.after(() => { imageEngine.generate = originalGenerate; });
    const store = new ExecutionJobStore({ root });
    const arbiter = new DiscordArbiter({ masterId: 'owner', imageReceiptRoot: root, system: { executionJobStore: store } });
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    await arbiter._replyWithGeneratedImage({ id: 'image-request-500', channelId: 'c', author: { id: 'owner' },
        reply: async value => { replies.push(value); return { id: 'text' }; } }, 'warrior squirrel');
    const job = store.getJob('image-image-request-500');
    assert.equal(attempts, 2);
    assert.equal(job.status, 'failed');
    assert.equal(job.stopReason, 'provider_500');
    assert.equal(job.metadata.attempts, 2);
    assert.equal(job.metadata.attachmentDelivered, false);
    assert.doesNotMatch(replies.join(' '), /Here (?:it|you) (?:is|go)/i);
});

test('Discord image generation fails closed when no real renderer is configured', async t => {
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const names = ['BONSAI_IMAGE_ENDPOINT', 'SOMA_IMAGE_ENDPOINT', 'BONSAI_IMAGE_COMMAND', 'SOMA_IMAGE_COMMAND'];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    for (const name of names) delete process.env[name];
    t.after(() => { for (const name of names) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
    } });
    await assert.rejects(imageEngine.generate({ prompt: 'a warrior squirrel', title: 'renderer-required-test',
        skipArtDirector: true, creativeCouncil: false, requireRealRenderer: true, provider: 'auto' }),
    /No real image renderer is configured/);
});

test('An automatic renderer HTTP 500 is not converted into fallback art for Discord', async t => {
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const originalFetch = globalThis.fetch;
    const originalEndpoint = process.env.SOMA_IMAGE_ENDPOINT;
    const originalBonsaiEndpoint = process.env.BONSAI_IMAGE_ENDPOINT;
    process.env.SOMA_IMAGE_ENDPOINT = 'https://image-test.invalid/render';
    delete process.env.BONSAI_IMAGE_ENDPOINT;
    globalThis.fetch = async () => new Response('renderer failed', { status: 500 });
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalEndpoint === undefined) delete process.env.SOMA_IMAGE_ENDPOINT;
        else process.env.SOMA_IMAGE_ENDPOINT = originalEndpoint;
        if (originalBonsaiEndpoint === undefined) delete process.env.BONSAI_IMAGE_ENDPOINT;
        else process.env.BONSAI_IMAGE_ENDPOINT = originalBonsaiEndpoint;
    });
    await assert.rejects(imageEngine.generate({ prompt: 'a warrior squirrel', title: 'renderer-500-test',
        skipArtDirector: true, creativeCouncil: false, requireRealRenderer: true, provider: 'auto' }),
    /Image endpoint failed: 500/);
});

test('Discord refuses a synthetic fallback card even if it is a valid PNG', async t => {
    const { root } = await fixture(t);
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const imagePath = path.join(root, 'fallback.png');
    await fs.writeFile(imagePath, await sharp({ create: { width: 32, height: 32, channels: 4, background: '#554433' } }).png().toBuffer());
    const originalGenerate = imageEngine.generate;
    imageEngine.generate = async () => ({ provider: 'fallback-soma-card', image: { path: imagePath } });
    t.after(() => { imageEngine.generate = originalGenerate; });
    const store = new ExecutionJobStore({ root });
    const arbiter = new DiscordArbiter({ masterId: 'owner', imageReceiptRoot: root, system: { executionJobStore: store } });
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    await arbiter._replyWithGeneratedImage({ id: 'fallback-image', channelId: 'c', author: { id: 'owner' },
        reply: async value => { replies.push(value); return { id: 'text' }; } }, 'a warrior squirrel');
    const job = store.getJob('image-fallback-image');
    assert.equal(job.status, 'failed');
    assert.equal(job.stopReason, 'renderer_unavailable');
    assert.equal(job.metadata.attachmentDelivered, false);
    assert.ok(replies.every(reply => typeof reply === 'string'));
    assert.match(replies[0], /could not generate/i);
});

test('Discord does not upload an image rejected by visual subject review', async t => {
    const { root } = await fixture(t);
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const imagePath = path.join(root, 'wrong-subject.png');
    await fs.writeFile(imagePath, await sharp({ create: { width: 32, height: 32, channels: 4, background: '#443355' } }).png().toBuffer());
    const originalGenerate = imageEngine.generate;
    imageEngine.generate = async () => ({ provider: 'bonsai-http', image: { path: imagePath },
        creativeCouncil: { enabled: true, status: 'vision_grounded', verified: true, approved: false, subjectPresent: false } });
    t.after(() => { imageEngine.generate = originalGenerate; });
    const store = new ExecutionJobStore({ root });
    const arbiter = new DiscordArbiter({ masterId: 'owner', imageReceiptRoot: root, system: { executionJobStore: store } });
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    await arbiter._replyWithGeneratedImage({ id: 'wrong-subject-image', channelId: 'c', author: { id: 'owner' },
        reply: async value => { replies.push(value); return { id: 'text' }; } }, 'a warrior squirrel');
    const job = store.getJob('image-wrong-subject-image');
    assert.equal(job.status, 'failed');
    assert.equal(job.stopReason, 'visual_mismatch');
    assert.equal(job.metadata.attachmentDelivered, false);
    assert.ok(replies.every(reply => typeof reply === 'string'));
});

test('A successful image job requires a non-empty image attachment and delivery receipt', async t => {
    const { root } = await fixture(t);
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const { default: imageEngine } = await import('../server/social/SomaImageGenerationEngine.js');
    const imagePath = path.join(root, 'spell.png');
    const bytes = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#9933ff' } }).png().toBuffer();
    await fs.writeFile(imagePath, bytes);
    const originalGenerate = imageEngine.generate;
    imageEngine.generate = async () => ({ provider: 'bonsai-http', image: { path: imagePath }, prompt: 'a magical spell',
        creativeBrief: { status: 'aurora_directed' },
        creativeCouncil: { enabled: true, status: 'vision_uncertain', verified: false, approved: true, subjectPresent: null } });
    t.after(() => { imageEngine.generate = originalGenerate; });
    const store = new ExecutionJobStore({ root });
    const arbiter = new DiscordArbiter({ masterId: 'owner', imageReceiptRoot: root, system: { executionJobStore: store } });
    arbiter._recordDiscordInteraction = async () => {};
    let delivered = false;
    let finalCaption = '';
    await arbiter._replyWithGeneratedImage({ id: 'image-request-2', channelId: 'c', author: { id: 'owner', username: 'Undeca' },
        reply: async value => {
            if (typeof value === 'object' && value.files?.length) {
                delivered = true;
                return { id: 'sent-image', attachments: new Map([['a', { name: 'spell.png', size: bytes.length, contentType: 'image/png', url: 'https://cdn.discordapp.com/spell.png' }]]),
                    edit: async update => { finalCaption = update.content; } };
            }
            return { id: 'sent-text' };
        } }, 'a magical spell');
    const job = store.getJob('image-image-request-2');
    assert.equal(delivered, true);
    assert.equal(job.status, 'completed');
    assert.equal(job.verification.passed, true);
    assert.equal(job.verification.subjectVerified, false);
    assert.equal(job.metadata.attachmentDelivered, true);
    assert.equal(job.metadata.provider, 'bonsai-http');
    assert.match(finalCaption, /could not independently verify/i);
    const receipt = JSON.parse(await fs.readFile(job.metadata.receiptPath, 'utf8'));
    assert.equal(receipt.renderer.provider, 'bonsai-http');
    assert.equal(receipt.renderer.briefStatus, 'aurora_directed');
    assert.equal(receipt.renderer.subjectVerified, false);
    assert.ok(job.evidence.some(item => String(item).endsWith('spell.png')));
});

test('MAX peer exchange has a delivery receipt and strips leaked reasoning from the public response', async t => {
    const { root } = await fixture(t);
    const receipt = await sendMaxPeerMessage({ root, message: 'Inspect the output leak', sourceJobId: 'job-123',
        bridge: { isAvailable: async () => true, chat: async () => ({ response: '<thinking>private reasoning</thinking>MAX: I found the prompt in core/Brain.js.<ending>' }) } });
    assert.equal(receipt.from, 'SOMA');
    assert.equal(receipt.to, 'MAX');
    assert.equal(receipt.transport, 'cluster_http');
    assert.equal(receipt.deliveryStatus, 'delivered');
    assert.ok(receipt.responseId);
    assert.doesNotMatch(receipt.responsePreview, /private reasoning|<thinking>|<ending>/);
    assert.match(receipt.responsePreview, /core\/Brain\.js/);
    assert.equal(JSON.parse(await fs.readFile(receipt.receiptPath, 'utf8')).messageId, receipt.messageId);
});

test('Discord MAX diagnostic uses the registered bridge tool and never claims a code repair', async t => {
    const { root } = await fixture(t);
    const store = new ExecutionJobStore({ root });
    const registry = { getTool: name => name === 'max_peer_message' ? { name } : null,
        execute: async (_name, args) => sendMaxPeerMessage({ root, sourceJobId: args.sourceJobId, message: args.message,
            bridge: { isAvailable: async () => true, chat: async () => ({ response: 'MAX endpoint received the diagnostic request.' }) } }) };
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const arbiter = new DiscordArbiter({ masterId: 'owner', system: { executionJobStore: store, toolRegistry: registry } });
    arbiter._recordDiscordInteraction = async () => {};
    const replies = [];
    const msg = { id: 'max-diagnostic-1', channelId: 'c', author: { id: 'owner', username: 'Undeca' },
        reply: async text => { replies.push(text); return { id: `r-${replies.length}` }; } };
    assert.equal((await arbiter._handleDiscordCommand(msg, 'Can you communicate with machine B and diagnose MAX reasoning leakage?')).handled, true);
    assert.match(replies[0], /Created MAX diagnostic job/);
    const job = store.listJobs({ limit: 1 })[0];
    for (let index = 0; index < 50 && !['incomplete', 'failed'].includes(store.getJob(job.jobId).status); index++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    const final = store.getJob(job.jobId);
    assert.equal(final.status, 'incomplete');
    assert.equal(final.stopReason, 'max_repair_not_performed');
    assert.equal(final.toolsUsed[0], 'max_peer_message');
    assert.ok(final.evidence.length >= 2);
    assert.doesNotMatch(final.summary, /fixed|repaired successfully/i);
});

test('Plan-only output cannot masquerade as started execution or deny live capability', () => {
    const promise = guardUnverifiedExecutionReply("I'll run the Breezy Bee backtests now. Stay tuned!", {
        request: 'Run backtests on Breezy Bee', executorAvailable: true
    });
    assert.match(promise, /have not started a verified job/i);
    const denial = guardUnverifiedExecutionReply("I don't have direct execution capabilities", {
        request: 'Run backtests on Breezy Bee', executorAvailable: true
    });
    assert.match(denial, /do have an execution system/i);
    assert.equal(guardUnverifiedExecutionReply('I like octopuses.', { request: 'How are you?' }), 'I like octopuses.');
});

test('BeeBot status is source-scoped and separates realized from unrealized P&L', async t => {
    const { root } = await fixture(t);
    const ledgerPath = path.join(root, 'bee-ledger.json');
    await fs.writeFile(ledgerPath, JSON.stringify({ createdAt: '2026-09-01T00:00:00Z', lastUpdated: '2026-09-26T20:00:00Z', bees: {
        bizzy: { cash: 333.33, equity: 333.33, realizedPnl: 0, tradesCount: 1, winCount: 0, position: null },
        boozy: { cash: 345.33, equity: 345.33, realizedPnl: 12, tradesCount: 1, winCount: 1, position: null },
        breezy: { cash: 332.34, equity: 334.34, realizedPnl: -1, tradesCount: 1, winCount: 0, position: { side: 'SHORT' } }
    } }));
    const { default: DiscordArbiter } = await import('../arbiters/DiscordArbiter.js');
    const arbiter = new DiscordArbiter({ masterId: 'owner', beeLedgerPath: ledgerPath });
    const reply = await arbiter._buildBeeTradingStatusReply();
    assert.match(reply, /separate from SOMA main trading/i);
    assert.match(reply, /as of 2026-09-26T20:00:00Z UTC/i);
    assert.match(reply, /realized P&L \+\$11\.00/);
    assert.match(reply, /unrealized P&L \+\$2\.00/);
    assert.match(reply, /1 open positions/);
    assert.match(reply, /30-day gate is separate/);
});
