/**
 * server/finance/MachineBSignalBridge.js
 * 
 * Quantitative Sentinel Ingress Bridge for Machine B (192.0.2.250).
 * Receives high-conviction RSI divergence signals broadcast by MAX_SENTINEL over WebSocket.
 * 
 * Safety & Execution Protocol:
 * 1. Schema Validation & Normalization for symbols, side, confidence, and metadata.
 * 2. Freshness Gate: Rejects signals older than 120s or >15s in the future.
 * 3. Idempotency Gate: Cryptographically deduplicates replayed signal broadcasts.
 * 4. Risk Governance: Verifies RiskGateway state and enforces strict $250 max position cap.
 * 5. Paper Execution & Persistence: Fills via PaperExecutionSimulator with realistic 30 bps
 *    taker friction and logs synchronously to SQLite TradeLogger trades table.
 * 6. Position Guardianship: Registers stop loss and take profit targets with PositionGuardian.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import riskGateway from './RiskGateway.js';
import TradingGuardrails from './TradingGuardrails.js';
import tradeLogger from './TradeLogger.js';
import paperExecutionSimulator, { calculateUsableNotional } from './PaperExecutionSimulator.js';
import { normalizeTradingIntent, allowsAutonomousEntries } from './TradingIntentPolicy.js';

const SIGNALS_DIR = path.resolve(process.cwd(), 'data', 'trading', 'signals');
const JOURNAL_FILE = path.join(SIGNALS_DIR, 'machine_b_ingress_journal.jsonl');
const SUPPORTED_SYMBOLS = new Set(['SOL-USD', 'ETH-USD', 'BTC-USD', 'SOL-USDT', 'ETH-USDT', 'BTC-USDT']);
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000; // 10 minutes

export class MachineBSignalBridge {
    constructor(options = {}) {
        this.maxOrderValueUsd = Number(options.maxOrderValueUsd || 250); // $250 hard paper cap
        this.maxDollarRiskPerTrade = Number(options.maxDollarRiskPerTrade || 5.0); // $5.00 max planned risk
        this.minConfidence = Number(options.minConfidence || 0.70);       // Sentinel sends 0.81
        this.maxTimeSkewMs = Number(options.maxTimeSkewMs || 120_000);    // 120s max age
        this.defaultMaxHoldMs = Number(options.defaultMaxHoldMs || 12 * 60 * 60 * 1000); // 12h paper hold cap
        this.enforceTradingIntent = options.enforceTradingIntent === true;
        this.maxOpenPerSymbol = options.maxOpenPerSymbol != null
            ? Number(options.maxOpenPerSymbol)
            : (this.enforceTradingIntent ? 1 : Infinity);
        this.enforceRegimeGate = options.enforceRegimeGate != null
            ? Boolean(options.enforceRegimeGate)
            : this.enforceTradingIntent;
        this.journalPath = options.journalPath || process.env.SOMA_MACHINE_B_JOURNAL_PATH || JOURNAL_FILE;
        this.idempotencyCache = new Map();
        this._ensureJournalDir();
    }

    _ensureJournalDir() {
        try {
            const dir = path.dirname(this.journalPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        } catch (_) {}
    }

    _pruneCache(now) {
        if (this.idempotencyCache.size > 1000) {
            for (const [key, item] of this.idempotencyCache.entries()) {
                if (now - item.timestamp > IDEMPOTENCY_TTL_MS) {
                    this.idempotencyCache.delete(key);
                }
            }
        }
    }

    getTradingIntent() {
        try {
            const file = path.resolve(process.cwd(), 'data', 'trading', 'trading-intent.json');
            if (fs.existsSync(file)) {
                return normalizeTradingIntent(JSON.parse(fs.readFileSync(file, 'utf8')));
            }
        } catch (_) {}
        return normalizeTradingIntent({}, 'stopped');
    }

    /**
     * Ingest and execute an incoming signal from Machine B.
     */
    async handleIncomingSignal(payload = {}, options = {}) {
        const now = Date.now();
        this._pruneCache(now);

        // 1. Topic & Type Discrimination
        const isSentinelSignal = payload.type === 'market_signal' || payload.topic === 'trading.signal';
        if (!isSentinelSignal && !payload.data && !payload.symbol) {
            return { ok: false, decision: 'REJECTED_UNKNOWN_TYPE', error: 'Payload does not match market_signal or trading.signal format' };
        }

        const source = String(payload.source || 'machine_b_sentinel').trim();
        const signalData = payload.data || payload;

        // 2. Symbol Normalization & Universe Check
        const rawSymbol = String(signalData.symbol || '').trim().toUpperCase().replace('/', '-');
        const symbol = rawSymbol.endsWith('-USDT') ? rawSymbol.replace('-USDT', '-USD') : rawSymbol;
        if (!SUPPORTED_SYMBOLS.has(symbol) && !SUPPORTED_SYMBOLS.has(rawSymbol)) {
            return { ok: false, decision: 'REJECTED_UNSUPPORTED_SYMBOL', error: `Symbol ${rawSymbol} is outside the supported trading universe` };
        }

        // 3. Side & Confidence Validation
        const side = String(signalData.side || '').toLowerCase().trim();
        if (!['buy', 'sell', 'close', 'hold'].includes(side)) {
            return { ok: false, decision: 'REJECTED_INVALID_SIDE', error: `Invalid side: ${side}. Must be buy, sell, close, or hold` };
        }

        const confidence = Number(signalData.confidence ?? signalData.metadata?.confidence ?? (['close', 'hold'].includes(side) ? 1.0 : 0));
        if (['buy', 'sell'].includes(side) && (!Number.isFinite(confidence) || confidence < this.minConfidence)) {
            return { ok: false, decision: 'REJECTED_LOW_CONFIDENCE', error: `Confidence ${confidence} is below minimum threshold ${this.minConfidence}` };
        }

        // 4. Metadata & Price Validation
        const metadata = signalData.metadata || {};
        const price = Number(metadata.price ?? signalData.price ?? 0);
        if (['buy', 'sell'].includes(side) && (!Number.isFinite(price) || price <= 0)) {
            return { ok: false, decision: 'REJECTED_INVALID_PRICE', error: `Positive finite price required. Received: ${price}` };
        }

        // 5. Freshness & Directional Skew Gate
        const sigTimestamp = Number(metadata.timestamp ?? signalData.timestamp ?? payload.timestamp ?? now);
        if (!Number.isFinite(sigTimestamp) || sigTimestamp > now + 15_000) {
            return { ok: false, decision: 'REJECTED_FUTURE', error: `Signal timestamp is in the future (${Math.round((sigTimestamp - now) / 1000)}s ahead)` };
        }
        if (now - sigTimestamp > this.maxTimeSkewMs) {
            return { ok: false, decision: 'REJECTED_STALE', error: `Signal timestamp is stale (${Math.round((now - sigTimestamp) / 1000)}s old)` };
        }

        // 6. Cryptographic Idempotency & Deduplication
        const idempotencyKey = crypto.createHash('sha256')
            .update(`${source}:${symbol}:${side}:${sigTimestamp}:${price}`)
            .digest('hex');
        const cached = this.idempotencyCache.get(idempotencyKey);
        if (cached && (now - cached.timestamp < IDEMPOTENCY_TTL_MS)) {
            return { ...cached.receipt, duplicate: true };
        }

        // 7. HOLD Posture (permitted even during halt/pause)
        if (side === 'hold') {
            const receipt = {
                ok: true,
                signalId: `sig_mb_${now}_${Math.random().toString(36).substring(2, 7)}`,
                decision: 'OBSERVED_HOLD',
                source,
                symbol,
                side,
                confidence,
                timestamp: now,
                reason: 'Worker emitted neutral/hold posture'
            };
            this.idempotencyCache.set(idempotencyKey, { receipt, timestamp: now });
            this._logJournal(receipt);
            return receipt;
        }

        // 8. CLOSE Order Execution (Reduce-only protective exits — always permitted even during hard halt)
        if (side === 'close') {
            if (!tradeLogger.db?.open) tradeLogger.initialize();
            const openTrades = tradeLogger.getOpenTrades().filter(t => t.symbol === symbol && t.mode === 'paper');

            if (openTrades.length === 0) {
                const rejectReceipt = {
                    ok: false,
                    decision: 'REJECTED_NO_HELD_POSITION',
                    source,
                    symbol,
                    error: `Cannot execute close signal: no open position held for ${symbol}`
                };
                this.idempotencyCache.set(idempotencyKey, { receipt: rejectReceipt, timestamp: now });
                this._logJournal(rejectReceipt);
                return rejectReceipt;
            }

            const heldQty = openTrades.reduce((s, t) => s + Number(t.qty || 0), 0);
            const closeQty = signalData.quantity ? Number(signalData.quantity) : heldQty;

            if (closeQty > heldQty + 1e-7) {
                const rejectReceipt = {
                    ok: false,
                    decision: 'REJECTED_REDUCE_ONLY_VIOLATION',
                    source,
                    symbol,
                    error: `Exit quantity (${closeQty}) exceeds held position (${heldQty}) for ${symbol}`
                };
                this.idempotencyCache.set(idempotencyKey, { receipt: rejectReceipt, timestamp: now });
                this._logJournal(rejectReceipt);
                return rejectReceipt;
            }

            const primaryIsLong = String(openTrades[0]?.side || 'buy').toLowerCase() !== 'sell';
            const primaryExitSide = primaryIsLong ? 'sell' : 'buy';

            // Pre-flight validation through RiskGateway with strict reduce-only parameters
            try {
                await riskGateway.validateOrder({
                    symbol,
                    side: primaryExitSide,
                    qty: closeQty,
                    price,
                    broker: 'machine_b_sentinel_bridge',
                    intent: 'exit',
                    isExit: true,
                    reduceOnly: true,
                    heldQty
                });
            } catch (rgExitErr) {
                const rejectReceipt = {
                    ok: false,
                    decision: 'REJECTED_RISK_GATEWAY_EXIT',
                    source,
                    symbol,
                    error: rgExitErr.message
                };
                this._logJournal(rejectReceipt);
                return rejectReceipt;
            }

            let remainingToClose = closeQty;
            let closedCount = 0;
            let totalNetPnl = 0;
            for (const openTrade of openTrades) {
                if (remainingToClose <= 0) break;
                const refExitPrice = price > 0 ? price : Number(openTrade.entry_price);
                const tradeQty = Number(openTrade.qty || 0);
                const isLong = String(openTrade.side || 'buy').toLowerCase() !== 'sell';
                const exitSide = isLong ? 'sell' : 'buy';
                const direction = isLong ? 1 : -1;
                const totalEntryFee = Number(openTrade.entry_fee || 0);

                if (remainingToClose >= tradeQty) {
                    // Full close of this trade row with realistic exit friction + full fee deduction
                    const simExit = paperExecutionSimulator.simulateFill
                        ? paperExecutionSimulator.simulateFill({
                            symbol,
                            side: exitSide,
                            qty: tradeQty,
                            referencePrice: refExitPrice,
                            orderId: `mb_close_${openTrade.id}_${now}`,
                            allowPartialFill: false,
                            orderType: 'market'
                        })
                        : null;
                    const exitFillPrice = (simExit && simExit.accepted !== false && Number(simExit.filledPrice) > 0)
                        ? Number(simExit.filledPrice)
                        : refExitPrice;
                    const exitFee = (simExit && simExit.accepted !== false && Number.isFinite(Number(simExit.fee)))
                        ? Number(simExit.fee)
                        : (exitFillPrice * tradeQty * 0.0025);
                    const netPnl = (exitFillPrice - openTrade.entry_price) * tradeQty * direction - totalEntryFee - exitFee;
                    const notional = openTrade.entry_price * tradeQty;

                    tradeLogger.logTradeExit(openTrade.id, {
                        exitPrice: exitFillPrice,
                        pnl: netPnl,
                        pnlPct: notional > 0 ? netPnl / notional : 0,
                        exitFee,
                        paperFill: simExit?.accepted === true ? simExit : null,
                        reason: 'MACHINE_B_CLOSE_SIGNAL'
                    });
                    totalNetPnl += netPnl;
                    remainingToClose -= tradeQty;
                    closedCount++;
                } else {
                    // Partial close of this trade row: allocate entry_fee proportionally and preserve stops on residual
                    const closedRatio = tradeQty > 0 ? (remainingToClose / tradeQty) : 1;
                    const allocatedEntryFee = totalEntryFee * closedRatio;
                    const residualEntryFee = Math.max(0, totalEntryFee - allocatedEntryFee);
                    const simExit = paperExecutionSimulator.simulateFill
                        ? paperExecutionSimulator.simulateFill({
                            symbol,
                            side: exitSide,
                            qty: remainingToClose,
                            referencePrice: refExitPrice,
                            orderId: `mb_pclose_${openTrade.id}_${now}`,
                            allowPartialFill: false,
                            orderType: 'market'
                        })
                        : null;
                    const exitFillPrice = (simExit && simExit.accepted !== false && Number(simExit.filledPrice) > 0)
                        ? Number(simExit.filledPrice)
                        : refExitPrice;
                    const exitFee = (simExit && simExit.accepted !== false && Number.isFinite(Number(simExit.fee)))
                        ? Number(simExit.fee)
                        : (exitFillPrice * remainingToClose * 0.0025);
                    const netPnl = (exitFillPrice - openTrade.entry_price) * remainingToClose * direction - allocatedEntryFee - exitFee;
                    const notional = openTrade.entry_price * remainingToClose;

                    tradeLogger.db.prepare('UPDATE trades SET qty = ?, entry_fee = ? WHERE id = ?')
                        .run(remainingToClose, allocatedEntryFee, openTrade.id);

                    tradeLogger.logTradeExit(openTrade.id, {
                        exitPrice: exitFillPrice,
                        pnl: netPnl,
                        pnlPct: notional > 0 ? netPnl / notional : 0,
                        exitFee,
                        paperFill: simExit?.accepted === true ? simExit : null,
                        reason: 'MACHINE_B_PARTIAL_CLOSE_SIGNAL'
                    });

                    const residualQty = parseFloat((tradeQty - remainingToClose).toFixed(6));
                    const residualOrderId = `${openTrade.order_id}_residual_${now}`;
                    const residualId = tradeLogger.logTradeEntry({
                        symbol,
                        side: openTrade.side,
                        qty: residualQty,
                        entryPrice: openTrade.entry_price,
                        expectedPrice: openTrade.entry_price,
                        filledPrice: openTrade.entry_price,
                        entryFee: residualEntryFee,
                        strategy: openTrade.strategy,
                        regime: openTrade.regime,
                        orderId: residualOrderId,
                        strategyVersion: openTrade.strategy_version,
                        stopLoss: openTrade.stop_loss,
                        takeProfit: openTrade.take_profit,
                        trailingStopPct: openTrade.trailing_stop_pct,
                        maxHoldMs: openTrade.max_hold_ms,
                        mode: openTrade.mode || 'paper',
                        broker: openTrade.broker || 'machine_b_sentinel_bridge'
                    });
                    global.SOMA_PAPER_GUARDIAN?.registerTrade?.({
                        id: residualId,
                        orderId: residualOrderId,
                        entryPrice: openTrade.entry_price
                    });
                    totalNetPnl += netPnl;
                    remainingToClose = 0;
                    closedCount++;
                }
            }

            const receipt = {
                ok: true,
                signalId: `sig_mb_close_${now}`,
                decision: 'PAPER_CLOSED',
                source,
                symbol,
                closedQty: closeQty,
                closedTradesCount: closedCount,
                netPnl: parseFloat(totalNetPnl.toFixed(6)),
                timestamp: now
            };
            this.idempotencyCache.set(idempotencyKey, { receipt, timestamp: now });
            this._logJournal(receipt);
            return receipt;
        }

        // 9. Risk Gateway Circuit Breaker Check (entries blocked during hard halt)
        if (riskGateway?.isHardHalted) {
            return { ok: false, decision: 'REJECTED_HALTED', error: 'Risk Gateway is in hard halt state. Trading disarmed.' };
        }

        // 9a. Spot crypto short-selling guard
        if (side === 'sell' && options.allowSpotShort !== true) {
            const shortRejected = {
                ok: false,
                decision: 'REJECTED_SPOT_SHORT_DISALLOWED',
                source,
                symbol,
                side,
                timestamp: now,
                error: 'Spot crypto short entries are disallowed on Machine B ingress'
            };
            this._logJournal(shortRejected);
            return shortRejected;
        }

        // 9b. Operator Trading Intent Gate (respects /api/autonomous/pause & symbol-level pauses on live ingress)
        if (this.enforceTradingIntent || options.enforceTradingIntent === true) {
            const intent = typeof options.getTradingIntent === 'function'
                ? options.getTradingIntent()
                : this.getTradingIntent();
            const entriesAllowed = allowsAutonomousEntries(intent) || intent?.paperMissionEnabled === true;
            const symbolPaused = Boolean(intent?.pausedSymbols?.[symbol]);
            if (!entriesAllowed || symbolPaused) {
                const pausedReceipt = {
                    ok: false,
                    decision: 'OBSERVED_PAUSED_INTENT',
                    source,
                    symbol,
                    side,
                    confidence,
                    timestamp: now,
                    error: symbolPaused
                        ? `Symbol ${symbol} is paused by operator trading intent`
                        : `Autonomous paper entries are currently paused (desiredState=${intent?.desiredState || 'stopped'})`
                };
                this._logJournal(pausedReceipt);
                return pausedReceipt;
            }
        }

        // 9c. Market Regime Gate (block catching falling knives in CRASH / TRENDING_DOWN)
        if (this.enforceRegimeGate || options.enforceRegimeGate === true) {
            const regimeDetector = options.regimeDetector || global.SOMA_TRADING?.regimeDetector;
            const liveRegime = String(
                regimeDetector?.getCachedRegimeInfo?.(symbol)?.regime
                || regimeDetector?.getCachedRegime?.(symbol)
                || ''
            ).toUpperCase();
            if (side === 'buy' && (liveRegime === 'CRASH' || liveRegime === 'TRENDING_DOWN')) {
                const regimeRejected = {
                    ok: false,
                    decision: 'REJECTED_REGIME_BLOCKED',
                    source,
                    symbol,
                    side,
                    regime: liveRegime,
                    timestamp: now,
                    error: `Blocked buy entry for ${symbol} during ${liveRegime} regime`
                };
                this._logJournal(regimeRejected);
                return regimeRejected;
            }
        }

        // 9d. Per-symbol open position cap (prevent stacking duplicate exposure)
        const maxOpen = Number(options.maxOpenPerSymbol ?? this.maxOpenPerSymbol);
        if (Number.isFinite(maxOpen) && maxOpen >= 1) {
            if (!tradeLogger.db?.open) tradeLogger.initialize();
            const openOnSymbol = tradeLogger.getOpenTrades().filter(
                t => String(t.symbol || '').toUpperCase() === symbol && String(t.mode || 'paper').toLowerCase() === 'paper'
            );
            if (openOnSymbol.length >= maxOpen) {
                const capRejected = {
                    ok: false,
                    decision: 'REJECTED_MAX_OPEN_PER_SYMBOL',
                    source,
                    symbol,
                    side,
                    openCount: openOnSymbol.length,
                    maxOpenPerSymbol: maxOpen,
                    timestamp: now,
                    error: `Already holding ${openOnSymbol.length}/${maxOpen} open paper position(s) for ${symbol}`
                };
                this._logJournal(capRejected);
                return capRejected;
            }
        }

        // 10. Dual-Constraint Position Sizing: Notional Cap ($250) + Dynamic Equity-Calibrated Risk
        const requestedQty = Number(signalData.quantity || 1.0);
        const stopPrice = metadata.stopLoss ? Number(metadata.stopLoss) : (price * (side === 'buy' ? 0.98 : 1.02));

        if (!Number.isFinite(price) || price <= 0) {
            return { ok: false, decision: 'REJECTED_INVALID_PRICE', error: `Positive finite price required. Received: ${price}` };
        }
        if (!Number.isFinite(stopPrice) || stopPrice <= 0) {
            return { ok: false, decision: 'REJECTED_INVALID_STOP', error: `Positive finite stop price required. Received: ${stopPrice}` };
        }
        if ((side === 'buy' && stopPrice >= price) || (side === 'sell' && stopPrice <= price)) {
            return { ok: false, decision: 'REJECTED_INVALID_STOP_DIRECTION', error: `Stop loss ${stopPrice} is on the wrong side of ${side} price ${price}` };
        }
        const riskPerUnit = Math.abs(price - stopPrice);
        if (riskPerUnit === 0) {
            return { ok: false, decision: 'REJECTED_ZERO_STOP_DISTANCE', error: 'Stop distance cannot be zero' };
        }

        const accountEquity = Number(options.accountEquity || 10000);
        const riskPercent = Number(options.riskPercent || 0.01); // 1% default
        const maxDollarRiskCap = Number(options.maxDollarRiskPerTrade || this.maxDollarRiskPerTrade || 5.0);
        const maxDollarRisk = Math.min(accountEquity * riskPercent, maxDollarRiskCap);

        const quantityByRisk = maxDollarRisk / riskPerUnit;
        const frictionModel = calculateUsableNotional({
            maxPositionValue: this.maxOrderValueUsd,
            takerFeeBps: options.takerFeeBps,
            spreadBps: options.spreadBps,
            slippageBps: options.slippageBps,
            safetyBufferBps: options.safetyBufferBps,
            fundingBps: options.fundingBps
        });
        const quantityByNotional = frictionModel.usableNotional / price;

        const rawExecutionQty = Math.min(requestedQty, quantityByRisk, quantityByNotional);
        if (rawExecutionQty <= 0 || !Number.isFinite(rawExecutionQty)) {
            return { ok: false, decision: 'REJECTED_INVALID_CALCULATED_QTY', error: 'Calculated quantity is invalid' };
        }
        const executionQty = parseFloat(rawExecutionQty.toFixed(6));
        const estimatedNotional = executionQty * price;

        // 11. RiskGateway Pre-Flight Check (fail-closed gate and entry vs exit classification)
        let checkedAt;
        try {
            await riskGateway.validateOrder({
                symbol,
                side,
                qty: executionQty,
                price,
                broker: 'machine_b_sentinel_bridge',
                intent: 'entry',
                isExit: false
            });
            checkedAt = new Date().toISOString();
        } catch (riskErr) {
            const rejectedReceipt = {
                ok: false,
                decision: 'REJECTED_RISK_GATEWAY',
                source,
                symbol,
                error: riskErr.message
            };
            this._logJournal(rejectedReceipt);
            return rejectedReceipt;
        }

        // 12. Guardrails Pre-Flight Check
        const guardrails = options.guardrails || global.SOMA_TRADING?.guardrails || new TradingGuardrails({ requireMarketHours: false });
        const guardrailCheck = guardrails.validateTrade(
            { symbol, side, qty: executionQty, value: estimatedNotional },
            { strategy: { confidence, name: 'machine_b_rsi_divergence' } }
        );

        if (!guardrailCheck.allowed) {
            const rejectedReceipt = {
                ok: false,
                decision: 'REJECTED_GUARDRAIL',
                source,
                symbol,
                error: `Blocked by guardrails: ${guardrailCheck.reason}`,
                guardrailCheck
            };
            this._logJournal(rejectedReceipt);
            return rejectedReceipt;
        }

        // 12. Simulate Fill via PaperExecutionSimulator (with 30 bps taker fee & slippage)
        const orderId = `mb_order_${idempotencyKey}`;
        if (!tradeLogger.db?.open) tradeLogger.initialize();
        const existing = tradeLogger.db?.prepare('SELECT id, status FROM trades WHERE order_id = ? LIMIT 1').get(orderId);
        if (existing) return { ok: false, decision: 'REJECTED_DUPLICATE_ORDER', duplicate: true, orderId, tradeId: existing.id };
        const simulatedFill = paperExecutionSimulator.simulateFill
            ? paperExecutionSimulator.simulateFill({
                symbol,
                side,
                qty: executionQty,
                referencePrice: price,
                orderId,
                allowPartialFill: false,
                orderType: 'market'
            })
            : null;

        if (simulatedFill && simulatedFill.accepted === false) {
            const rejectedFill = {
                ok: false,
                decision: 'REJECTED_SIMULATED_FILL',
                source,
                symbol,
                orderId,
                timestamp: now,
                error: simulatedFill.reason || 'Paper fill simulator rejected order'
            };
            this._logJournal(rejectedFill);
            return rejectedFill;
        }

        const fillPrice = Number(simulatedFill?.filledPrice || simulatedFill?.fillPrice || price);
        const fee = Number(simulatedFill?.fee || (fillPrice * executionQty * 0.0025));
        const isBuy = side === 'buy';
        const stopLoss = metadata.stopLoss ? Number(metadata.stopLoss) : (fillPrice * (isBuy ? 0.98 : 1.02));
        const takeProfit = metadata.takeProfit ? Number(metadata.takeProfit) : (fillPrice * (isBuy ? 1.05 : 0.95));
        const trailingStopPct = metadata.trailingStopPct != null ? Number(metadata.trailingStopPct) : null;
        const maxHoldMs = Number(metadata.maxHoldMs || this.defaultMaxHoldMs);
        const strategyId = metadata.strategy || 'machine_b_rsi_divergence';
        const strategyVersion = metadata.strategyVersion;

        // 13. Persist to SQLite TradeLogger & Register with PaperPositionGuardian
        let insertedTradeId = null;
        try {
            insertedTradeId = tradeLogger.logTradeEntry({
                orderId,
                symbol,
                side,
                qty: executionQty,
                entryPrice: fillPrice,
                filledPrice: fillPrice,
                expectedPrice: price,
                slippagePct: simulatedFill?.slippagePct ?? 0.02,
                strategy: strategyId,
                strategyVersion,
                attribution: { strategyId, strategyVersion, symbol, timeframe: metadata.timeframe,
                    signalSource: source, ruleVersion: metadata.ruleVersion, parameterHash: metadata.parameterHash,
                    runId: metadata.runId, executionMode: 'paper', signalMode: signalData.mode ?? payload.mode },
                regime: metadata.signalType || 'bullish_divergence',
                evidenceType: 'paper_trade',
                mode: 'paper',
                broker: 'machine_b_sentinel_bridge',
                paperFill: simulatedFill?.accepted === true ? simulatedFill : null,
                paperAdmission: { source: 'RiskGateway', admitted: true, checkedAt,
                    signal: side, sourceProposalId: idempotencyKey, guardrailsAllowed: true, sourceSignalTime: sigTimestamp },
                entryFee: fee,
                stopLoss,
                takeProfit,
                trailingStopPct,
                maxHoldMs
            });
            global.SOMA_PAPER_GUARDIAN?.registerTrade?.({
                id: insertedTradeId,
                orderId,
                entryPrice: fillPrice
            });
        } catch (dbErr) {
            console.warn('[MachineBSignalBridge] TradeLogger persistence warning:', dbErr.message);
        }
        if (insertedTradeId == null) {
            const failure = { ok: false, decision: 'PAPER_LOG_FAILED', source, symbol, orderId, timestamp: now };
            this._logJournal(failure);
            return failure;
        }

        // 14. Build Receipt & Journal
        const receipt = {
            ok: true,
            decision: 'PAPER_EXECUTE',
            orderId,
            tradeId: insertedTradeId ? Number(insertedTradeId) : null,
            source,
            symbol,
            side,
            quantity: executionQty,
            requestedQuantity: requestedQty,
            fillPrice,
            fee,
            notionalValue: parseFloat((fillPrice * executionQty).toFixed(2)),
            confidence,
            strategy: metadata.strategy || 'rsi_divergence',
            signalType: metadata.signalType || 'bullish_divergence',
            stopLoss,
            takeProfit,
            trailingStopPct,
            maxHoldMs,
            timestamp: now,
            executedAt: new Date(now).toISOString()
        };

        this.idempotencyCache.set(idempotencyKey, { receipt, timestamp: now });
        this._logJournal(receipt);

        console.log(`[MachineBSignalBridge] 🚀 Executed Machine B signal: ${side.toUpperCase()} ${executionQty} ${symbol} @ $${fillPrice.toFixed(2)} (SL: $${stopLoss.toFixed(2)}, TP: $${takeProfit.toFixed(2)}, Value: $${receipt.notionalValue})`);
        return receipt;
    }

    _logJournal(entry) {
        try {
            fs.appendFileSync(this.journalPath, JSON.stringify(entry) + '\n');
        } catch (_) {}
    }
}

export const machineBSignalBridge = new MachineBSignalBridge({
    enforceTradingIntent: true,
    maxOpenPerSymbol: 1,
    enforceRegimeGate: true
});
export default machineBSignalBridge;
