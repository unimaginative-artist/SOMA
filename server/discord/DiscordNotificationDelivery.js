import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteJson } from '../../core/AtomicJsonStore.cjs';

function isAuthorizedDiscordEnvelope(envelope, payload, gate) {
    if (!payload || !gate?.validatesReceipt(payload.gateReceipt, { message: payload.message, source: payload.source, kind: payload.kind })) {
        return false;
    }
    if (envelope?.from === 'NotificationService' && payload.source === 'trading_notifications' &&
        payload.deliveryAckRequested === true && ['trading_daily', 'trading_alert', 'trading_resume'].includes(payload.kind)) {
        return true;
    }
    if (envelope?.from === 'ProactivePresence' && payload.source === 'curiosity_mind' &&
        ['curiosity_share', 'social_checkin'].includes(payload.kind)) {
        return true;
    }
    return false;
}

export function attachDiscordNotificationDelivery({ broker, gate, client, masterId,
    directory = path.join(process.cwd(), 'data', 'discord-notification-delivery') } = {}) {
    const inFlight = new Map();
    const handler = async envelope => {
        const payload = envelope?.payload || envelope;
        if (!masterId || !isAuthorizedDiscordEnvelope(envelope, payload, gate)) return;
        const key = createHash('sha256').update(JSON.stringify([masterId, payload.source, payload.kind,
            payload.deliveryKey || payload.gateReceipt.id])).digest('hex');
        const textHash = createHash('sha256').update(String(payload.message)).digest('hex');
        const file = path.join(directory, `${key}.json`);
        const run = async () => {
            let saved;
            try { saved = JSON.parse(await fs.readFile(file, 'utf8')); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (saved) return saved.status === 'sent' && saved.textHash === textHash ? saved : null;
            await fs.mkdir(directory, { recursive: true });
            const receipt = { key, textHash, ownerId: String(masterId), status: 'sending',
                createdAt: new Date().toISOString(), messageIds: [], deliveryKey: payload.deliveryKey || null,
                eventIdentity: payload.eventIdentity || null };
            try { await fs.writeFile(file, JSON.stringify(receipt), { flag: 'wx' }); }
            catch (error) { if (error.code === 'EEXIST') return null; throw error; }
            try {
                const user = await client.users.fetch(String(masterId));
                const chunks = String(payload.message).match(/[\s\S]{1,1900}/g) || [];
                if (!chunks.length) throw new Error('Notification text is empty');
                for (let index = 0; index < chunks.length; index++) {
                    const nonce = createHash('sha256').update(`${key}:${index}`).digest('hex').slice(0, 24);
                    const message = await user.send({ content: chunks[index], nonce, enforceNonce: true, allowedMentions: { parse: [] } });
                    if (!message?.id) throw new Error('Discord returned no notification message identity');
                    receipt.messageIds.push(String(message.id));
                    receipt.channelId = message.channelId || null;
                    atomicWriteJson(file, receipt);
                }
                receipt.status = 'sent';
                receipt.messageId = receipt.messageIds.at(-1);
                receipt.sentAt = new Date().toISOString();
                atomicWriteJson(file, receipt);
                return receipt;
            } catch (error) {
                atomicWriteJson(file, { ...receipt, status: 'delivery_uncertain', error: error.message });
                return null;
            }
        };
        if (!inFlight.has(key)) inFlight.set(key, run().finally(() => inFlight.delete(key)));
        const receipt = await inFlight.get(key);
        if (receipt?.messageId && receipt.textHash === textHash) payload.deliveryReceipt = receipt;
        else payload.deliveryError = 'notification_delivery_uncertain_or_failed';
    };
    return broker.subscribe('soma_proactive', handler);
}
