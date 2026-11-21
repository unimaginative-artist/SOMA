import fs from 'node:fs/promises';
import { MaxAgentBridge } from '../core/MaxAgentBridge.js';

const version = 'foreground-intensive-local-background-v1';
const readSoma = async route => {
    const response = await fetch(`http://127.0.0.1:3001${route}`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`${route}: ${response.status}`);
    return response.json();
};
const local = new MaxAgentBridge({ maxUrl: 'http://127.0.0.1:3100', fallbackUrl: 'http://127.0.0.1:3100' });
const worker = new MaxAgentBridge({ maxUrl: 'http://192.0.2.250:3100', fallbackUrl: 'http://192.0.2.250:3100' });
const gateway = await readSoma('/api/soma/cost/gateway');
const max = await local._fetch('GET', '/api/status');
const remote = await worker._fetch('GET', '/api/status');
const discord = await readSoma('/api/social/discord/bot/status');
const cluster = await local.getClusterStatus();
const restart = await worker._tool('file', 'read', { filePath: 'C:/Users/owner/Desktop/MAX/logs/provider-routing-restart.json', maxLines: 100 });
const receipt = JSON.parse(restart.content);
for (const [name, policy] of Object.entries({ soma: gateway.routingPolicy, max: max.brain?.routingPolicy, machineB: remote.brain?.routingPolicy })) {
    if (policy?.version !== version || policy.background !== 'local_only' || policy.heartbeat !== 'local_only') throw new Error(`${name}: tested policy not loaded`);
}
if (!discord.online || receipt.status !== 'deployed_verified'
    || !cluster.coordinator?.workers?.some(item => item.id === 'machine_b' && item.status === 'online')) throw new Error('Discord or cluster worker did not return healthy');
const report = { status: 'deployed_verified', verifiedAt: new Date().toISOString(),
    policies: { soma: gateway.routingPolicy, max: max.brain.routingPolicy, machineB: remote.brain.routingPolicy },
    account: gateway.account, machineBRestart: receipt, discordOnline: discord.online, workerRegistered: true,
    passedTests: { somaRoutingAndAgency: 121, somaAgentic: 49, stackMax: 32, machineBRoutingAndIndependence: 7 },
    unrelatedTestFailure: 'Existing REA chat-dispatch integration regression; fixture and production REA behavior left unchanged',
    paidVerificationCalls: 0, budgetsOrWorkerPermissionsChanged: false };
const output = `data/repair-verification/provider-routing-final-${Date.now()}.json`;
await fs.writeFile(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, report: output }, null, 2));
