/**
 * PaperPositionGuardian - Server-Side Paper Position Protective Exit Monitor
 *
 * Closes the autonomous paper trading loop by watching open paper rows in
 * SQLite (data/trading/trades.db) independently of browser tabs, WebSocket
 * disconnects, or process restarts.
 *
 * Core responsibilities (every 10s by default):
 * 1. Read open paper trades from TradeLogger (Machine B Sentinel + orphaned/restarted paper sessions).
 * 2. Skip trades actively managed in-memory by a running AutonomousTrader instance so active
 *    sessions manage their own bars/trailing logic without double-exiting, while immediately
 *    adopting any position whose session stopped/paused or restarted.
 * 3. Resolve live executable crypto/equity quotes (Alpaca native quote -> marketDataService fallback).
 * 4. Enforce persistent stop_loss, take_profit, trailing_stop_pct (with high/low watermarks),
 *    and max_hold_ms time-stops.
 * 5. Simulate realistic exit fills via PaperExecutionSimulator (spread + slippage + taker fee)
 *    and persist exact fee-deducted net PnL + lifecycle events to TradeLogger.
 */

import { EventEmitter } from 'node:events';
import alpacaServiceSingleton from './AlpacaService.js';
import marketDataServiceSingleton from './marketDataService.js';
import tradeLoggerSingleton from './TradeLogger.js';
import paperExecutionSimulatorSingleton from './PaperExecutionSimulator.js';
import riskGatewaySingleton from './RiskGateway.js';

const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_HOLD_MS = 12 * 60 * 60 * 1000; // 12 hours default cap for Sentinel / unguarded paper positions

function parseTradeTimestampMs(value) {
    if (!value) return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const raw = String(value).trim();
    if (!raw) return null;
    // SQLite datetime('now') omits 'T' and 'Z' (UTC); normalize so local timezone offset never skews age.
    const iso = raw.includes('T')
        ? raw
        : `${raw.replace(' ', 'T')}${/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? '' : 'Z'}`;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? parsed : null;
}

function normalizeTrailingPct(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return null;
    // Accept either fractional (0.02 = 2%) or whole-percent (2.0 = 2%) notation.
    return num > 0.5 ? num / 100 : num;
}

export class PaperPositionGuardian extends EventEmitter {
    constructor(options = {}) {
        super();
        this.alpaca = options.alpacaService || alpacaServiceSingleton;
        this.marketData = options.marketData || marketDataServiceSingleton;
        this.tradeLogger = options.tradeLogger || tradeLoggerSingleton;
        this.simulator = options.simulator || paperExecutionSimulatorSingleton;
        this.riskGateway = options.riskGateway !== undefined ? options.riskGateway : riskGatewaySingleton;
        this.riskManager = options.riskManager || null;
        this.guardrails = options.guardrails || null;
        this.dashboardClients = options.dashboardClients || null;
        this.quoteFetcher = typeof options.quoteFetcher === 'function' ? options.quoteFetcher : null;

        this.pollIntervalMs = Number(options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS);
        this.maxBackoffMs = Number(options.maxBackoffMs || 60_000);
        this.defaultMaxHoldMs = Number(options.defaultMaxHoldMs || DEFAULT_MAX_HOLD_MS);

        this.isRunning = false;
        this.intervalId = null;
        this.consecutiveErrors = 0;
        this._evaluating = false;

        // Per-trade high/low watermarks for trailing stops: tradeId -> { highWater, lowWater, registeredAt }
        this.watermarks = new Map();
        this.lastCheck = null;
        this.lastGuardedCount = 0;
        this.closedHistory = [];
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        console.log(`[PaperGuardian] Starting paper position monitor (polling every ${(this.pollIntervalMs / 1000).toFixed(1)}s)`);
        this._scheduleNextTick(1500);
        this.emit('paper_guardian:started');
    }

    stop() {
        if (this.intervalId) {
            clearTimeout(this.intervalId);
            this.intervalId = null;
        }
        this.isRunning = false;
        this.consecutiveErrors = 0;
        this.emit('paper_guardian:stopped');
    }

    _scheduleNextTick(overrideDelayMs = null) {
        if (!this.isRunning) return;
        const delay = overrideDelayMs != null
            ? overrideDelayMs
            : (this.consecutiveErrors > 0
                ? Math.min(this.maxBackoffMs, this.pollIntervalMs * Math.pow(2, this.consecutiveErrors))
                : this.pollIntervalMs);

        this.intervalId = setTimeout(async () => {
            try {
                await this.evaluateNow();
                this.consecutiveErrors = 0;
            } catch (err) {
                this.consecutiveErrors += 1;
                if (this.consecutiveErrors <= 3 || this.consecutiveErrors % 10 === 0) {
                    console.warn(`[PaperGuardian] Tick warning (attempt ${this.consecutiveErrors}): ${err.message}`);
                }
            } finally {
                this._scheduleNextTick();
            }
        }, delay);
        if (typeof this.intervalId?.unref === 'function') {
            this.intervalId.unref();
        }
    }

    /**
     * Explicitly register a newly opened paper trade's initial watermark so trailing
     * stops track peak excursions immediately from entry.
     */
    registerTrade(trade = {}) {
        const key = trade.id ?? trade.orderId ?? trade.order_id;
        const entryPrice = Number(trade.entryPrice ?? trade.entry_price ?? trade.fillPrice ?? 0);
        if (key != null && Number.isFinite(entryPrice) && entryPrice > 0) {
            this.watermarks.set(String(key), {
                highWater: entryPrice,
                lowWater: entryPrice,
                registeredAt: Date.now()
            });
        }
    }

    /**
     * Used by TradeLogger.reconcileStaleOpenTrades() so guarded paper positions are
     * NEVER wiped as RUNTIME_POSITION_MISSING across process restarts.
     */
    getActiveOrderIds() {
        try {
            if (!this.tradeLogger?.db) this.tradeLogger?.initialize?.();
            const openRows = this.tradeLogger?.getOpenTrades?.() || [];
            const ids = [];
            for (const row of openRows) {
                if (this._isPaperCandidate(row) && row.order_id) {
                    ids.push(row.order_id);
                }
            }
            return ids;
        } catch {
            return [];
        }
    }

    _isPaperCandidate(trade) {
        if (!trade) return false;
        const mode = String(trade.mode || 'paper').toLowerCase();
        if (mode !== 'paper') return false;
        const strategy = String(trade.strategy || '').toLowerCase();
        const broker = String(trade.broker || '').toLowerCase();
        if (/^beebots?_/.test(strategy) || broker === 'beebot' || broker === 'beebots_paper') return false;
        const qty = Number(trade.qty || 0);
        const entryPrice = Number(trade.entry_price || 0);
        return Number.isFinite(qty) && qty > 0 && Number.isFinite(entryPrice) && entryPrice > 0;
    }

    _isActivelyManagedByRunningSession(trade) {
        const broker = String(trade.broker || '').toLowerCase();
        const orderId = String(trade.order_id || '');
        if (broker === 'machine_b_sentinel_bridge' || broker === 'isolated_paper_sandbox' || orderId.startsWith('mb_order_')) {
            return false;
        }
        const registry = global.SOMA_AUTONOMOUS_REGISTRY;
        if (!registry || typeof registry.get !== 'function') return false;
        const symbol = String(trade.symbol || '').toUpperCase();
        const trader = registry.get(symbol);
        if (!trader || !trader.isRunning) return false;
        const openPositions = Array.isArray(trader._openPositions) ? trader._openPositions : [];
        return openPositions.some(pos => {
            if (String(pos?.symbol || '').toUpperCase() !== symbol) return false;
            const hasPosId = pos?.tradeId != null || pos?.id != null || Boolean(pos?.orderId || pos?.order_id);
            if (!hasPosId) return true;
            if (trade.id != null && (pos.tradeId === trade.id || pos.id === trade.id)) return true;
            if (trade.order_id && (pos.orderId === trade.order_id || pos.order_id === trade.order_id)) return true;
            return false;
        });
    }

    async _fetchQuote(symbol) {
        if (this.quoteFetcher) {
            return this.quoteFetcher(symbol);
        }

        const normSymbol = String(symbol || '').trim().toUpperCase().replace('/', '-');
        const isCrypto = normSymbol.endsWith('-USD') || normSymbol.endsWith('-USDT');

        if (isCrypto && typeof this.alpaca?.getCryptoQuote === 'function') {
            try {
                const quote = await this.alpaca.getCryptoQuote(normSymbol);
                const bid = Number(quote?.bid || 0);
                const ask = Number(quote?.ask || 0);
                const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : Number(quote?.mid || quote?.price || bid || ask || 0);
                if (Number.isFinite(mid) && mid > 0) {
                    return {
                        price: mid,
                        bid: bid > 0 ? bid : mid,
                        ask: ask > 0 ? ask : mid,
                        mid,
                        source: quote?.source || 'alpaca_crypto_quote'
                    };
                }
            } catch {
                // Fall through to marketDataService
            }
        }

        if (typeof this.marketData?.getLatestPrice === 'function') {
            const latest = await this.marketData.getLatestPrice(normSymbol);
            const price = Number(typeof latest === 'object' ? (latest?.price ?? latest?.close) : latest);
            if (Number.isFinite(price) && price > 0) {
                return {
                    price,
                    bid: Number(latest?.bid) > 0 ? Number(latest.bid) : price,
                    ask: Number(latest?.ask) > 0 ? Number(latest.ask) : price,
                    mid: price,
                    source: latest?.source || 'market_data_latest'
                };
            }
        }

        return null;
    }

    _evaluateTrigger(trade, quote, now) {
        const side = String(trade.side || 'buy').toLowerCase();
        const isLong = side !== 'sell';
        const entryPrice = Number(trade.entry_price);
        // Long exits sell into bid; short exits buy from ask.
        const markPrice = isLong
            ? Number(quote.bid || quote.mid || quote.price)
            : Number(quote.ask || quote.mid || quote.price);

        if (!Number.isFinite(markPrice) || markPrice <= 0) return null;

        const wmIdKey = trade.id != null ? String(trade.id) : null;
        const wmOrderKey = trade.order_id ? String(trade.order_id) : null;
        const wmKey = wmIdKey || wmOrderKey;
        let existingWm = (wmIdKey ? this.watermarks.get(wmIdKey) : null)
            || (wmOrderKey ? this.watermarks.get(wmOrderKey) : null);
        if (existingWm && wmIdKey && !this.watermarks.has(wmIdKey) && wmOrderKey) {
            this.watermarks.delete(wmOrderKey);
        }
        if (!existingWm) {
            existingWm = {
                highWater: Math.max(entryPrice, markPrice),
                lowWater: Math.min(entryPrice, markPrice),
                registeredAt: now
            };
        }
        existingWm.highWater = Math.max(existingWm.highWater, entryPrice, markPrice);
        existingWm.lowWater = Math.min(existingWm.lowWater, entryPrice, markPrice);
        this.watermarks.set(wmKey, existingWm);

        const stopLoss = Number(trade.stop_loss);
        if (Number.isFinite(stopLoss) && stopLoss > 0) {
            if (isLong && markPrice <= stopLoss) {
                return { reason: 'PAPER_STOP_LOSS', triggerPrice: stopLoss, markPrice };
            }
            if (!isLong && markPrice >= stopLoss) {
                return { reason: 'PAPER_STOP_LOSS', triggerPrice: stopLoss, markPrice };
            }
        }

        const takeProfit = Number(trade.take_profit);
        if (Number.isFinite(takeProfit) && takeProfit > 0) {
            if (isLong && markPrice >= takeProfit) {
                return { reason: 'PAPER_TAKE_PROFIT', triggerPrice: takeProfit, markPrice };
            }
            if (!isLong && markPrice <= takeProfit) {
                return { reason: 'PAPER_TAKE_PROFIT', triggerPrice: takeProfit, markPrice };
            }
        }

        const trailingPct = normalizeTrailingPct(trade.trailing_stop_pct);
        if (trailingPct != null) {
            if (isLong && existingWm.highWater > entryPrice) {
                const trailStop = existingWm.highWater * (1 - trailingPct);
                if (markPrice <= trailStop) {
                    return { reason: 'PAPER_TRAILING_STOP', triggerPrice: trailStop, markPrice };
                }
            } else if (!isLong && existingWm.lowWater < entryPrice) {
                const trailStop = existingWm.lowWater * (1 + trailingPct);
                if (markPrice >= trailStop) {
                    return { reason: 'PAPER_TRAILING_STOP', triggerPrice: trailStop, markPrice };
                }
            }
        }

        const configuredMaxHold = Number(trade.max_hold_ms);
        const needsFallbackMaxHold = trade.broker === 'machine_b_sentinel_bridge'
            || (!(Number.isFinite(stopLoss) && stopLoss > 0) && !(Number.isFinite(takeProfit) && takeProfit > 0));
        const effectiveMaxHoldMs = Number.isFinite(configuredMaxHold) && configuredMaxHold > 0
            ? configuredMaxHold
            : (needsFallbackMaxHold ? this.defaultMaxHoldMs : null);

        if (effectiveMaxHoldMs != null) {
            const entryTimeMs = parseTradeTimestampMs(trade.entry_time);
            if (entryTimeMs != null && (now - entryTimeMs) >= effectiveMaxHoldMs) {
                return { reason: 'PAPER_MAX_HOLD_EXPIRED', triggerPrice: markPrice, markPrice, heldMs: now - entryTimeMs };
            }
        }

        return null;
    }

    async _executePaperExit(trade, quote, trigger, now) {
        const symbol = String(trade.symbol).toUpperCase();
        const isLong = String(trade.side || 'buy').toLowerCase() !== 'sell';
        const exitSide = isLong ? 'sell' : 'buy';
        const qty = Number(trade.qty);
        const entryPrice = Number(trade.entry_price);
        const entryFee = Number(trade.entry_fee || 0);
        const referencePrice = Number(quote.mid || quote.price || trigger.markPrice);

        if (this.riskGateway?.validateOrder) {
            try {
                await this.riskGateway.validateOrder({
                    symbol,
                    side: exitSide,
                    qty,
                    price: referencePrice,
                    type: 'market',
                    broker: trade.broker || 'paper_position_guardian',
                    intent: 'exit',
                    isExit: true,
                    reduceOnly: true,
                    heldQty: qty
                });
            } catch (rgErr) {
                // Only abort if RiskGateway explicitly flags a reduce-only quantity mismatch or rate cap.
                console.warn(`[PaperGuardian] RiskGateway exit validation blocked ${symbol} (#${trade.id}): ${rgErr.message}`);
                return null;
            }
        }

        const simFill = typeof this.simulator?.simulateFill === 'function'
            ? this.simulator.simulateFill({
                symbol,
                side: exitSide,
                qty,
                referencePrice,
                orderId: `pg_exit_${trade.id}_${now}`,
                allowPartialFill: false,
                orderType: 'market'
            })
            : null;

        // Protective market exits must never fail silently if simulateFill rolls its tiny rejectProbability;
        // apply conservative 12 bps spread/impact + 25 bps crypto taker fee fallback when needed.
        const fallbackFillPrice = referencePrice * (exitSide === 'sell' ? (1 - 0.0012) : (1 + 0.0012));
        const exitFillPrice = (simFill && simFill.accepted !== false && Number(simFill.filledPrice) > 0)
            ? Number(simFill.filledPrice)
            : fallbackFillPrice;
        const exitFee = (simFill && simFill.accepted !== false && Number.isFinite(Number(simFill.fee)))
            ? Number(simFill.fee)
            : (exitFillPrice * qty * 0.0025);

        const direction = isLong ? 1 : -1;
        const grossPnl = (exitFillPrice - entryPrice) * qty * direction;
        const netPnl = grossPnl - entryFee - exitFee;
        const notionalEntry = entryPrice * qty;
        const netPnlPct = notionalEntry > 0 ? netPnl / notionalEntry : 0;

        const closed = this.tradeLogger.logTradeExit(trade.id, {
            exitPrice: exitFillPrice,
            pnl: netPnl,
            pnlPct: netPnlPct,
            exitFee,
            modeledExecutionCost: Number(simFill?.executionCostUsd ?? (Math.abs(referencePrice - exitFillPrice) * qty + exitFee)),
            paperFill: simFill?.accepted === true ? simFill : null,
            reason: trigger.reason,
            strategy: trade.strategy || 'paper'
        });

        if (!closed) return null;

        this.watermarks.delete(String(trade.id));
        if (trade.order_id) this.watermarks.delete(String(trade.order_id));

        try {
            this.tradeLogger.logLifecycleEvent?.({
                tradeId: trade.id,
                orderId: trade.order_id || null,
                symbol,
                stage: 'guardian_paper_exit',
                actor: 'PaperPositionGuardian',
                status: 'closed',
                payload: {
                    reason: trigger.reason,
                    triggerPrice: trigger.triggerPrice,
                    markPrice: trigger.markPrice,
                    exitFillPrice,
                    entryPrice,
                    qty,
                    entryFee,
                    exitFee,
                    grossPnl,
                    netPnl,
                    quoteSource: quote.source
                }
            });
        } catch {
            // Non-blocking lifecycle audit
        }

        if (netPnl < 0) {
            try { this.guardrails?.recordLoss?.(Math.abs(netPnl)); } catch {}
        }
        try {
            this.riskManager?.recordTradeResult?.({
                symbol,
                pnl: netPnl,
                side: trade.side,
                strategy: trade.strategy || 'paper'
            });
        } catch {}

        const summary = {
            tradeId: trade.id,
            orderId: trade.order_id || null,
            symbol,
            side: trade.side,
            exitSide,
            qty,
            entryPrice,
            exitPrice: exitFillPrice,
            entryFee,
            exitFee,
            pnl: Number(netPnl.toFixed(6)),
            pnlPct: Number((netPnlPct * 100).toFixed(4)),
            reason: trigger.reason,
            strategy: trade.strategy || 'paper',
            closedAt: new Date(now).toISOString()
        };

        this.closedHistory.push(summary);
        if (this.closedHistory.length > 100) {
            this.closedHistory = this.closedHistory.slice(-100);
        }

        console.log(
            `[PaperGuardian] Closed #${trade.id} ${symbol} (${trigger.reason}): ` +
            `entry $${entryPrice.toFixed(2)} -> exit $${exitFillPrice.toFixed(2)}, net PnL $${netPnl.toFixed(2)}`
        );

        this._broadcast({
            type: 'paper_position_closed',
            data: summary
        });
        this.emit('paper_guardian:closed', summary);
        return summary;
    }

    /**
     * Evaluate all open paper positions once and execute any triggered exits.
     * Safe to invoke directly in deterministic tests or manual reconciliation.
     */
    async evaluateNow({ now = Date.now() } = {}) {
        if (this._evaluating) return { checked: 0, closed: [] };
        this._evaluating = true;

        try {
            if (!this.tradeLogger?.db) this.tradeLogger?.initialize?.();
            const openTrades = (this.tradeLogger?.getOpenTrades?.() || []).filter(t => this._isPaperCandidate(t));

            const guardedTrades = openTrades.filter(t => !this._isActivelyManagedByRunningSession(t));
            this.lastGuardedCount = guardedTrades.length;
            this.lastCheck = new Date(now).toISOString();

            // Prune watermarks for trades that are no longer open
            const openIds = new Set();
            for (const row of openTrades) {
                if (row.id != null) openIds.add(String(row.id));
                if (row.order_id) openIds.add(String(row.order_id));
            }
            for (const key of this.watermarks.keys()) {
                if (!openIds.has(key)) this.watermarks.delete(key);
            }

            if (guardedTrades.length === 0) {
                return { checked: 0, closed: [] };
            }

            // Fetch at most one quote per unique symbol per tick
            const quotesBySymbol = new Map();
            for (const trade of guardedTrades) {
                const sym = String(trade.symbol || '').toUpperCase();
                if (!quotesBySymbol.has(sym)) {
                    const quote = await this._fetchQuote(sym);
                    quotesBySymbol.set(sym, quote);
                }
            }

            const closed = [];
            for (const trade of guardedTrades) {
                const sym = String(trade.symbol || '').toUpperCase();
                const quote = quotesBySymbol.get(sym);
                if (!quote) continue;

                const trigger = this._evaluateTrigger(trade, quote, now);
                if (!trigger) continue;

                const result = await this._executePaperExit(trade, quote, trigger, now);
                if (result) closed.push(result);
            }

            return {
                checked: guardedTrades.length,
                closed
            };
        } finally {
            this._evaluating = false;
        }
    }

    _broadcast(message) {
        const clients = this.dashboardClients || global.SOMA_TRADING?.guardian?.dashboardClients;
        if (!clients || clients.size === 0) return;
        const payload = JSON.stringify(message);
        clients.forEach(client => {
            if (client?.readyState === 1) {
                try { client.send(payload); } catch {}
            }
        });
    }

    getStatus() {
        return {
            isRunning: this.isRunning,
            pollIntervalMs: this.pollIntervalMs,
            lastCheck: this.lastCheck,
            guardedOpenPositions: this.lastGuardedCount,
            trackedWatermarks: this.watermarks.size,
            recentCloses: this.closedHistory.slice(-20)
        };
    }
}

export const paperPositionGuardian = new PaperPositionGuardian();
export default PaperPositionGuardian;
