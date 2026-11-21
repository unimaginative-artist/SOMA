/**
 * TradingFeatureEnricher — Shared Research & Runtime Feature Context Bus
 *
 * Bridges the gap between offline batch research (TradingResearchDirector /
 * OfflineStrategyEvolutionLab) and live/paper execution (AutonomousTrader /
 * SignalLibrary) so both layers evaluate identical causal features:
 *   1. L2 Order-Book Imbalance & Spread (TradingMicrostructurePipeline)
 *   2. Perp Funding Carry & Crowding Z-Score (TradingCarryPipeline)
 *   3. Cross-Asset Relative Momentum & Market Breadth (TradingContextFeatures)
 */

import microstructurePipeline from './TradingMicrostructurePipeline.js';
import carryPipeline from './TradingCarryPipeline.js';
import { enrichBarsWithCrossAssetContext } from './TradingContextFeatures.js';
import { isCryptoSymbol } from './RegimeTaxonomy.js';

const CARRY_CACHE_TTL_MS = 10 * 60_000;

function timeframeToMs(timeframe = '5Min') {
    const tf = String(timeframe || '5Min').trim();
    if (/^1m(in)?$/i.test(tf)) return 60_000;
    if (/^5m(in)?$/i.test(tf)) return 5 * 60_000;
    if (/^15m(in)?$/i.test(tf)) return 15 * 60_000;
    if (/^1h(our)?$/i.test(tf)) return 3_600_000;
    if (/^4h(our)?$/i.test(tf)) return 4 * 3_600_000;
    if (/^1d(ay)?$/i.test(tf)) return 86_400_000;
    return 5 * 60_000;
}

export class TradingFeatureEnricher {
    constructor() {
        this._carryCache = new Map(); // symbol -> { rows, summary, loadedAt }
        this._contextBarsCache = new Map(); // `${symbol}:${timeframe}` -> { bars, at }
    }

    _canon(symbol = '') {
        return String(symbol || '').toUpperCase().replace(/\//g, '-');
    }

    recordRuntimeBars(symbol, timeframe, bars = []) {
        if (!symbol || !Array.isArray(bars) || bars.length === 0) return;
        const key = `${this._canon(symbol)}:${String(timeframe || '5Min')}`;
        this._contextBarsCache.set(key, { bars: bars.slice(-260), at: Date.now() });
    }

    _summarizeCarry(rows = []) {
        if (!Array.isArray(rows) || rows.length === 0) return null;
        const recent = rows.slice(-42); // ~14 days of 8h funding prints
        const latest = recent[recent.length - 1];
        const rates = recent.map(r => Number(r.fundingRate || 0)).filter(Number.isFinite);
        if (!rates.length) return null;
        const mean = rates.reduce((s, v) => s + v, 0) / rates.length;
        const variance = rates.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / Math.max(1, rates.length);
        const std = Math.sqrt(variance);
        const currentRate = Number(latest.fundingRate || 0);
        const zScore = std > 1e-8 ? (currentRate - mean) / std : 0;

        // Contrarian crowding score in [-1, +1]:
        // Extreme positive funding (crowded longs, z > +2) -> negative adjustment (-0.4 to -0.8)
        // Extreme negative funding (crowded shorts, z < -2) -> positive squeeze boost (+0.4 to +0.8)
        let crowdingScore = 0;
        if (zScore > 1.5) crowdingScore = -Math.min(0.85, (zScore - 1.5) * 0.35);
        else if (zScore < -1.5) crowdingScore = Math.min(0.85, (Math.abs(zScore) - 1.5) * 0.35);

        return {
            fundingRate: currentRate,
            meanFundingRate: mean,
            fundingZScore: Number(zScore.toFixed(4)),
            crowdingScore: Number(crowdingScore.toFixed(4)),
            source: latest.source || 'carry_cache',
            timestamp: latest.timestamp || null
        };
    }

    async loadCarryForSymbol(symbol) {
        const sym = this._canon(symbol);
        if (!isCryptoSymbol(sym)) return { rows: [], summary: null };
        const cached = this._carryCache.get(sym);
        if (cached && (Date.now() - cached.loadedAt) < CARRY_CACHE_TTL_MS) {
            return cached;
        }
        const rows = await carryPipeline.load(sym);
        const entry = {
            rows: Array.isArray(rows) ? rows : [],
            summary: this._summarizeCarry(rows),
            loadedAt: Date.now()
        };
        this._carryCache.set(sym, entry);
        return entry;
    }

    /**
     * Synchronous lookup of cached carry crowding summary (triggers non-blocking warm if cold).
     */
    getCachedCarrySignal(symbol) {
        const sym = this._canon(symbol);
        if (!isCryptoSymbol(sym)) return null;
        const cached = this._carryCache.get(sym);
        if (cached && (Date.now() - cached.loadedAt) < CARRY_CACHE_TTL_MS) {
            return cached.summary;
        }
        this.loadCarryForSymbol(sym).catch(() => {});
        return cached?.summary || null;
    }

    /**
     * Fast runtime bar enrichment using in-memory microstructure ring buffer,
     * cached carry series, and peer runtime bars (zero 21.9MB disk scans).
     */
    async enrichRuntimeBars({ symbol, bars = [], timeframe = '5Min', liveQuote = null } = {}) {
        if (!Array.isArray(bars) || bars.length === 0) return bars;
        const sym = this._canon(symbol);
        this.recordRuntimeBars(sym, timeframe, bars);

        const tfMs = timeframeToMs(timeframe);
        const snapshots = microstructurePipeline.getRecentSnapshots(sym, 250);
        const carryEntry = await this.loadCarryForSymbol(sym);

        // Build cross-asset context from any other active symbols on the same timeframe
        const contextSeries = {};
        const suffix = `:${String(timeframe || '5Min')}`;
        for (const [key, entry] of this._contextBarsCache.entries()) {
            if (!key.endsWith(suffix)) continue;
            if (Date.now() - entry.at > 30 * 60_000) continue;
            const peerSym = key.slice(0, key.length - suffix.length);
            contextSeries[peerSym] = entry.bars;
        }

        let cursor = 0;
        const withMicro = bars.map((bar, idx) => {
            const barTime = Number(bar.timestamp ?? bar.t ?? Date.parse(bar.timestamp || bar.time || '') ?? 0);
            while (cursor + 1 < snapshots.length && Number(snapshots[cursor + 1].sampledAt || 0) <= barTime) {
                cursor++;
            }
            const snap = snapshots[cursor];
            if (snap && Number(snap.sampledAt || 0) <= barTime && (barTime - Number(snap.sampledAt || 0)) <= tfMs * 3) {
                return {
                    ...bar,
                    bid: snap.bid,
                    ask: snap.ask,
                    spreadBps: snap.spreadBps,
                    orderBookImbalance: snap.orderBookImbalance,
                    microstructureSource: snap.source
                };
            }
            // Inject live BBO spread onto final bar if fresh quote provided
            if (idx === bars.length - 1 && liveQuote && Number(liveQuote.bid) > 0 && Number(liveQuote.ask) >= Number(liveQuote.bid)) {
                const mid = (Number(liveQuote.bid) + Number(liveQuote.ask)) / 2;
                const latestSnap = microstructurePipeline.getLatestSnapshot(sym);
                return {
                    ...bar,
                    bid: Number(liveQuote.bid),
                    ask: Number(liveQuote.ask),
                    spreadBps: mid > 0 ? ((Number(liveQuote.ask) - Number(liveQuote.bid)) / mid) * 10_000 : null,
                    orderBookImbalance: latestSnap?.orderBookImbalance ?? bar.orderBookImbalance ?? 0,
                    microstructureSource: latestSnap?.source || liveQuote.source || 'live_quote'
                };
            }
            return bar;
        });

        return enrichBarsWithCrossAssetContext({
            bars: withMicro,
            targetSymbol: sym,
            contextSeries,
            fundingSeries: carryEntry.rows || [],
            lookbackBars: Math.min(24, Math.max(6, Math.floor(bars.length / 4)))
        });
    }
}

const tradingFeatureEnricher = new TradingFeatureEnricher();
export default tradingFeatureEnricher;
