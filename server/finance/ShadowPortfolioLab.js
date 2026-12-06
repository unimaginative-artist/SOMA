import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { conservativeReturnInterval } from './TradingResearchValidator.js';
import { backtestBars } from './CompiledStrategyBacktester.js';
import { barTimestampMs } from './TradingDataFreshness.js';

const MAX_ACTIVE_CANDIDATES = 64;
const STALE_ZERO_TRADE_MS = 14 * 24 * 60 * 60 * 1000;

function compactCandidate(candidate = {}) {
    if (!candidate || typeof candidate !== 'object') return {};
    const cs = candidate.compiledStrategy;
    return {
        id: candidate.id || null,
        key: candidate.key || null,
        strategyId: candidate.strategyId || cs?.strategyId || null,
        symbol: candidate.symbol || cs?.symbol || null,
        assetClass: candidate.assetClass || cs?.assetClass || 'crypto',
        regime: candidate.regime || candidate.targetRegime || null,
        economicsVersion: candidate.economicsVersion || cs?.economicsVersion || null,
        paperOnly: candidate.paperOnly !== false,
        offlineOnly: Boolean(candidate.offlineOnly),
        promotionDomain: candidate.promotionDomain ? structuredClone(candidate.promotionDomain) : undefined,
        sealedHoldoutStartTimestamp: candidate.sealedHoldoutStartTimestamp || null,
        compiledStrategy: cs ? {
            id: cs.id || null,
            strategyId: cs.strategyId || candidate.strategyId || null,
            symbol: cs.symbol || candidate.symbol || null,
            assetClass: cs.assetClass || candidate.assetClass || 'crypto',
            paperOnly: cs.paperOnly !== false,
            economicsVersion: cs.economicsVersion || candidate.economicsVersion || null,
            dsl: cs.dsl ? structuredClone(cs.dsl) : {}
        } : undefined
    };
}

function candidateFingerprint(candidate) {
    return crypto.createHash('sha256').update(JSON.stringify({
        symbol: candidate.symbol, strategyId: candidate.strategyId,
        economicsVersion: candidate.economicsVersion,
        compiledEconomicsVersion: candidate.compiledStrategy?.economicsVersion,
        promotionDomain: candidate.promotionDomain || undefined,
        dsl: candidate.compiledStrategy?.dsl
    })).digest('hex');
}

export class ShadowPortfolioLab {
    constructor({ statePath = path.join(process.cwd(), 'data', 'trading', 'shadow-portfolios.json'), now = Date.now } = {}) {
        this.statePath = statePath;
        this.now = now;
        this.state = { schemaVersion: 2, candidates: {} };
        try {
            const loaded = JSON.parse(fs.readFileSync(statePath, 'utf8'));
            if (loaded && typeof loaded === 'object') {
                this.state = {
                    schemaVersion: 2,
                    candidates: loaded.candidates && typeof loaded.candidates === 'object' ? loaded.candidates : {}
                };
                this._compactInMemory();
            }
        } catch {}
    }

    _compactInMemory() {
        const entries = Object.entries(this.state.candidates || {});
        const nowMs = this.now();
        const survivors = [];
        for (const [id, portfolio] of entries) {
            if (!portfolio || typeof portfolio !== 'object') continue;
            portfolio.candidate = compactCandidate(portfolio.candidate || { id, strategyId: portfolio.strategyId, symbol: portfolio.symbol });
            if (Array.isArray(portfolio.legacyClosedTrades)) {
                portfolio.legacyExcludedCount = Number(portfolio.legacyExcludedCount || 0) + portfolio.legacyClosedTrades.length;
                delete portfolio.legacyClosedTrades;
            }
            delete portfolio.equityCurve;
            if (Array.isArray(portfolio.closedTrades)) {
                portfolio.closedTrades = portfolio.closedTrades
                    .filter(trade => Number.isFinite(Number(trade?.pnl)))
                    .slice(-500)
                    .map(trade => {
                        const { bars, rawPayload, equityCurve, ...rest } = trade;
                        return { ...rest, pnl: Number(trade.pnl) };
                    });
            } else {
                portfolio.closedTrades = [];
            }
            if (Array.isArray(portfolio.recordedTradeKeys)) {
                portfolio.recordedTradeKeys = portfolio.recordedTradeKeys.slice(-1000);
            } else {
                portfolio.recordedTradeKeys = [];
            }
            const enrolledAt = Number(portfolio.enrolledAtMs) || Date.parse(portfolio.createdAt || '') || nowMs;
            const hasTrades = portfolio.closedTrades.length > 0;
            const isStaleEmpty = !hasTrades && (nowMs - enrolledAt > STALE_ZERO_TRADE_MS);
            if (isStaleEmpty) continue;
            survivors.push([id, portfolio, hasTrades ? 1 : 0, enrolledAt]);
        }
        survivors.sort((a, b) => (b[2] - a[2]) || (b[1].closedTrades.length - a[1].closedTrades.length) || (b[3] - a[3]));
        const nextCandidates = {};
        for (const [id, portfolio] of survivors.slice(0, MAX_ACTIVE_CANDIDATES)) {
            nextCandidates[id] = portfolio;
        }
        this.state.schemaVersion = 2;
        this.state.candidates = nextCandidates;
    }

    compact() {
        this._compactInMemory();
        this._save();
        return {
            candidates: Object.keys(this.state.candidates || {}).length,
            statePath: this.statePath
        };
    }

    register(candidate = {}, { initialBarTimestamp = null, historyStartTimestamp = null } = {}) {
        const id = String(candidate.id || candidate.strategyId || '');
        if (!id) throw new Error('Shadow candidate id is required');
        if (!this.state.candidates[id]) {
            const enrolledAtMs = this.now();
            this.state.candidates[id] = {
                id, strategyId: candidate.strategyId, symbol: candidate.symbol,
                candidate: compactCandidate(candidate),
                candidateFingerprint: candidateFingerprint(candidate),
                replayVersion: 3,
                enrolledAtMs,
                prospectiveStartTimestamp: Math.max(enrolledAtMs, barTimestampMs({ timestamp: initialBarTimestamp }) || 0),
                historyStartTimestamp: Number(historyStartTimestamp) || null,
                paperOnly: true, createdAt: new Date().toISOString(), closedTrades: [],
                lastEvaluatedBar: Number(initialBarTimestamp) || null,
                recordedTradeKeys: []
            };
            this._save();
        }
        return this.status(id);
    }

    /**
     * Replay only candles that arrived after a candidate was registered. This
     * is prospective shadow evidence, not a relabelled historical backtest.
     */
    replayCandidate(candidate = {}, bars = []) {
        const id = String(candidate.id || candidate.strategyId || '');
        const ordered = [...bars].sort((a, b) => barTimestampMs(a) - barTimestampMs(b));
        const latestTimestamp = barTimestampMs(ordered.at(-1));
        const portfolio = this.state.candidates[id];
        if (!portfolio) return this.register(candidate, { initialBarTimestamp: latestTimestamp, historyStartTimestamp: barTimestampMs(ordered[0]) });
        if (portfolio.replayVersion !== 3) {
            // Old replay liquidated every batch and used $1 as the notional.
            // Version 2 also admitted backfilled, already-completed candles.
            // Preserve observation count for audit, exclude them from readiness.
            portfolio.legacyExcludedCount = Number(portfolio.legacyExcludedCount || 0)
                + (portfolio.legacyClosedTrades?.length || 0)
                + (portfolio.closedTrades?.length || 0);
            delete portfolio.legacyClosedTrades;
            portfolio.closedTrades = [];
            portfolio.recordedTradeKeys = [];
            portfolio.replayVersion = 3;
            portfolio.enrolledAtMs = this.now();
            portfolio.candidate = compactCandidate(candidate);
            portfolio.candidateFingerprint = candidateFingerprint(candidate);
            portfolio.prospectiveStartTimestamp = Math.max(portfolio.enrolledAtMs, latestTimestamp || 0);
            portfolio.historyStartTimestamp = barTimestampMs(ordered[0]) || null;
            portfolio.lastEvaluatedBar = latestTimestamp || null;
            portfolio.migratedAt = new Date().toISOString();
            this._save();
            return this.status(id);
        }
        if (portfolio.candidateFingerprint !== candidateFingerprint(candidate)) {
            portfolio.replayBlockedReason = 'candidate_definition_changed';
            this._save();
            return this.status(id);
        }
        if (!portfolio.lastEvaluatedBar) {
            portfolio.lastEvaluatedBar = latestTimestamp || null;
            portfolio.prospectiveStartTimestamp = Math.max(Number(portfolio.enrolledAtMs) || this.now(), latestTimestamp || 0);
            portfolio.historyStartTimestamp = barTimestampMs(ordered[0]) || null;
            this._save();
            return this.status(id);
        }
        if (!latestTimestamp || latestTimestamp <= Number(portfolio.lastEvaluatedBar)) return this.status(id);

        // Replay the frozen prospective interval, not a fresh flat portfolio
        // every polling batch. This reconstructs positions across batch bounds.
        if (!portfolio.historyStartTimestamp) portfolio.historyStartTimestamp = barTimestampMs(ordered[0]);
        const replayBars = ordered.filter(bar => barTimestampMs(bar) >= portfolio.historyStartTimestamp);
        if (barTimestampMs(replayBars[0]) !== portfolio.historyStartTimestamp) {
            portfolio.replayBlockedReason = 'prospective_history_missing';
            this._save();
            return this.status(id);
        }
        const firstNewIndex = replayBars.findIndex(bar => barTimestampMs(bar) > Number(portfolio.prospectiveStartTimestamp));
        if (firstNewIndex < 0) return this.status(id);
        const result = backtestBars({
            bars: replayBars, candidate: portfolio.candidate, includeTrades: true,
            tradeStartIndex: firstNewIndex
        });
        portfolio.replayObservations=result.observations;
        const known = new Set(portfolio.recordedTradeKeys || []);
        for (const trade of result.tradeLedger || []) {
            // Mark-to-market at a dataset boundary is not an executed exit.
            if (trade.exitReason === 'end_of_data') continue;
            const key = `${trade.entryTime || trade.entryTimestamp || ''}:${trade.exitTime || trade.exitTimestamp || ''}:${trade.side}:${trade.entryPrice}:${trade.exitPrice}`;
            if (known.has(key)) continue;
            known.add(key);
            const notional = Number(trade.entryNotional || (trade.entryPrice * trade.qty));
            if (!(notional > 0) || !Number.isFinite(notional) || !Number.isFinite(trade.netReturn)) continue;
            portfolio.closedTrades.push({
                timestamp: trade.exitTime || trade.exitTimestamp || new Date().toISOString(),
                pnl: Number(trade.pnl), notional, return: trade.netReturn,
                source: 'prospective_shadow_replay', key
            });
        }
        portfolio.closedTrades = portfolio.closedTrades.filter(trade => Number.isFinite(Number(trade.pnl))).slice(-500);
        portfolio.recordedTradeKeys = Array.from(known).slice(-1000);
        portfolio.lastEvaluatedBar = latestTimestamp;
        portfolio.lastReplayAt = new Date().toISOString();
        portfolio.replayBlockedReason = null;
        this._save();
        return this.status(id);
    }

    recordClosedTrade(id, trade = {}) {
        const portfolio = this.state.candidates[id];
        if (!portfolio) throw new Error(`Unknown shadow portfolio: ${id}`);
        const pnl = Number(trade.pnl);
        const notional = Math.max(1, Number(trade.notional || 1));
        if (!Number.isFinite(pnl)) throw new Error('Shadow trade pnl must be finite');
        portfolio.closedTrades.push({
            timestamp: trade.timestamp || new Date().toISOString(), pnl, notional,
            return: pnl / notional, source: trade.source || 'paper_shadow_fill'
        });
        portfolio.closedTrades = portfolio.closedTrades.slice(-500);
        this._save();
        return this.status(id);
    }

    status(id) {
        const portfolio = this.state.candidates[id];
        if (!portfolio) return null;
        const trades = portfolio.replayVersion === 3 ? (portfolio.closedTrades || []) : [];
        const wins = trades.filter(trade => trade.pnl > 0);
        const losses = trades.filter(trade => trade.pnl <= 0);
        const grossProfit = wins.reduce((sum, trade) => sum + trade.pnl, 0);
        const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.pnl, 0));
        const recentReturns = trades.slice(-250).map(trade => Number(trade.return)).filter(Number.isFinite);
        const meanReturn = recentReturns.length ? recentReturns.reduce((sum, value) => sum + value, 0) / recentReturns.length : 0;
        const returnVolatility = recentReturns.length > 1
            ? Math.sqrt(recentReturns.reduce((sum, value) => sum + Math.pow(value - meanReturn, 2), 0) / (recentReturns.length - 1))
            : 0;
        return {
            id, strategyId: portfolio.strategyId, symbol: portfolio.symbol, paperOnly: true,
            closedTrades: trades.length, netPnl: trades.reduce((sum, trade) => sum + trade.pnl, 0),
            winRate: trades.length ? wins.length / trades.length : 0,
            profitFactor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0),
            returnInterval: conservativeReturnInterval(trades.map(trade => trade.return)),
            recentReturns,
            returnVolatility,
            prospectiveClosedTrades: trades.filter(trade => trade.source === 'prospective_shadow_replay' || trade.source === 'paper_shadow_fill').length,
            enrolledAtMs: portfolio.enrolledAtMs || null,
            prospectiveStartTimestamp: portfolio.prospectiveStartTimestamp || null,
            candidateFingerprint: portfolio.candidateFingerprint || null,
            lastEvaluatedBar: portfolio.lastEvaluatedBar || null,
            lastReplayAt: portfolio.lastReplayAt || null,
            replayVersion: portfolio.replayVersion || 1,
            replayBlockedReason: portfolio.replayBlockedReason || null,
            observations:portfolio.replayObservations ?? null,
            legacyExcludedTrades: Number(portfolio.legacyExcludedCount || portfolio.legacyClosedTrades?.length || (portfolio.replayVersion !== 3 ? portfolio.closedTrades?.length : 0) || 0)
        };
    }

    listStatuses() {
        return Object.keys(this.state.candidates || {}).map(id => this.status(id)).filter(Boolean);
    }

    frozenCandidates() {
        return Object.values(this.state.candidates || {}).map(row => structuredClone(row.candidate)).filter(Boolean);
    }

    _save() {
        this._compactInMemory();
        fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
        const temporary = `${this.statePath}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(this.state));
        fs.renameSync(temporary, this.statePath);
    }
}

const shadowPortfolioLab = new ShadowPortfolioLab();
export default shadowPortfolioLab;
