import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import brokerSingleton from '../core/MessageBroker.js';
import { OutboundAutonomyGate } from '../core/OutboundAutonomyGate.js';
import { ProactivePresence } from '../core/ProactivePresence.js';
import { attachDiscordNotificationDelivery } from '../server/discord/DiscordNotificationDelivery.js';
import { NotificationService } from '../server/services/NotificationService.js';
import { TradingNotificationDigest } from '../server/services/TradingNotificationDigest.js';

async function fixture(t, send) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-discord-delivery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const broker = new brokerSingleton.constructor();
    const gate = new OutboundAutonomyGate({ statePath: path.join(root, 'gate.json') });
    const sent = [];
    const client = { users: { fetch: async id => {
        assert.equal(id, 'owner');
        return { send: async options => {
            sent.push(options);
            return send ? send(options, sent.length) : { id: `message-${sent.length}`, channelId: 'dm' };
        } };
    } } };
    const directory = path.join(root, 'receipts');
    const attach = () => attachDiscordNotificationDelivery({ broker, gate, client, masterId: 'owner', directory });
    const detach = attach();
    t.after(detach);
    const envelope = (message = 'Review evidence', deliveryKey = 'daily:fixture') => {
        const verdict = gate.evaluate({ message, source: 'trading_notifications', kind: 'trading_daily', verified: true, evidence: { fixture: true } });
        assert.equal(verdict.allowed, true);
        return { from: 'NotificationService', payload: { message, source: 'trading_notifications',
            kind: 'trading_daily', gateReceipt: verdict.receipt, deliveryKey, deliveryAckRequested: true } };
    };
    return { root, broker, gate, sent, attach, detach, envelope, directory };
}

test('real broker propagates a persisted Discord acknowledgement to NotificationService', async t => {
    const f = await fixture(t);
    const service = new NotificationService({ broker: f.broker, gate: f.gate,
        digest: new TradingNotificationDigest({ statePath: path.join(f.root, 'digest.json') }),
        settingsPath: path.join(f.root, 'settings.json') });
    const options = { dedupeKey: 'daily:fixture', eventType: 'trading_daily' };
    const result = await service.sendAlert('Daily review', 'Evidence', options);
    assert.equal(result.sent, true);
    assert.equal(result.messageId, 'message-1');
    const files = await fs.readdir(f.directory);
    const receipt = JSON.parse(await fs.readFile(path.join(f.directory, files[0]), 'utf8'));
    assert.equal(receipt.status, 'sent');
    assert.deepEqual(receipt.messageIds, ['message-1']);
    assert.equal((await service.sendAlert('Daily review', 'Evidence', options)).suppressed, true);
    assert.equal(f.sent.length, 1);
});

test('forged receipts, unknown kinds, and unauthorized publishers cannot send or acknowledge', async t => {
    const f = await fixture(t);
    const valid = f.envelope();
    for (const envelope of [
        { ...valid, from: 'OtherService', payload: { ...valid.payload } },
        { ...valid, payload: { ...valid.payload, kind: 'reflection' } },
        { ...valid, payload: { ...valid.payload, source: 'other' } },
        { ...valid, payload: { ...valid.payload, gateReceipt: { allowed: true, id: 'forged' } } },
        { ...valid, payload: { ...valid.payload, deliveryAckRequested: false } }
    ]) {
        await f.broker.publish('soma_proactive', envelope);
        assert.equal(envelope.payload.deliveryReceipt, undefined);
    }
    assert.equal(f.sent.length, 0);
});

test('concurrent delivery and restarted subscribers do not resend a confirmed message', async t => {
    const f = await fixture(t);
    const first = f.envelope();
    const second = { ...first, payload: { ...first.payload } };
    await Promise.all([f.broker.publish('soma_proactive', first), f.broker.publish('soma_proactive', second)]);
    assert.equal(f.sent.length, 1);
    assert.equal(first.payload.deliveryReceipt.messageId, 'message-1');
    assert.equal(second.payload.deliveryReceipt.messageId, 'message-1');
    f.detach();
    const detach = f.attach();
    t.after(detach);
    const replay = { ...first, payload: { ...first.payload, deliveryReceipt: undefined } };
    await f.broker.publish('soma_proactive', replay);
    assert.equal(replay.payload.deliveryReceipt.messageId, 'message-1');
    assert.equal(f.sent.length, 1);
});

test('uncertain delivery is preserved across retry and subscriber restart', async t => {
    const f = await fixture(t, async () => { throw new Error('socket closed after write'); });
    const first = f.envelope();
    await f.broker.publish('soma_proactive', first);
    assert.equal(first.payload.deliveryReceipt, undefined);
    f.detach();
    const detach = f.attach();
    t.after(detach);
    f.gate.revokeUndeliveredReceipt(first.payload.gateReceipt);
    const retry = f.envelope();
    await f.broker.publish('soma_proactive', retry);
    assert.equal(retry.payload.deliveryReceipt, undefined);
    assert.equal(f.sent.length, 1);
    const [file] = await fs.readdir(f.directory);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, file), 'utf8')).status, 'delivery_uncertain');
});

test('changed content cannot borrow an earlier or concurrent delivery acknowledgement', async t => {
    const f = await fixture(t);
    const first = f.envelope('First daily review');
    const changed = f.envelope('Different daily review');
    await Promise.all([f.broker.publish('soma_proactive', first), f.broker.publish('soma_proactive', changed)]);
    assert.equal(first.payload.deliveryReceipt.messageId, 'message-1');
    assert.equal(changed.payload.deliveryReceipt, undefined);
    await f.broker.publish('soma_proactive', changed);
    assert.equal(changed.payload.deliveryReceipt, undefined);
    assert.equal(f.sent.length, 1);
});

test('all chunks require confirmed identities before success; partial delivery cannot be retried blindly', async t => {
    const f = await fixture(t, async (_options, index) => index === 1 ? { id: 'first-chunk' } : {});
    const envelope = f.envelope('x'.repeat(2000));
    await f.broker.publish('soma_proactive', envelope);
    assert.equal(envelope.payload.deliveryReceipt, undefined);
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[0].content.length, 1900);
    assert.equal(f.sent[0].enforceNonce, true);
    assert.deepEqual(f.sent[0].allowedMentions, { parse: [] });
    await f.broker.publish('soma_proactive', envelope);
    assert.equal(f.sent.length, 2);
});

test('unsubscribing disconnects notification delivery', async t => {
    const f = await fixture(t);
    f.detach();
    const envelope = f.envelope();
    await f.broker.publish('soma_proactive', envelope);
    assert.equal(f.sent.length, 0);
    assert.equal(envelope.payload.deliveryReceipt, undefined);
});

test('ProactivePresence curiosity shares deliver to Discord DM via real broker while reflections stay blocked', async t => {
    const f = await fixture(t);
    let now = new Date('2026-11-14T14:00:00-05:00').getTime();
    const presence = await new ProactivePresence({
        system: { messageBroker: f.broker },
        gate: f.gate,
        statePath: path.join(f.root, 'presence.json'),
        now: () => now
    }).initialize();
    await presence.setConsent({ social: true });

    const share = await presence.curiosityMessage({
        message: 'Octopus suckers taste what they touch.\nhttps://example.org/octopus',
        kind: 'curiosity_share',
        evidence: { sources: ['https://example.org/octopus'] }
    });
    assert.equal(share.delivered, true);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].content, /Octopus suckers taste what they touch/);

    now += 61 * 60_000;
    const reflection = await presence.socialCheckIn({
        message: 'Thinking quietly about memory structures today.'
    });
    assert.equal(reflection.delivered, true);
    assert.equal(f.sent.length, 1);
});
