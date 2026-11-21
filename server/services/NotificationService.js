/**
 * Notification Service
 * Sends alerts to external services (Discord)
 */

import fs from 'fs';
import path from 'path';
import messageBroker from '../../core/MessageBroker.js';
import outboundAutonomyGate from '../../core/OutboundAutonomyGate.js';
import { TradingNotificationDigest } from './TradingNotificationDigest.js';
import tradeLogger from '../finance/TradeLogger.js';
import { buildPaperIntegrityReport, dailyPaperReportMessage } from '../finance/PaperIntegrityReport.js';

const SETTINGS_FILE = path.join(process.cwd(), '.soma', 'notifications.json');

export class NotificationService {
    constructor({ digest = null, broker = messageBroker, gate = outboundAutonomyGate,
        settingsPath = SETTINGS_FILE, now = () => new Date(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
        this.settingsPath = settingsPath;
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.settings = {
            discordWebhookUrl: null
        };
        this.digest = digest || new TradingNotificationDigest();
        this.broker = broker;
        this.gate = gate;
        this.loadSettings();
    }

    loadSettings() {
        try {
            if (fs.existsSync(this.settingsPath)) {
                const data = fs.readFileSync(this.settingsPath, 'utf8');
                this.settings = JSON.parse(data);
            }
        } catch (e) {
            this.settings.dailyReview = { enabled: false, hour: 9, minute: 0 };
            console.error('[Notifications] Failed to load settings:', e.message);
        }
    }

    saveSettings(newSettings) {
        const updated = { ...this.settings, ...newSettings };
        try {
            const dir = path.dirname(this.settingsPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const temporary = `${this.settingsPath}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify(updated, null, 2));
            fs.renameSync(temporary, this.settingsPath);
            this.settings = updated;
            return true;
        } catch (e) {
            console.error('[Notifications] Failed to save settings:', e.message);
            return false;
        }
    }

    getSettings() {
        return this.settings;
    }

    /**
     * Generic Discord embed sender — used for engine lifecycle alerts and
     * daily promotion-gate summaries. No-op when no webhook is configured.
     */
    /**
     * Fallback delivery through SOMA's own Discord bot (DiscordArbiter
     * subscribes to soma_proactive and DMs the master). Used whenever no
     * webhook URL is configured.
     */
    async _publishToBot(text, gateReceipt, kind = 'trading_alert', deliveryKey = null, eventIdentity = null) {
        try {
            const payload = { message: text, source: 'trading_notifications', kind, gateReceipt, deliveryKey, eventIdentity, deliveryAckRequested: true };
            await this.broker.publish('soma_proactive', {
                from: 'NotificationService',
                to: 'broadcast',
                type: 'soma_proactive',
                payload
            });
            return payload.deliveryReceipt?.messageId
                ? { sent: true, path: 'discord_bot', messageId: payload.deliveryReceipt.messageId }
                : { sent: false, reason: 'discord_delivery_unverified' };
        } catch (error) { return { sent: false, reason: error.message }; }
    }

    async sendAlert(title, description, {
        color = 5793266,
        fields = [],
        delivery = 'immediate',
        eventType = 'trading_alert',
        dedupeKey = null,
        dedupeMs = 6 * 60 * 60_000,
        data = null,
        eventIdentity = null
    } = {}) {
        const event = { title, description, eventType, dedupeKey, data, eventIdentity };
        if (delivery === 'digest') {
            const queued = this.digest.queue(event);
            return { sent: false, queued: true, delivery: 'digest', key: queued.key, count: queued.count };
        }
        if (dedupeKey && this.digest.isDuplicate(event, dedupeMs)) {
            return { sent: false, suppressed: true, reason: 'structured_event_duplicate', dedupeKey };
        }
        const fieldText = fields.length ? '\n' + fields.map(f => `${f.name}: ${f.value}`).join(' · ') : '';
        const text = `${title}\n${description || ''}${fieldText}${eventIdentity ? `\nReport: ${eventIdentity.eventId}` : ''}`;
        const kind = eventType === 'trading_daily' || /Daily Promotion Gate|Trading Activity Digest/i.test(title) ? 'trading_daily'
            : /Engine Auto-Resumed/i.test(title) ? 'trading_resume'
            : 'trading_alert';
        const gated = this.gate.evaluate({ message: text, source: 'trading_notifications', kind, verified: true, evidence: { title } });
        if (!gated.allowed) return { sent: false, suppressed: true, reason: gated.receipt.reason };
        if (eventIdentity && !this.digest.reserveReport(eventIdentity)) {
            this.gate.revokeUndeliveredReceipt(gated.receipt);
            return { sent: false, suppressed: true, reason: 'report_event_already_reserved', eventIdentity };
        }
        if (!this.settings.discordWebhookUrl) {
            const result = await this._publishToBot(gated.text, gated.receipt, kind, dedupeKey, eventIdentity);
            if (!result.sent) this.gate.revokeUndeliveredReceipt(gated.receipt);
            if (dedupeKey && result.sent) this.digest.markDelivered(event);
            if (eventIdentity) this.digest.finishReport(eventIdentity, result);
            return { ...result, ...(eventIdentity ? { eventIdentity } : {}) };
        }
        try {
            const response = await fetch(this.settings.discordWebhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    embeds: [{ title, description, color, fields, timestamp: new Date().toISOString(),
                        ...(eventIdentity ? { footer: { text: eventIdentity.eventId } } : {}) }]
                })
            });
            if (!response.ok) {
                this.gate.revokeUndeliveredReceipt(gated.receipt);
                if (eventIdentity) this.digest.finishReport(eventIdentity, { sent: false, reason: `webhook_http_${response.status}` });
                return { sent: false, reason: `webhook_http_${response.status}` };
            }
            if (dedupeKey) this.digest.markDelivered(event);
            if (eventIdentity) this.digest.finishReport(eventIdentity, { sent: true, path: 'webhook' });
            return { sent: true, path: 'webhook', accepted: true };
        } catch (e) {
            this.gate.revokeUndeliveredReceipt(gated.receipt);
            if (eventIdentity) this.digest.finishReport(eventIdentity, { sent: false, reason: e.message });
            console.error('[Notifications] Discord webhook failed:', e.message);
            return { sent: false, reason: e.message };
        }
    }

    async flushTradingDigest() {
        const events = this.digest.peek();
        if (!events.length) return { sent: false, reason: 'empty_digest' };
        const lines = events.map(event =>
            `• ${event.count > 1 ? `${event.count}× ` : ''}${event.title.replace(/^\p{Extended_Pictographic}+\s*/u, '')}: ${event.description}`
        );
        const firstAt = events[0]?.firstAt || 'unknown';
        const lastAt = events.reduce((latest, event) => event.lastAt > latest ? event.lastAt : latest, firstAt);
        let currentState = 'Current engine state could not be verified at digest time.';
        try {
            const response = await fetch('http://127.0.0.1:3001/api/autonomous/status', { signal: AbortSignal.timeout(2500) });
            if (response.ok) {
                const status = await response.json();
                currentState = `Current state: ${status.execution?.state || 'unknown'}; ${status.runningCount ?? 'unknown'} running engine(s); desired: ${status.intent?.desiredState || 'unknown'}.`;
            }
        } catch { /* The event digest remains useful even if the live status probe fails. */ }
        const result = await this.sendAlert(
            '📬 Daily Trading Activity Digest',
            [`Events queued ${firstAt}–${lastAt} (historical, not proof of current activity).`, ...lines, currentState].join('\n').slice(0, 3800),
            {
                eventType: 'trading_daily',
                dedupeKey: `trading-digest:${new Date().toISOString().slice(0, 10)}`,
                dedupeMs: 20 * 60 * 60_000
            }
        );
        if (result?.sent) this.digest.consume(events.map(event => event.key));
        return { ...result, events: events.length, occurrences: events.reduce((sum, event) => sum + event.count, 0) };
    }

    /** Daily evidence review: use the same eligible paper scope as promotion. */
    async sendDailyGateSummary() {
        try {
            await this.flushTradingDigest();
            if (!tradeLogger.db) tradeLogger.initialize();
            let beeLedger = null;
            let cycles = null;
            try { beeLedger = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/trading/soma_bee_ledger.json'), 'utf8')); } catch {}
            try {
                const loaded = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'server/.soma/asi_cycles.json'), 'utf8'));
                if (Array.isArray(loaded)) cycles = loaded;
            } catch {}
            const beeCount = beeLedger?.bees ? Object.values(beeLedger.bees).reduce((total, row) => total + Number(row.tradesCount || 0), 0) : null;
            const now = this.now();
            const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
            const report = buildPaperIntegrityReport({ rows: tradeLogger.getClosedTrades(), pending: cycles, now: now.getTime(),
                openPositions: tradeLogger.getOpenTrades().length, localBeeCloses: beeCount });
            const { description, fields, ...eventIdentity } = dailyPaperReportMessage(report, { runId: `daily:${date}`, cycle: cycles?.at(-1) });
            return await this.sendAlert(
                'Daily Paper Trading and RSI Integrity Review',
                description,
                {
                    color: 15844367,
                    eventType: 'trading_daily',
                    dedupeKey: eventIdentity.eventId,
                    dedupeMs: 20 * 60 * 60_000,
                    fields, eventIdentity
                }
            );
        } catch (e) {
            console.error('[Notifications] Daily gate summary failed:', e.message);
            return { sent: false, reason: e.message };
        }
    }

    getDailySummaryScheduleStatus() {
        const schedule = this.settings.dailyReview || { enabled: true, hour: 9, minute: 0 };
        return { ...schedule, nextRunAt: this.nextDailyReviewAt || null,
            timerScheduled: Boolean(this._dailyTimer), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            lastDelivery: this.lastDailyReviewDelivery || null };
    }

    configureDailySummary({ enabled = true, hour = 9, minute = 0, requestedBy = null } = {}) {
        if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
            throw new Error('Daily review requires a valid local hour and minute');
        }
        if (!this.saveSettings({ dailyReview: { enabled: enabled === true, hour, minute, requestedBy } })) {
            throw new Error('Daily review settings could not be persisted; existing schedule was preserved');
        }
        this.stopDailySummarySchedule();
        this.startDailySummarySchedule();
        return this.getDailySummaryScheduleStatus();
    }

    stopDailySummarySchedule() {
        this._dailyScheduleGeneration = (this._dailyScheduleGeneration || 0) + 1;
        if (this._dailyTimer) this.clearTimer(this._dailyTimer);
        this._dailyTimer = null;
        this.nextDailyReviewAt = null;
    }

    /** Reconstruct the persisted local-time schedule, including daylight-saving transitions. */
    startDailySummarySchedule() {
        if (this._dailyTimer) return this.getDailySummaryScheduleStatus();
        const generation = this._dailyScheduleGeneration || 0;
        const scheduleNext = () => {
            const schedule = this.settings.dailyReview || { enabled: true, hour: 9, minute: 0 };
            if (schedule.enabled !== true) return;
            if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23 ||
                !Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) return;
            const now = this.now();
            const next = new Date(now);
            next.setHours(schedule.hour, schedule.minute, 0, 0);
            if (next <= now) next.setDate(next.getDate() + 1);
            this.nextDailyReviewAt = next.toISOString();
            this._dailyTimer = this.setTimer(async () => {
                try { this.lastDailyReviewDelivery = await this.sendDailyGateSummary(); }
                catch (error) { this.lastDailyReviewDelivery = { sent: false, reason: error.message }; }
                finally {
                    if (generation === (this._dailyScheduleGeneration || 0)) {
                        this._dailyTimer = null;
                        scheduleNext();
                    }
                }
            }, next - now);
            this._dailyTimer.unref?.();
            console.log(`[Notifications] Daily trading and RSI review scheduled for ${next.toLocaleString()}`);
        };
        scheduleNext();
        return this.getDailySummaryScheduleStatus();
    }

    /**
     * Send a Discord webhook for a closed trade
     * @param {object} trade - The closed trade object
     */
    async sendTradeNotification(trade) {
        const pnl = Number(trade.pnl || 0);
        const pnlPct = Number(trade.pnlPct || 0);
        return this.sendAlert(
            `${pnl >= 0 ? '🟢' : '🔴'} Trade Closed: ${trade.symbol}`,
            `${String(trade.side || '').toUpperCase()} ${trade.qty} · ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%) · ${trade.reason || 'closed'}`,
            {
                color: pnl >= 0 ? 3581519 : 13632027,
                eventType: pnl < 0 ? 'trade_loss' : 'trade_closed',
                dedupeKey: `trade_closed:${trade.orderId || trade.tradeId || `${trade.symbol}:${trade.exitTime || trade.timestamp || ''}:${pnl}`}`,
                dedupeMs: 7 * 24 * 60 * 60_000,
                fields: [
                    { name: 'Entry', value: `$${Number(trade.entryPrice || 0).toFixed(2)}`, inline: true },
                    { name: 'Exit', value: `$${Number(trade.exitPrice || 0).toFixed(2)}`, inline: true }
                ]
            }
        );
    }
}

const notificationService = new NotificationService();
notificationService.startDailySummarySchedule();
export default notificationService;
