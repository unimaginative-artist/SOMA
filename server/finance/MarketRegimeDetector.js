/**
 * MarketRegimeDetector — Live Market Condition Classifier
 *
 * Classifies the current market into one of five regimes using pure
 * technical analysis on recent price bars. No external API calls.
 *
 * Regimes:
 *   TRENDING_UP    — strong upward momentum, ADX-proxy > 25, price above SMA50
 *   TRENDING_DOWN  — strong downward momentum, price below SMA50
 *   RANGING        — low directional bias, price oscillating around SMA
 *   VOLATILE       — high ATR relative to price, unclear direction
 *   CRASH          — rapid decline > 8% from recent peak
 *
 * Updates every 5 minutes via heartbeat. ScalpingEngine + UCB1 read from
 * global.SOMA_TRADING.regimeDetector (this singleton).
 *
 * Detection algorithm:
 *   1. SMA20 / SMA50 slope and crossover → trend direction
 *   2. ATR(14) / price ratio → volatility regime
 *   3. 10-bar drawdown from peak → crash detection
 *   4. ADX proxy (directional movement index simplified) → trend strength
 */

import marketDataService from './marketDataService.js';
import { CANONICAL_REGIMES, isCryptoSymbol, normalizeRegime } from './RegimeTaxonomy.js';

const HEARTBEAT_MS = 5 * 60 * 1000;
const DEFAULT_SYMBOLS = ['SPY', 'BTC-USD', 'ETH-USD', 'SOL-USD', 'AVAX-USD', 'LINK-USD', 'LTC-USD'];

class MarketRegimeDetector {
    constructor() {
        this._intervalId   = null;
        this.currentRegime = CANONICAL_REGIMES.RANGING;  // safe default
        this.confidence    = 0;
        this.adxProxy      = 0;          // Track trend strength globally
        this._regimeBySymbol = new Map(); // symbol → { regime, confidence, updatedAt }
        this._trackedSymbols = new Set(DEFAULT_SYMBOLS);
        this._inflight       = new Set();
        this._primarySymbol  = 'SPY';    // anchor for global regime
    }

    start(symbols = DEFAULT_SYMBOLS) {
        if (this._intervalId) return;
        for (const s of symbols) {
            if (s) this._trackedSymbols.add(this._key(s));
        }
        this._primarySymbol = symbols[0] || 'SPY';
        console.log('[RegimeDetector] Started — 5min regime classification');
        this._intervalId = setInterval(() => {
            this._updateAll([...this._trackedSymbols]).catch(err =>
                console.warn('[RegimeDetector] Update error:', err.message)
            );
        }, HEARTBEAT_MS);
        // Initial detection after 5s so boot cycles have real per-symbol regimes
        setTimeout(() => this._updateAll([...this._trackedSymbols]).catch(() => {}), 5_000);
    }

    stop() {
        if (this._intervalId) { clearInterval(this._intervalId); this._intervalId = null; }
    }

    /**
     * Canonical map key — traders pass 'BTC-USD' while watchlists have used
     * 'BTC/USD'; a mismatched key silently fell back to the SPY anchor regime.
     */
    _key(symbol) {
        return String(symbol || '').toUpperCase().replace(/\//g, '-');
    }

    /** Returns regime for a specific symbol (queuing on-demand classification if unseen) */
    getRegime(symbol = null) {
        if (symbol) {
            const key = this._key(symbol);
            const r = this._regimeBySymbol.get(key);
            if (r) return r;
            // Never silently return SPY's equity regime for an unseen crypto symbol.
            this._trackedSymbols.add(key);
            if (!this._inflight.has(key)) {
                this._inflight.add(key);
                this.detectRegime(key)
                    .catch(() => {})
                    .finally(() => this._inflight.delete(key));
            }
            return {
                regime: CANONICAL_REGIMES.RANGING,
                confidence: 0.35,
                symbol: key,
                adxProxy: 0.25,
                provisional: true,
                reason: 'warming per-symbol regime classification'
            };
        }
        return { regime: this.currentRegime, confidence: this.confidence, symbol: this._primarySymbol, adxProxy: this.adxProxy };
    }

    /** Synchronous cache-backed regime info accessor (compatible with AutonomousTrader runtime gates) */
    getCachedRegimeInfo(symbol = null) {
        return this.getRegime(symbol);
    }

    /** Synchronous cache-backed canonical regime string accessor */
    getCachedRegime(symbol = null) {
        const info = this.getRegime(symbol);
        return typeof info === 'string' ? info : (info?.regime || null);
    }

    /** Force an immediate classification (for API calls) */
    async detectRegime(symbol) {
        const key = this._key(symbol);
        this._trackedSymbols.add(key);
        const result = await this._classifySymbol(key);
        this._regimeBySymbol.set(key, result);
        return result;
    }

    /** Get strategy parameter adjustments based on current regime */
    getStrategyAdjustments(regime = null) {
        const r = normalizeRegime(regime || this.currentRegime);
        const adjustments = {
            TRENDING_UP:   { maxPositions: 1.3, cooldownMultiplier: 0.7, minConfidence: -0.05 },
            TRENDING_DOWN: { maxPositions: 0.5, cooldownMultiplier: 1.5, minConfidence: +0.05 },
            RANGING:       { maxPositions: 1.0, cooldownMultiplier: 1.0, minConfidence: 0 },
            VOLATILE:      { maxPositions: 0.6, cooldownMultiplier: 2.0, minConfidence: +0.08 },
            CRASH:         { maxPositions: 0.2, cooldownMultiplier: 3.0, minConfidence: +0.15 }
        };
        return adjustments[r] || adjustments.RANGING;
    }

    // ─── Internal ──────────────────────────────────────────────────────────────

    async _updateAll(symbols) {
        for (const sym of symbols) {
            try {
                const result = await this._classifySymbol(sym);
                this._regimeBySymbol.set(this._key(sym), result);
                if (this._key(sym) === this._key(this._primarySymbol)) {
                    this.currentRegime = result.regime;
                    this.confidence    = result.confidence;
                    this.adxProxy      = result.adxProxy || 0;
                }
            } catch { /* non-fatal */ }
        }
    }

    async _classifySymbol(symbol) {
        let bars = null;
        if (isCryptoSymbol(symbol) && typeof marketDataService.getAlpacaCryptoBars === 'function') {
            try {
                bars = await marketDataService.getAlpacaCryptoBars(symbol, '1D', 60);
            } catch {
                bars = null;
            }
        }
        if (!bars || bars.length < 30) {
            bars = await marketDataService.getBars(symbol, '1D', 60);
        }
        if (!bars || bars.length < 30) {
            return { regime: 'RANGING', confidence: 0, symbol, adxProxy: 0, adx: 0, reason: 'insufficient data', updatedAt: new Date().toISOString() };
        }
        return this._classify(bars, symbol);
    }

    _classify(bars, symbol = 'UNKNOWN') {
        const closes  = (bars || []).map(b => b.close || b.c || b.price).filter(Boolean);
        if (closes.length < 20) {
            return { regime: 'RANGING', confidence: 0, symbol, adxProxy: 0, adx: 0, reason: 'insufficient closes', updatedAt: new Date().toISOString() };
        }

        // Sanity: daily bars must actually span days. A mislabeled intraday feed
        // (the '1Day'→1m bug, Jun 2026) made every symbol read RANGING with high
        // confidence and froze all BTC_NATIVE engines. Refuse to classify garbage.
        const spanMs = (bars[bars.length - 1].timestamp || 0) - (bars[0].timestamp || 0);
        const minExpectedSpanMs = (bars.length - 1) * 6 * 3600 * 1000; // ≥6h per "daily" bar
        if (spanMs > 0 && spanMs < minExpectedSpanMs) {
            console.warn(`[RegimeDetector] ${symbol}: bars span ${(spanMs / 3600000).toFixed(1)}h for ${bars.length} "daily" bars — feed is not daily, skipping classification`);
            return { regime: 'UNKNOWN', confidence: 0, symbol, adxProxy: 0, adx: 0, reason: 'bar timeframe mismatch (feed not daily)', updatedAt: new Date().toISOString() };
        }

        const highs  = bars.map(b => b.high  || b.h || b.close || b.c).filter(Boolean);
        const lows   = bars.map(b => b.low   || b.l || b.close || b.c).filter(Boolean);
        const n      = closes.length;
        const latest = closes[n - 1];
        const isCrypto = isCryptoSymbol(symbol);

        // SMA20, SMA50
        const sma20 = this._sma(closes, 20);
        const sma50 = this._sma(closes, Math.min(50, n));
        const sma20Prev = this._sma(closes.slice(0, -3), 20);

        // SMA slope (% change over 3 bars)
        const smaSlope = sma20Prev > 0 ? (sma20 - sma20Prev) / sma20Prev : 0;

        // ATR(14) as volatility proxy
        const atr = this._atr(highs, lows, closes, 14);
        const atrRatio = latest > 0 ? atr / latest : 0;

        // 10-bar drawdown from peak (crash detection — asset-class calibrated)
        const recentCloses = closes.slice(-10);
        const peak         = Math.max(...recentCloses);
        const drawdownFrom = peak > 0 ? (peak - latest) / peak : 0;
        const crashThreshold = isCrypto ? 0.12 : 0.08;
        const volatileAtrThreshold = isCrypto ? 0.055 : 0.025;

        // Wilder-smoothed ADX(14) normalized to [0, 1]
        const adxProxy = this._wilderAdx(highs, lows, closes, 14);

        // ── Classification logic ──────────────────────────────────────────────
        // Check directional trends BEFORE VOLATILE so clean high-beta / crypto
        // bull & bear trends (3-5% daily ATR, ADX >= 0.25) are never misclassified
        // as directionless VOLATILE chop.
        let regime, confidence, reason;

        if (drawdownFrom > crashThreshold) {
            regime = 'CRASH';
            confidence = Math.min(0.95, drawdownFrom * (isCrypto ? 6 : 8));
            reason = `${(drawdownFrom * 100).toFixed(1)}% drawdown from 10-bar peak`;
        } else if (smaSlope > 0.003 && latest > sma20 && sma20 >= sma50 * 0.99 && adxProxy >= 0.25) {
            regime = 'TRENDING_UP';
            confidence = Math.min(0.92, adxProxy * 1.8 + smaSlope * 18);
            reason = `SMA slope +${(smaSlope * 100).toFixed(2)}%, price > SMA20/50, Wilder ADX ${(adxProxy * 100).toFixed(1)}`;
        } else if (smaSlope < -0.003 && latest < sma20 && sma20 <= sma50 * 1.01 && adxProxy >= 0.25) {
            regime = 'TRENDING_DOWN';
            confidence = Math.min(0.92, adxProxy * 1.8 + Math.abs(smaSlope) * 18);
            reason = `SMA slope ${(smaSlope * 100).toFixed(2)}%, price < SMA20/50, Wilder ADX ${(adxProxy * 100).toFixed(1)}`;
        } else if (atrRatio > volatileAtrThreshold) {
            regime = 'VOLATILE';
            confidence = Math.min(0.90, (atrRatio / volatileAtrThreshold) * 0.55);
            reason = `ATR/Price ${(atrRatio * 100).toFixed(2)}% (>${(volatileAtrThreshold * 100).toFixed(1)}% non-trending threshold, ADX ${(adxProxy * 100).toFixed(1)})`;
        } else {
            regime = 'RANGING';
            confidence = Math.max(0.35, Math.min(0.90, 1 - (atrRatio / volatileAtrThreshold) * 0.45 - adxProxy * 0.5));
            reason = `Low directional bias (Wilder ADX ${(adxProxy * 100).toFixed(1)})`;
        }

        console.log(`[RegimeDetector] ${symbol}: ${regime} (confidence=${confidence.toFixed(2)}, adxProxy=${adxProxy.toFixed(2)}, ${reason})`);
        return {
            regime,
            confidence: parseFloat(confidence.toFixed(4)),
            symbol,
            reason,
            sma20: parseFloat(sma20.toFixed(4)),
            sma50: parseFloat(sma50.toFixed(4)),
            smaSlope: parseFloat(smaSlope.toFixed(5)),
            atrRatio: parseFloat(atrRatio.toFixed(5)),
            drawdownFrom: parseFloat(drawdownFrom.toFixed(4)),
            adxProxy: parseFloat(adxProxy.toFixed(4)),
            adx: parseFloat((adxProxy * 100).toFixed(2)),
            updatedAt: new Date().toISOString()
        };
    }

    _sma(arr, n) {
        const sl = arr.slice(-n);
        return sl.reduce((s, v) => s + v, 0) / sl.length;
    }

    _atr(highs, lows, closes, n) {
        const len = Math.min(highs.length, lows.length, closes.length);
        if (len < 2) return 0;
        const trs = [];
        for (let i = 1; i < len; i++) {
            const hl  = highs[i]  - lows[i];
            const hcp = Math.abs(highs[i]  - closes[i - 1]);
            const lcp = Math.abs(lows[i]   - closes[i - 1]);
            trs.push(Math.max(hl, hcp, lcp));
        }
        const recent = trs.slice(-n);
        return recent.reduce((s, v) => s + v, 0) / recent.length;
    }

    /**
     * True Wilder-smoothed ADX(n) normalized to [0, 1].
     */
    _wilderAdx(highs, lows, closes, n = 14) {
        const len = Math.min(highs.length, lows.length, closes.length);
        if (len < n + 2) return 0;

        const tr = [];
        const plusDM = [];
        const minusDM = [];
        for (let i = 1; i < len; i++) {
            const upMove = highs[i] - highs[i - 1];
            const downMove = lows[i - 1] - lows[i];
            plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
            minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
            tr.push(Math.max(
                highs[i] - lows[i],
                Math.abs(highs[i] - closes[i - 1]),
                Math.abs(lows[i] - closes[i - 1])
            ));
        }

        let smoothTR = tr.slice(0, n).reduce((s, v) => s + v, 0);
        let smoothPlus = plusDM.slice(0, n).reduce((s, v) => s + v, 0);
        let smoothMinus = minusDM.slice(0, n).reduce((s, v) => s + v, 0);

        const dxSeries = [];
        const calcDX = (sTR, sP, sM) => {
            if (sTR <= 0) return 0;
            const pDI = sP / sTR;
            const mDI = sM / sTR;
            return (pDI + mDI) > 0 ? Math.abs(pDI - mDI) / (pDI + mDI) : 0;
        };
        dxSeries.push(calcDX(smoothTR, smoothPlus, smoothMinus));

        for (let i = n; i < tr.length; i++) {
            smoothTR = smoothTR - (smoothTR / n) + tr[i];
            smoothPlus = smoothPlus - (smoothPlus / n) + plusDM[i];
            smoothMinus = smoothMinus - (smoothMinus / n) + minusDM[i];
            dxSeries.push(calcDX(smoothTR, smoothPlus, smoothMinus));
        }

        if (dxSeries.length < n) {
            return dxSeries.reduce((s, v) => s + v, 0) / dxSeries.length;
        }
        let adx = dxSeries.slice(0, n).reduce((s, v) => s + v, 0) / n;
        for (let i = n; i < dxSeries.length; i++) {
            adx = ((adx * (n - 1)) + dxSeries[i]) / n;
        }
        return Math.max(0, Math.min(1, adx));
    }
}

export { MarketRegimeDetector };
const marketRegimeDetector = new MarketRegimeDetector();
export default marketRegimeDetector;
