/**
 * Read-only Real-Bar Walk-Forward Edge Audit CLI.
 *
 * Evaluates clean baseline strategies across provenance-backed historical bars
 * using chronological 60% in-sample warmup / 40% out-of-sample simulation with
 * full taker fees/slippage and reports PromotionLadder gate status honestly.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { backtestBars } from '../server/finance/CompiledStrategyBacktester.js';
import { enrichBarsWithCrossAssetContext } from '../server/finance/TradingContextFeatures.js';
import { evaluatePromotionLadder, wilsonLowerBound } from '../server/finance/PromotionLadder.js';
import { barTimestampMs } from '../server/finance/TradingDataFreshness.js';
import {
    ALPACA_CRYPTO_FEES,
    ALPACA_EQUITY_FEES,
    isAlpacaEquity,
    isAlpacaSpotCrypto,
    TRADING_ECONOMICS_VERSION
} from '../server/finance/TradingResearchPolicy.js';

const ROOT = process.cwd();
const CACHE_DIR = path.join(ROOT, 'data', 'trading', 'historical-cache');
const FILE_PATTERN = /^([A-Z0-9-]+)_(1H|4H|1D)\.json$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const BASELINES = Object.freeze([
    {
        mode: 'slow_trend',
        strategyId: 'audit_slow_trend',
        timeframes: ['4H', '1D'],
        entry: {
            mode: 'slow_trend',
            direction: 'long_only',
            allowedRegimes: ['TRENDING', 'NON_RANGING'],
            fastWindow: 12,
            slowWindow: 36,
            minMomentum: 0.002,
            minVolatilityPct: 0.025
        },
        exit: {
            stopLossPct: 0.03,
            takeProfitPct: 0.08,
            trailingStopPct: 0.025,
            maxPositionAgeMs: 14 * DAY_MS
        },
        sizing: {
            maxPositionPct: 0.08,
            maxPaperTradeValue: 1000
        }
    },
    {
        mode: 'breakout',
        strategyId: 'audit_breakout',
        timeframes: ['4H', '1D'],
        entry: {
            mode: 'breakout',
            direction: 'long_only',
            allowedRegimes: ['TRENDING', 'VOLATILE'],
            breakoutWindow: 24,
            breakoutBufferPct: 0.0015,
            minVolumeRatio: 0.8
        },
        exit: {
            stopLossPct: 0.03,
            takeProfitPct: 0.08,
            trailingStopPct: 0.025,
            maxPositionAgeMs: 14 * DAY_MS
        },
        sizing: {
            maxPositionPct: 0.08,
            maxPaperTradeValue: 1000
        }
    },
    {
        mode: 'rsi_reversion',
        strategyId: 'audit_rsi_reversion',
        timeframes: ['1H', '4H'],
        entry: {
            mode: 'rsi_reversion',
            direction: 'long_only',
            allowedRegimes: ['RANGING', 'NON_RANGING'],
            rsiPeriod: 14,
            rsiOversold: 30,
            rsiOverbought: 70
        },
        exit: {
            stopLossPct: 0.02,
            takeProfitPct: 0.045,
            trailingStopPct: 0.015,
            maxPositionAgeMs: 5 * DAY_MS
        },
        sizing: {
            maxPositionPct: 0.08,
            maxPaperTradeValue: 1000
        }
    },
    {
        mode: 'btc_gated_trend',
        strategyId: 'audit_btc_gated_trend',
        cryptoOnly: true,
        timeframes: ['4H', '1D'],
        entry: {
            mode: 'trend',
            direction: 'long_only',
            allowedRegimes: ['TRENDING', 'NON_RANGING'],
            fastWindow: 12,
            slowWindow: 36,
            minMomentum: 0.002,
            btcRegimeGate: true,
            minBtcMomentum: 0
        },
        exit: {
            stopLossPct: 0.03,
            takeProfitPct: 0.08,
            trailingStopPct: 0.025,
            maxPositionAgeMs: 14 * DAY_MS
        },
        sizing: {
            maxPositionPct: 0.08,
            maxPaperTradeValue: 1000
        }
    },
    {
        mode: 'eq_swing_trend',
        strategyId: 'audit_eq_swing_trend',
        equityOnly: true,
        timeframes: ['1D', '1H'],
        entry: {
            mode: 'trend',
            direction: 'long_only',
            allowedRegimes: ['ALL'],
            fastWindow: 10,
            slowWindow: 30,
            minMomentum: 0.002
        },
        exit: {
            stopLossPct: 0.025,
            takeProfitPct: 0.075,
            trailingStopPct: 0.02,
            maxPositionAgeMs: 21 * DAY_MS
        },
        sizing: {
            maxPositionPct: 0.08,
            maxPaperTradeValue: 1000
        }
    },
    {
        mode: 'eq_rsi_dip',
        strategyId: 'audit_eq_rsi_dip',
        equityOnly: true,
        timeframes: ['1D'],
        entry: {
            mode: 'rsi_reversion',
            direction: 'long_only',
            allowedRegimes: ['ALL'],
            rsiPeriod: 14,
            rsiOversold: 32,
            rsiOverbought: 70
        },
        exit: {
            stopLossPct: 0.025,
            takeProfitPct: 0.06,
            trailingStopPct: 0.018,
            maxPositionAgeMs: 14 * DAY_MS
        },
        sizing: {
            maxPositionPct: 0.08,
            maxPaperTradeValue: 1000
        }
    }
]);

function buildCandidate({ symbol, timeframe, baseline }) {
    return {
        id: `${baseline.strategyId}-${symbol}-${timeframe}`,
        key: `${baseline.strategyId}:${symbol}:${timeframe}`,
        strategyId: baseline.strategyId,
        symbol,
        economicsVersion: TRADING_ECONOMICS_VERSION,
        compiledStrategy: {
            id: `compiled-${baseline.strategyId}-${symbol}-${timeframe}`,
            strategyId: baseline.strategyId,
            symbol,
            paperOnly: true,
            economicsVersion: TRADING_ECONOMICS_VERSION,
            dsl: {
                entry: { ...baseline.entry },
                exit: { ...baseline.exit },
                sizing: { ...baseline.sizing },
                execution: { timeframe, style: 'taker_market', makerOffsetBps: 3 }
            }
        }
    };
}

async function loadRealDatasets() {
    const entries = await fs.readdir(CACHE_DIR, { withFileTypes: true });
    const byTimeframe = { '1H': {}, '4H': {}, '1D': {} };
    const datasets = [];

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = entry.name.match(FILE_PATTERN);
        if (!match) continue;
        const [, symbol, timeframe] = match;
        const fullPath = path.join(CACHE_DIR, entry.name);
        const provPath = `${fullPath}.provenance.json`;
        let parsed;
        try {
            parsed = JSON.parse(await fs.readFile(fullPath, 'utf8'));
        } catch {
            continue;
        }
        const bars = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.bars) ? parsed.bars : null);
        if (!Array.isArray(bars) || bars.length < 120) continue;
        const hasRealSource = bars.some(b => b?.source && b.source !== 'synthetic');
        if (!hasRealSource) continue;

        let hasProvenance = false;
        try {
            await fs.access(provPath);
            hasProvenance = true;
        } catch {
            hasProvenance = false;
        }

        byTimeframe[timeframe][symbol] = bars;
        datasets.push({ file: entry.name, symbol, timeframe, bars, hasProvenance });
    }

    return { datasets, byTimeframe };
}

function pad(val, width, right = false) {
    const s = String(val);
    return right ? s.padStart(width) : s.padEnd(width);
}

async function main() {
    const { datasets, byTimeframe } = await loadRealDatasets();
    if (!datasets.length) {
        console.log('No provenance-backed real historical bar datasets (>=120 bars) found in data/trading/historical-cache.');
        return;
    }

    const results = [];
    for (const dataset of datasets) {
        const { symbol, timeframe, bars, hasProvenance } = dataset;
        const enriched = enrichBarsWithCrossAssetContext({
            bars,
            targetSymbol: symbol,
            contextSeries: byTimeframe[timeframe] || {},
            fundingSeries: []
        });
        const splitIndex = Math.floor(enriched.length * 0.6);
        const oosBars = enriched.length - splitIndex;
        const splitTs = barTimestampMs(enriched[splitIndex] || {});
        const lastTs = barTimestampMs(enriched[enriched.length - 1] || {});
        const oosDays = splitTs > 0 && lastTs > splitTs ? (lastTs - splitTs) / DAY_MS : 0;

        for (const baseline of BASELINES) {
            if (!baseline.timeframes.includes(timeframe)) continue;
            if (baseline.cryptoOnly && !isAlpacaSpotCrypto(symbol)) continue;
            if (baseline.equityOnly && !isAlpacaEquity(symbol)) continue;
            const candidate = buildCandidate({ symbol, timeframe, baseline });
            const res = backtestBars({
                bars: enriched,
                candidate,
                initialCapital: 10000,
                tradeStartIndex: splitIndex,
                includeTrades: false
            });
            const wilsonLB = wilsonLowerBound(res.wins, res.trades);
            const ladder = evaluatePromotionLadder({
                stats: {
                    totalTrades: res.trades,
                    wins: res.wins,
                    winRate: res.winRate,
                    profitFactor: res.profitFactor,
                    totalPnl: res.totalPnl,
                    profitFactorStatus: 'comparable'
                },
                activeStrategy: { score: 0 },
                testingDays: oosDays,
                worstTradePct: -res.maxDrawdownPct,
                integrity: {
                    drawdownStatus: 'continuous_equity',
                    lifetimeEligiblePnl: res.totalPnl,
                    attributionComplete: false,
                    incompleteCount: 0
                }
            });
            const pfDisplay = Number.isFinite(res.profitFactor) ? res.profitFactor.toFixed(2) : (res.profitFactor === Infinity ? 'Inf' : '0.00');
            const blockers = (ladder.nextBlockedBy || []).slice(0, 2).map(g => g.id).join(',') || 'none';
            results.push({
                symbol,
                timeframe,
                mode: baseline.mode,
                hasProvenance,
                oosBars,
                oosDays,
                trades: res.trades,
                totalPnl: res.totalPnl,
                winRate: res.winRate,
                wilsonLB,
                profitFactor: pfDisplay,
                maxDrawdownPct: res.maxDrawdownPct,
                frictionOk: Boolean(res.frictionCheck?.passed),
                tier: ladder.maxEligibleTier,
                paperProven: Boolean(ladder.paperProven),
                blockers
            });
        }
    }

    results.sort((a, b) => b.totalPnl - a.totalPnl);

    console.log('\n=== REAL-BAR WALK-FORWARD EDGE AUDIT (60% IS / 40% OOS, VENUE FEES INCLUDED) ===');
    console.log(`Economics v${TRADING_ECONOMICS_VERSION} | Crypto ${ALPACA_CRYPTO_FEES.makerBps}/${ALPACA_CRYPTO_FEES.takerBps} bps | Equities ${ALPACA_EQUITY_FEES.makerBps}/${ALPACA_EQUITY_FEES.takerBps} bps | Datasets: ${datasets.length} (${datasets.filter(d => d.hasProvenance).length} w/ provenance)`);
    console.log('');

    const header = [
        pad('Symbol', 10),
        pad('Venue', 7),
        pad('TF', 4),
        pad('Mode', 16),
        pad('OOSBars', 8, true),
        pad('Trades', 7, true),
        pad('PnL($)', 9, true),
        pad('Win%', 7, true),
        pad('WlsLB%', 7, true),
        pad('PF', 6, true),
        pad('MaxDD%', 7, true),
        pad('FricOK', 7),
        pad('Tier', 6),
        'Top Blockers'
    ].join(' | ');
    console.log(header);
    console.log('-'.repeat(header.length));

    for (const r of results) {
        const venueLabel = isAlpacaEquity(r.symbol) ? 'EQ 0bp' : 'CR 25bp';
        console.log([
            pad(r.symbol, 10),
            pad(venueLabel, 7),
            pad(r.timeframe, 4),
            pad(r.mode, 16),
            pad(r.oosBars, 8, true),
            pad(r.trades, 7, true),
            pad(r.totalPnl.toFixed(2), 9, true),
            pad(r.winRate.toFixed(1), 7, true),
            pad(r.wilsonLB.toFixed(1), 7, true),
            pad(r.profitFactor, 6, true),
            pad(r.maxDrawdownPct.toFixed(2), 7, true),
            pad(r.frictionOk ? 'yes' : 'no', 7),
            pad(r.tier, 6),
            r.blockers
        ].join(' | '));
    }

    const eqPos = results.filter(r => isAlpacaEquity(r.symbol) && r.totalPnl > 0 && r.trades >= 10);
    const crPos = results.filter(r => !isAlpacaEquity(r.symbol) && r.totalPnl > 0 && r.trades >= 10);
    const posPairs = results.filter(r => r.totalPnl > 0 && r.trades >= 10);
    const provenPairs = results.filter(r => r.paperProven);
    const liveEligiblePairs = results.filter(r => r.tier !== 'paper');
    console.log('');
    console.log(`Summary: ${datasets.length} datasets audited | ${results.length} strategy-pair runs | ${posPairs.length} with OOS post-fee PnL > $0 and >=10 trades (Equities: ${eqPos.length}, Crypto: ${crPos.length}) | ${provenPairs.length} paperProven | ${liveEligiblePairs.length} tiny_live+`);
}

main().catch(err => {
    console.error('[audit-trading-edge] Fatal:', err?.stack || err?.message || err);
    process.exitCode = 1;
});
