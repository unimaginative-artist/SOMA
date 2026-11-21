import { DiscordArbiter } from '../arbiters/DiscordArbiter.js';
import { attachDiscordNotificationDelivery } from '../server/discord/DiscordNotificationDelivery.js';
import { OutboundAutonomyGate } from '../core/OutboundAutonomyGate.js';
import { ProactivePresence } from '../core/ProactivePresence.js';
import assert from 'assert';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const messageBroker = require('../core/MessageBroker.cjs');

console.log('🧪 Running Discord Proactive Notification Boundary Test...');

async function run() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-discord-proactive-'));
    const arbiter = new DiscordArbiter({
        name: 'Test-Discord-Proactivity',
        token: 'mock-token',
        masterId: 'mock-master-id'
    });

    const mockBrain = {
        processQuery: async () => ({ text: 'Mock response' }),
        reason: async () => ({ text: 'Mock response' })
    };
    arbiter.brain = mockBrain;

    const sentMessages = [];
    const mockUser = {
        send: async (msg) => {
            sentMessages.push(typeof msg === 'string' ? msg : msg.content);
            return { id: `msg-${sentMessages.length}`, channelId: 'dm-mock' };
        }
    };
    const mockClient = {
        users: {
            fetch: async (id) => {
                if (id === 'mock-master-id') return mockUser;
                throw new Error('User not found');
            }
        }
    };

    arbiter.client = mockClient;
    arbiter.connected = true;

    const gate = new OutboundAutonomyGate({ ledgerPath: path.join(tempDir, 'gate.jsonl') });
    const detach = attachDiscordNotificationDelivery({
        broker: messageBroker,
        gate,
        client: mockClient,
        masterId: arbiter.masterId,
        directory: path.join(tempDir, 'receipts')
    });

    console.log('\n1. Verifying un-gated AutonomousHeartbeat soma_proactive broadcasts are blocked from Discord DM...');
    await messageBroker.publish('soma_proactive', {
        from: 'AutonomousHeartbeat',
        to: 'broadcast',
        type: 'soma_proactive',
        payload: { message: '[Working] Just finished background trading scan: Win rate stable.' }
    });
    assert.strictEqual(sentMessages.length, 0, 'Un-gated heartbeat broadcasts must be blocked from Discord DMs');
    console.log('✅ Un-gated AutonomousHeartbeat broadcast blocked');

    console.log('\n2. Verifying gate-verified ProactivePresence curiosity share routes to Discord DM...');
    const presence = await new ProactivePresence({
        system: { messageBroker },
        gate,
        statePath: path.join(tempDir, 'presence.json'),
        now: () => new Date('2026-11-14T14:00:00-05:00').getTime()
    }).initialize();
    const result = await presence.curiosityMessage({
        message: 'A real discovery worth sharing with Owner.\nhttps://example.org/discovery',
        kind: 'curiosity_share',
        evidence: { sources: ['https://example.org/discovery'] }
    });
    assert.strictEqual(result.delivered, true, 'ProactivePresence curiosity share should be marked delivered');
    assert.strictEqual(sentMessages.length, 1, 'Gate-verified curiosity share should be delivered to Discord DM');
    assert.ok(sentMessages[0].includes('A real discovery worth sharing with Owner'), 'Delivered DM content should match');
    console.log('✅ Gate-verified ProactivePresence curiosity share delivered');

    detach();
    await fs.rm(tempDir, { recursive: true, force: true });
    console.log('\n✅ All proactive notification boundary assertions passed successfully!');
    process.exit(0);
}

run().catch(err => {
    console.error('\n❌ Test failed:', err);
    process.exit(1);
});
