import 'dotenv/config';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { MaxAgentBridge } from '../core/MaxAgentBridge.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';

// Exercise the real inbound handler with live MAX reads but no Discord sends.
const saved = JSON.parse(await fs.readFile('.soma/discord_creds.json', 'utf8'));
const ownerId = saved.masterId || process.env.DISCORD_ADMIN_IDS?.split(',')[0]?.trim();
if (!ownerId) throw new Error('Configured Discord owner ID is unavailable');
const replayId = `operator-bridge-replay-${crypto.randomUUID()}`;
const store = new ExecutionJobStore();
const createJob = store.createJob.bind(store);
store.createJob = record => createJob({ ...record, source: 'operator_discord_bridge_replay',
    metadata: { ...record.metadata, operatorReplay: true, discordMessageSent: false } });
const arbiter = new DiscordArbiter({ masterId: ownerId, system: { executionJobStore: store, maxBridge: new MaxAgentBridge() },
    brain: { processQuery: () => { throw new Error('Bridge check incorrectly fell through to conversational inference'); } } });
arbiter._recordDiscordInteraction = async () => {};
const replies = [];
const msg = { id: replayId, content: 'Can you look at the system and see the bridge?',
    channelId: 'operator-offline-replay', author: { id: ownerId, username: 'configured-owner' },
    channel: { messages: { fetch: async () => new Map() } }, reply: async content => { replies.push(content); } };
await arbiter._handleIncomingMessage(msg);
const jobId = `discord-bridge-${crypto.createHash('sha256').update(`${msg.channelId}:${ownerId}:${replayId}`).digest('hex').slice(0, 24)}`;
const job = store.getJob(jobId);
console.log(JSON.stringify({ kind: 'operator_inbound_handler_replay', jobId, status: job?.status,
    verified: job?.verification?.passed, observations: job?.toolResults, response: replies[0],
    discordMessageSent: false, modelCalled: false, tradesChanged: false }, null, 2));
if (job?.verification?.passed !== true || replies.length !== 1) process.exitCode = 1;
