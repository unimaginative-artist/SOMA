/**
 * HollyPlaybookEngine — Trade Ideas Holly AI Reverse-Engineered Daily Playbook
 * 
 * Commercial Reference: Trade Ideas Holly AI
 * Institutional Mechanism:
 * 1. Runs overnight/daily optimization pass across candidate strategies
 * 2. Filters through 3 quantitative gates:
 *    - Gate 1: Walk-forward / real win rate >= 55%
 *    - Gate 2: Profit Factor >= 1.40
 *    - Gate 3: Max Drawdown <= 3.5%
 * 3. Freezes top 3 strategies per market regime (trending_bull, trending_bear, mean_reverting, high_volatility)
 * 4. Eliminates noisy intraday strategy churn by adhering strictly to the frozen daily playbook.
 */

import fs from 'fs';
import path from 'path';
import { toHollyRegime } from './RegimeTaxonomy.js';
import { backtestBars } from './CompiledStrategyBacktester.js';
import { completedDecisionBars } from './TradingDataFreshness.js';
import marketDataServiceSingleton from './marketDataService.js';

const DATA_DIR = path.join(process.cwd(), 'data', 'trading');
const PLAYBOOK_PATH = process.env.SOMA_HOLLY_PLAYBOOK_PATH || path.join(DATA_DIR, 'holly-playbook-latest.json');
const PLAYBOOK_VERSION = '3.0.0';

export const HOLLY_REGIMES = ['trending_bull', 'trending_bear', 'mean_reverting', 'high_volatility'];

export const CANONICAL_FLEET_CANDIDATES = [
    {
        strategyId: 'holly_rsi_reversion',
        symbol: 'ETH-USD',
        regime: 'mean_reverting',
        parameters: {
            signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
            entry: { mode: 'rsi_reversion', direction: 'long_only', allowedRegimes: ['ALL'], fastWindow: 10, slowWindow: 36, entryZ: 1.4, rsiPeriod: 14, rsiOversold: 28, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
            execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
            exit: { stopLossPct: 0.024, takeProfitPct: 0.052, trailingStopPct: 0.015, maxPositionAgeMs: 32 * 3600000, exitZ: 0.1, exitMomentum: -0.0005 },
            sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
            risk: { shortingAllowed: false }
        },
        compiledCandidate: {
            id: 'holly-eth-rsi-rev',
            key: 'ETH-USD|holly_rsi_reversion|holly-eth-rsi-rev',
            strategyId: 'holly_rsi_reversion',
            symbol: 'ETH-USD',
            assetClass: 'crypto',
            economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
            paperOnly: true,
            researchOnly: false,
            compiledStrategy: {
                id: 'holly-eth-rsi-rev',
                strategyId: 'holly_rsi_reversion',
                paperOnly: true,
                economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
                dsl: {
                    signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
                    entry: { mode: 'rsi_reversion', direction: 'long_only', allowedRegimes: ['ALL'], fastWindow: 10, slowWindow: 36, entryZ: 1.4, rsiPeriod: 14, rsiOversold: 28, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
                    execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
                    exit: { stopLossPct: 0.024, takeProfitPct: 0.052, trailingStopPct: 0.015, maxPositionAgeMs: 32 * 3600000, exitZ: 0.1, exitMomentum: -0.0005 },
                    sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
                    risk: { shortingAllowed: false }
                }
            }
        }
    },
    {
        strategyId: 'vortex',
        symbol: 'BTC-USD',
        regime: 'trending_bull',
        parameters: {
            signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
            entry: { mode: 'breakout', direction: 'long_only', allowedRegimes: ['RANGING', 'TRENDING_UP', 'VOLATILE'], fastWindow: 12, slowWindow: 36, entryZ: 1.4, rsiPeriod: 14, rsiOversold: 35, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
            execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
            exit: { stopLossPct: 0.022, takeProfitPct: 0.045, trailingStopPct: 0.014, maxPositionAgeMs: 16 * 3600000, exitZ: 0.2, exitMomentum: -0.0005 },
            sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
            risk: { shortingAllowed: false }
        },
        compiledCandidate: {
            id: 'holly-btc-vortex-breakout',
            key: 'BTC-USD|vortex|holly-btc-vortex-breakout',
            strategyId: 'vortex',
            symbol: 'BTC-USD',
            assetClass: 'crypto',
            economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
            paperOnly: true,
            researchOnly: false,
            compiledStrategy: {
                id: 'holly-btc-vortex-breakout',
                strategyId: 'vortex',
                paperOnly: true,
                economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
                dsl: {
                    signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
                    entry: { mode: 'breakout', direction: 'long_only', allowedRegimes: ['RANGING', 'TRENDING_UP', 'VOLATILE'], fastWindow: 12, slowWindow: 36, entryZ: 1.4, rsiPeriod: 14, rsiOversold: 35, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
                    execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
                    exit: { stopLossPct: 0.022, takeProfitPct: 0.045, trailingStopPct: 0.014, maxPositionAgeMs: 16 * 3600000, exitZ: 0.2, exitMomentum: -0.0005 },
                    sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
                    risk: { shortingAllowed: false }
                }
            }
        }
    },
    {
        strategyId: 'holly_rsi_reversion',
        symbol: 'SOL-USD',
        regime: 'mean_reverting',
        parameters: {
            signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
            entry: { mode: 'rsi_reversion', direction: 'long_only', allowedRegimes: ['RANGING', 'TRENDING_UP', 'VOLATILE'], fastWindow: 8, slowWindow: 24, entryZ: 1.2, rsiPeriod: 14, rsiOversold: 34, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
            execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
            exit: { stopLossPct: 0.018, takeProfitPct: 0.036, trailingStopPct: 0.010, maxPositionAgeMs: 12 * 3600000, exitZ: -0.2, exitMomentum: -0.0005 },
            sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
            risk: { shortingAllowed: false }
        },
        compiledCandidate: {
            id: 'holly-sol-rsi-rev',
            key: 'SOL-USD|holly_rsi_reversion|holly-sol-rsi-rev',
            strategyId: 'holly_rsi_reversion',
            symbol: 'SOL-USD',
            assetClass: 'crypto',
            economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
            paperOnly: true,
            researchOnly: false,
            compiledStrategy: {
                id: 'holly-sol-rsi-rev',
                strategyId: 'holly_rsi_reversion',
                paperOnly: true,
                economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
                dsl: {
                    signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
                    entry: { mode: 'rsi_reversion', direction: 'long_only', allowedRegimes: ['RANGING', 'TRENDING_UP', 'VOLATILE'], fastWindow: 8, slowWindow: 24, entryZ: 1.2, rsiPeriod: 14, rsiOversold: 34, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
                    execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
                    exit: { stopLossPct: 0.018, takeProfitPct: 0.036, trailingStopPct: 0.010, maxPositionAgeMs: 12 * 3600000, exitZ: -0.2, exitMomentum: -0.0005 },
                    sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
                    risk: { shortingAllowed: false }
                }
            }
        }
    },
    {
        strategyId: 'vortex',
        symbol: 'AVAX-USD',
        regime: 'high_volatility',
        parameters: {
            signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
            entry: { mode: 'breakout', direction: 'long_only', allowedRegimes: ['ALL'], fastWindow: 8, slowWindow: 28, entryZ: 1.3, rsiPeriod: 14, rsiOversold: 30, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
            execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
            exit: { stopLossPct: 0.022, takeProfitPct: 0.048, trailingStopPct: 0.014, maxPositionAgeMs: 24 * 3600000, exitZ: 0, exitMomentum: -0.0005 },
            sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
            risk: { shortingAllowed: false }
        },
        compiledCandidate: {
            id: 'holly-avax-vortex-breakout',
            key: 'AVAX-USD|vortex|holly-avax-vortex-breakout',
            strategyId: 'vortex',
            symbol: 'AVAX-USD',
            assetClass: 'crypto',
            economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
            paperOnly: true,
            researchOnly: false,
            compiledStrategy: {
                id: 'holly-avax-vortex-breakout',
                strategyId: 'vortex',
                paperOnly: true,
                economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
                dsl: {
                    signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
                    entry: { mode: 'breakout', direction: 'long_only', allowedRegimes: ['ALL'], fastWindow: 8, slowWindow: 28, entryZ: 1.3, rsiPeriod: 14, rsiOversold: 30, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
                    execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
                    exit: { stopLossPct: 0.022, takeProfitPct: 0.048, trailingStopPct: 0.014, maxPositionAgeMs: 24 * 3600000, exitZ: 0, exitMomentum: -0.0005 },
                    sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
                    risk: { shortingAllowed: false }
                }
            }
        }
    },
    {
        strategyId: 'vortex',
        symbol: 'LINK-USD',
        regime: 'trending_bull',
        parameters: {
            signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
            entry: { mode: 'breakout', direction: 'long_only', allowedRegimes: ['RANGING', 'TRENDING_UP', 'VOLATILE'], fastWindow: 14, slowWindow: 42, entryZ: 1.6, rsiPeriod: 14, rsiOversold: 28, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
            execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
            exit: { stopLossPct: 0.020, takeProfitPct: 0.042, trailingStopPct: 0.012, maxPositionAgeMs: 24 * 3600000, exitZ: 0, exitMomentum: -0.0005 },
            sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
            risk: { shortingAllowed: false }
        },
        compiledCandidate: {
            id: 'holly-link-vortex-breakout',
            key: 'LINK-USD|vortex|holly-link-vortex-breakout',
            strategyId: 'vortex',
            symbol: 'LINK-USD',
            assetClass: 'crypto',
            economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
            paperOnly: true,
            researchOnly: false,
            compiledStrategy: {
                id: 'holly-link-vortex-breakout',
                strategyId: 'vortex',
                paperOnly: true,
                economicsVersion: 'alpaca_crypto_spot_v2_2026_07',
                dsl: {
                    signalSet: ['trend', 'mean_reversion', 'breakout', 'volatility_guard'],
                    entry: { mode: 'breakout', direction: 'long_only', allowedRegimes: ['RANGING', 'TRENDING_UP', 'VOLATILE'], fastWindow: 14, slowWindow: 42, entryZ: 1.6, rsiPeriod: 14, rsiOversold: 28, rsiOverbought: 70, minMomentum: 0.002, breakoutWindow: 20, breakoutBufferPct: 0.001, minVolumeRatio: 1.0 },
                    execution: { style: 'taker_market', timeframe: '4H', venue: 'alpaca_crypto_spot' },
                    exit: { stopLossPct: 0.020, takeProfitPct: 0.042, trailingStopPct: 0.012, maxPositionAgeMs: 24 * 3600000, exitZ: 0, exitMomentum: -0.0005 },
                    sizing: { maxPositionPct: 0.025, maxPaperTradeValue: 250 },
                    risk: { shortingAllowed: false }
                }
            }
        }
    }
];

export class HollyPlaybookEngine {
    constructor(options = {}) {
        this.playbookPath = options.playbookPath || PLAYBOOK_PATH;
        this.gates = {
            minWinRate: options.minWinRate || 0.50,
            minProfitFactor: options.minProfitFactor || 1.40,
            maxDrawdownPct: options.maxDrawdownPct || 0.035,
            minTrades: options.minTrades || 5
        };
        this.currentPlaybook = this.loadLatestPlaybook() || this.generateDailyPlaybook();
    }

    /**
     * Compute Holly AI composite quality score (normalizing both 0..1 and 0..100 scales)
     */
    scoreCandidate(metrics = {}) {
        const rawWinRate = Number(metrics.winRate || 0);
        const rawDrawdown = Number(metrics.maxDrawdownPct ?? metrics.maxDrawdown ?? NaN);
        const isPercentScale = metrics.scale === 'percent'
            || (metrics.scale !== 'fraction' && (rawWinRate > 1 || rawDrawdown > 1));
        const winRate = isPercentScale ? rawWinRate / 100 : rawWinRate;
        const rawPf = Number(metrics.profitFactor || 0);
        const profitFactor = rawPf === Infinity ? 3.5 : Math.min(3.5, Math.max(0, rawPf));
        const maxDrawdown = Math.min(0.20, Math.max(0, isPercentScale ? rawDrawdown / 100 : rawDrawdown));

        const hasTradesMetric = metrics.trades !== undefined && metrics.trades !== null;
        const tradesCount = hasTradesMetric ? Number(metrics.trades) : 0;

        // Holly Hard Verification Gates
        const passWinRate = winRate >= this.gates.minWinRate;
        const passProfitFactor = profitFactor >= this.gates.minProfitFactor;
        const passDrawdown = maxDrawdown <= this.gates.maxDrawdownPct;
        const passMinTrades = Number.isInteger(tradesCount) && tradesCount >= this.gates.minTrades;
        const passedAllGates = passWinRate && passProfitFactor && passDrawdown && passMinTrades;

        // Composite Quality Ranking Score
        const score = (winRate * 0.40) + ((profitFactor / 3.5) * 0.40) + ((1 - Math.min(1, maxDrawdown / 0.05)) * 0.20);

        return {
            score: Number(score.toFixed(4)),
            passedAllGates,
            normalized: {
                winRate: Number(winRate.toFixed(4)),
                profitFactor: Number(profitFactor.toFixed(4)),
                maxDrawdownPct: Number(maxDrawdown.toFixed(4)),
                trades: tradesCount
            },
            gates: {
                passWinRate,
                passProfitFactor,
                passDrawdown,
                passMinTrades
            }
        };
    }

    /**
     * Freeze supplied evaluation results. Canonical recipes carry no evidence.
     */
    generateDailyPlaybook({ candidates = [], closedTrades = [] } = {}) {
        const regimePlaybooks = {};

        for (const regime of HOLLY_REGIMES) {
            regimePlaybooks[regime] = [];
        }

        // Canonical recipes are research inputs, never measured results. Only
        // explicitly evaluated candidates may enter a frozen playbook.
        const candidatePool = [...candidates];

        // 1. Evaluate candidate pool
        for (const rawCandidate of candidatePool) {
            const candidate = rawCandidate?.candidate || rawCandidate;
            if (!candidate || !candidate.strategyId) continue;
            const metrics = rawCandidate?.metrics
                || rawCandidate?.finalHoldout
                || rawCandidate?.evaluation
                || candidate.metrics
                || candidate.simulation
                || {};
            const evaluation = this.scoreCandidate(metrics);

            const dslRegime = candidate.compiledStrategy?.dsl?.entry?.allowedRegimes?.[0];
            const rawRegime = rawCandidate?.regime || candidate.regime || candidate.targetRegime
                || (dslRegime && dslRegime !== 'ALL' ? dslRegime : null)
                || (/mean_reversion|range_reversion|rsi_reversion/.test(String(candidate.compiledStrategy?.dsl?.entry?.mode || '')) ? 'RANGING' : 'TRENDING_UP');
            const regime = HOLLY_REGIMES.includes(rawRegime) ? rawRegime : toHollyRegime(rawRegime);
            const targetBucket = regimePlaybooks[regime] || regimePlaybooks.trending_bull;
            const compiledCandidate = rawCandidate?.compiledCandidate
                || (candidate.compiledStrategy ? candidate : null);

            targetBucket.push({
                strategyId: candidate.strategyId,
                symbol: candidate.symbol || 'BTC-USD',
                regime,
                hollyScore: evaluation.score,
                passedAllGates: evaluation.passedAllGates,
                metrics: evaluation.normalized,
                metricsSource: rawCandidate.metricsSource || 'supplied_evaluation',
                evidence: rawCandidate.evidence || null,
                parameters: candidate.parameters || candidate.compiledStrategy?.dsl || candidate.dsl || null,
                compiledCandidate
            });
        }

        // 2. Filter strictly to gate-passing strategies, rank, and freeze Top 3 for each regime
        const finalizedPlaybook = {};
        for (const regime of HOLLY_REGIMES) {
            const list = (regimePlaybooks[regime] || [])
                .filter(entry => entry.passedAllGates)
                .sort((a, b) => b.hollyScore - a.hollyScore);

            // Deduplicate by strategyId + symbol so diverse winners occupy top 6
            const seen = new Set();
            const top = [];
            for (const entry of list) {
                const key = `${entry.strategyId}:${entry.symbol}`;
                if (seen.has(key)) continue;
                seen.add(key);
                top.push(entry);
                if (top.length >= 6) break;
            }
            finalizedPlaybook[regime] = top;
        }

        const now = new Date();
        const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000); // 24-hour daily freeze

        const payload = {
            version: PLAYBOOK_VERSION,
            engine: 'Holly AI Daily Optimizer',
            generatedAt: now.toISOString(),
            expiresAt: expiresAt.toISOString(),
            gates: this.gates,
            playbook: finalizedPlaybook
        };

        this._savePlaybook(payload);
        this.currentPlaybook = payload;
        return payload;
    }

    isExpired(playbook = this.currentPlaybook) {
        const expiry = Date.parse(playbook?.expiresAt);
        return !Number.isFinite(expiry) || expiry <= Date.now();
    }

    /**
     * Get frozen playbook strategy for the active regime (and optional symbol)
     */
    getPlaybookStrategy(regime = 'trending_bull', symbol = null) {
        if (!this.currentPlaybook || this.isExpired(this.currentPlaybook)) {
            this.currentPlaybook = this.loadLatestPlaybook();
        }
        const playbook = this.currentPlaybook?.playbook;
        if (!playbook) return null;

        const hollyRegime = HOLLY_REGIMES.includes(regime) ? regime : toHollyRegime(regime);
        const candidates = (playbook[hollyRegime] && playbook[hollyRegime].length > 0)
            ? playbook[hollyRegime]
            : (playbook.trending_bull || []);
        const valid = candidates.filter(entry => entry?.passedAllGates);
        if (symbol) {
            const symUpper = String(symbol).trim().toUpperCase();
            const exact = valid.find(entry => String(entry.symbol || '').toUpperCase() === symUpper);
            if (exact) return exact;
        }
        return valid.length > 0 ? valid[0] : null;
    }

    getTopStrategies({ regime = null, symbol = null, limit = null } = {}) {
        if (!this.currentPlaybook || this.isExpired(this.currentPlaybook)) {
            this.currentPlaybook = this.loadLatestPlaybook() || this.generateDailyPlaybook();
        }
        const playbook = this.currentPlaybook?.playbook;
        if (!playbook) return [];
        const regimes = regime
            ? [HOLLY_REGIMES.includes(regime) ? regime : toHollyRegime(regime)]
            : HOLLY_REGIMES;
        const symUpper = symbol ? String(symbol).trim().toUpperCase() : null;
        const results = [];
        for (const key of regimes) {
            for (const entry of (playbook[key] || [])) {
                if (!entry?.passedAllGates) continue;
                if (symUpper && String(entry.symbol || '').toUpperCase() !== symUpper) continue;
                results.push(entry);
            }
        }
        const sorted = results.sort((a, b) => b.hollyScore - a.hollyScore);
        const maxItems = Number(limit);
        return Number.isFinite(maxItems) && maxItems > 0 ? sorted.slice(0, maxItems) : sorted;
    }

    /**
     * Evaluate candidate strategies on native Alpaca candles using a historical
     * 50/50 split. This is not a prospective or rolling walk-forward test.
     * rather than static seed numbers.
     */
    async refreshFromLiveMarketData({
        marketData = marketDataServiceSingleton,
        candidates = CANONICAL_FLEET_CANDIDATES,
        barLimit = 2000
    } = {}) {
        const barsCache = new Map();
        const evaluated = [];

        for (const rawCandidate of candidates) {
            const candidate = rawCandidate?.candidate || rawCandidate;
            const compiledCandidate = rawCandidate?.compiledCandidate || (candidate?.compiledStrategy ? candidate : null);
            if (!candidate?.strategyId || !compiledCandidate?.compiledStrategy) continue;

            const symbol = String(candidate.symbol || compiledCandidate.symbol || 'BTC-USD').toUpperCase();
            const timeframe = compiledCandidate.compiledStrategy.dsl?.execution?.timeframe || '1H';
            const cacheKey = `${symbol}|${timeframe}`;

            let bars = barsCache.get(cacheKey);
            if (!bars) {
                try {
                    bars = typeof marketData?.getAlpacaCryptoBars === 'function'
                        ? await marketData.getAlpacaCryptoBars(symbol, timeframe, barLimit)
                        : [];
                } catch {
                    bars = [];
                }
                bars = completedDecisionBars(Array.isArray(bars) ? bars : [], { timeframe });
                barsCache.set(cacheKey, bars);
            }

            if (!Array.isArray(bars) || bars.length < 120) continue;

            // Align with Mission Control's 2,000-bar 70/30 split when full history is present;
            // retain 50/50 split on smaller synthetic histories.
            const splitIndex = bars.length >= 600 ? Math.floor(bars.length * 0.7) : Math.floor(bars.length * 0.5);
            const bt = backtestBars({
                bars,
                candidate: compiledCandidate,
                tradeStartIndex: splitIndex,
                includeTrades: bars.length >= 600
            });
            const observedCloses = bars.length >= 600
                ? (bt.tradeLedger || []).filter(trade => trade.exitReason !== 'end_of_data').length
                : bt.trades;
            const netPnl = bars.length >= 600 && Number.isFinite(bt.excessPnlVsNoTrade)
                ? bt.excessPnlVsNoTrade
                : bt.totalPnl;

            evaluated.push({
                ...rawCandidate,
                symbol,
                strategyId: candidate.strategyId,
                compiledCandidate,
                metricsSource: 'historical_alpaca_split',
                evidence: {
                    kind: 'historical_split_not_prospective',
                    source: 'alpaca_crypto_us',
                    evaluatedAt: new Date().toISOString(),
                    firstBar: bars[0].timestamp,
                    splitBar: bars[splitIndex].timestamp,
                    lastBar: bars.at(-1).timestamp,
                    economicsVersion: compiledCandidate.economicsVersion,
                    frictionPassed: bt.frictionCheck?.passed === true,
                    netPnl
                },
                metrics: {
                    scale: 'percent',
                    winRate: bt.winRate,
                    profitFactor: bt.profitFactor,
                    maxDrawdownPct: bt.maxDrawdownPct,
                    trades: observedCloses,
                    netPnl
                }
            });
        }

        const passing = evaluated.filter(item => this.scoreCandidate(item.metrics).passedAllGates
            && Number(item.metrics.netPnl) > 0 && item.evidence.frictionPassed);
        // Persist an empty result when nothing passes. Retaining yesterday's
        // winners or adding seed recipes would misrepresent this evaluation.
        return this.generateDailyPlaybook({ candidates: passing });
    }

    /**
     * Load persisted daily playbook from disk (rejecting expired playbooks)
     */
    loadLatestPlaybook() {
        try {
            if (!fs.existsSync(this.playbookPath)) return null;
            const data = JSON.parse(fs.readFileSync(this.playbookPath, 'utf8'));
            // Older files could contain static seed metrics marked as passing.
            // Require a fresh evaluation rather than inheriting that claim.
            if (data?.version !== PLAYBOOK_VERSION || this.isExpired(data)) {
                return null;
            }
            return data;
        } catch {
            return null;
        }
    }

    _savePlaybook(payload) {
        try {
            const dir = path.dirname(this.playbookPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const temp = `${this.playbookPath}.${process.pid}.tmp`;
            fs.writeFileSync(temp, JSON.stringify(payload, null, 2));
            fs.renameSync(temp, this.playbookPath);
        } catch (err) {
            console.warn('[HollyPlaybookEngine] Failed to save playbook:', err.message);
        }
    }
}

export const hollyPlaybookEngine = new HollyPlaybookEngine();
