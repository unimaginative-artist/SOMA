/**
 * PriceActionEngine — Geometric Price Action & Market Structure Analyzer
 * 
 * Reverse-engineered from institutional pattern engines (Tickeron, Smart Money Concepts).
 * Evaluates raw candle geometry without indicator lag:
 * 1. Fractal Swing Highs & Swing Lows
 * 2. Double Bottoms (W) & Double Tops (M)
 * 3. Market Structure Shifts (BOS — Break of Structure, CHoCH — Change of Character)
 * 4. Liquidity Pool Sweeps (wick stop-hunts / fakeouts)
 * 
 * Returns score in [-1.0, +1.0] matching SignalLibrary specification.
 */

function clamp(val, min = -1.0, max = 1.0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.min(max, Math.max(min, n));
}

export class PriceActionEngine {
    constructor(options = {}) {
        this.swingWindow = options.swingWindow || 2; // bars on each side for fractal pivot
        this.tolerancePct = options.tolerancePct || 0.008; // 0.8% price tolerance for double tops/bottoms
    }

    /**
     * Find fractal swing highs and swing lows across OHLCV bars
     * @param {Array} bars - Array of { open, high, low, close }
     * @returns {{ swingHighs: Array, swingLows: Array }}
     */
    findSwings(bars) {
        const swingHighs = [];
        const swingLows = [];
        const k = this.swingWindow;
        if (!Array.isArray(bars) || bars.length < (k * 2 + 1)) {
            return { swingHighs, swingLows };
        }

        for (let i = k; i < bars.length - k; i++) {
            const current = bars[i];
            let isHigh = true;
            let isLow = true;

            for (let j = 1; j <= k; j++) {
                if (bars[i - j].high >= current.high || bars[i + j].high > current.high) isHigh = false;
                if (bars[i - j].low <= current.low || bars[i + j].low < current.low) isLow = false;
            }

            if (isHigh) {
                swingHighs.push({ index: i, price: current.high, time: current.time || i, bar: current });
            }
            if (isLow) {
                swingLows.push({ index: i, price: current.low, time: current.time || i, bar: current });
            }
        }

        return { swingHighs, swingLows };
    }

    /**
     * Detect Double Bottoms (W) and Double Tops (M)
     */
    detectDoublePattern(swingHighs, swingLows, currentPrice) {
        let score = 0;
        let pattern = null;
        let reason = '';

        // Double Bottom (W): Check last 2 swing lows
        if (swingLows.length >= 2) {
            const low1 = swingLows[swingLows.length - 2];
            const low2 = swingLows[swingLows.length - 1];
            const diffPct = Math.abs(low1.price - low2.price) / low1.price;

            if (diffPct <= this.tolerancePct && low2.index > low1.index) {
                // Find neckline high between low1 and low2
                const intermediateHighs = swingHighs.filter(h => h.index > low1.index && h.index < low2.index);
                const neckline = intermediateHighs.length > 0
                    ? Math.max(...intermediateHighs.map(h => h.price))
                    : (low1.price + low2.price) / 2 * 1.015;

                if (currentPrice >= neckline) {
                    score = 0.85;
                    pattern = 'DOUBLE_BOTTOM_CONFIRMED';
                    reason = `Double Bottom (W) breakout above neckline $${neckline.toFixed(2)}`;
                } else if (currentPrice > low2.price) {
                    score = 0.50;
                    pattern = 'DOUBLE_BOTTOM_FORMING';
                    reason = `Double Bottom (W) bouncing off $${low2.price.toFixed(2)} (diff ${(diffPct * 100).toFixed(2)}%)`;
                }
            }
        }

        // Double Top (M): Check last 2 swing highs
        if (swingHighs.length >= 2) {
            const high1 = swingHighs[swingHighs.length - 2];
            const high2 = swingHighs[swingHighs.length - 1];
            const diffPct = Math.abs(high1.price - high2.price) / high1.price;

            if (diffPct <= this.tolerancePct && high2.index > high1.index) {
                const intermediateLows = swingLows.filter(l => l.index > high1.index && l.index < high2.index);
                const neckline = intermediateLows.length > 0
                    ? Math.min(...intermediateLows.map(l => l.price))
                    : (high1.price + high2.price) / 2 * 0.985;

                if (currentPrice <= neckline) {
                    score = -0.85;
                    pattern = 'DOUBLE_TOP_CONFIRMED';
                    reason = `Double Top (M) breakdown below neckline $${neckline.toFixed(2)}`;
                } else if (currentPrice < high2.price) {
                    score = -0.50;
                    pattern = 'DOUBLE_TOP_FORMING';
                    reason = `Double Top (M) rejecting at $${high2.price.toFixed(2)} (diff ${(diffPct * 100).toFixed(2)}%)`;
                }
            }
        }

        return { score, pattern, reason };
    }

    /**
     * Detect Market Structure: Break of Structure (BOS) & Change of Character (CHoCH)
     */
    detectMarketStructure(bars, swingHighs, swingLows, currentPrice) {
        if (!bars.length || (!swingHighs.length && !swingLows.length)) {
            return { score: 0, structure: 'NEUTRAL', reason: 'Insufficient structure pivots' };
        }

        const lastBar = bars[bars.length - 1];
        const prevBar = bars.length >= 2 ? bars[bars.length - 2] : lastBar;
        const lastSwingHigh = swingHighs[swingHighs.length - 1];
        const lastSwingLow = swingLows[swingLows.length - 1];

        let score = 0;
        let structure = 'NEUTRAL';
        let reason = '';

        // Bullish BOS: Candle close punches cleanly above the last swing high
        if (lastSwingHigh && lastBar.close > lastSwingHigh.price && prevBar.close <= lastSwingHigh.price) {
            score = 0.65;
            structure = 'BOS_BULLISH';
            reason = `Bullish Break of Structure above $${lastSwingHigh.price.toFixed(2)}`;
        }
        // Bearish BOS: Candle close punches cleanly below the last swing low
        else if (lastSwingLow && lastBar.close < lastSwingLow.price && prevBar.close >= lastSwingLow.price) {
            score = -0.65;
            structure = 'BOS_BEARISH';
            reason = `Bearish Break of Structure below $${lastSwingLow.price.toFixed(2)}`;
        }
        // Higher Highs & Higher Lows (Trend Structure)
        else if (swingHighs.length >= 2 && swingLows.length >= 2) {
            const h2 = swingHighs[swingHighs.length - 1];
            const h1 = swingHighs[swingHighs.length - 2];
            const l2 = swingLows[swingLows.length - 1];
            const l1 = swingLows[swingLows.length - 2];

            if (h2.price > h1.price && l2.price > l1.price) {
                // Uptrend: Check for Change of Character (CHoCH)
                if (currentPrice < l2.price) {
                    score = -0.70;
                    structure = 'CHOCH_BEARISH';
                    reason = `Bearish CHoCH: Uptrend invalidation below swing low $${l2.price.toFixed(2)}`;
                } else {
                    score = 0.35;
                    structure = 'UPTREND_STRUCTURE';
                    reason = `Structure: Higher Highs & Higher Lows`;
                }
            } else if (h2.price < h1.price && l2.price < l1.price) {
                // Downtrend: Check for Bullish CHoCH
                if (currentPrice > h2.price) {
                    score = 0.70;
                    structure = 'CHOCH_BULLISH';
                    reason = `Bullish CHoCH: Downtrend invalidation above swing high $${h2.price.toFixed(2)}`;
                } else {
                    score = -0.35;
                    structure = 'DOWNTREND_STRUCTURE';
                    reason = `Structure: Lower Highs & Lower Lows`;
                }
            }
        }

        return { score, structure, reason };
    }

    /**
     * Detect Liquidity Sweeps (stop runs with rapid wick rejection)
     */
    detectLiquiditySweep(bars, swingHighs, swingLows) {
        if (bars.length < 3) return { score: 0, sweep: null, reason: '' };

        const recent = bars.slice(-3); // Inspect last 3 bars for sweep wicks
        let score = 0;
        let sweep = null;
        let reason = '';

        for (const bar of recent) {
            const range = (bar.high - bar.low) || 1;
            const upperWick = bar.high - Math.max(bar.open, bar.close);
            const lowerWick = Math.min(bar.open, bar.close) - bar.low;

            // Bullish Sweep: Price pierced below a swing low, but closed above with long lower wick
            if (swingLows.length >= 1) {
                const candidateLows = swingLows.slice(-3);
                for (const lowPivot of candidateLows) {
                    if (bar.low < lowPivot.price && bar.close > lowPivot.price && (lowerWick / range) >= 0.35) {
                        score = 0.60;
                        sweep = 'BULLISH_LIQUIDITY_SWEEP';
                        reason = `Bullish liquidity sweep below $${lowPivot.price.toFixed(2)} with ${(lowerWick / range * 100).toFixed(0)}% wick rejection`;
                        break;
                    }
                }
                if (sweep) break;
            }

            // Bearish Sweep: Price pierced above a swing high, but closed below with long upper wick
            if (swingHighs.length >= 1) {
                const candidateHighs = swingHighs.slice(-3);
                for (const highPivot of candidateHighs) {
                    if (bar.high > highPivot.price && bar.close < highPivot.price && (upperWick / range) >= 0.35) {
                        score = -0.60;
                        sweep = 'BEARISH_LIQUIDITY_SWEEP';
                        reason = `Bearish liquidity sweep above $${highPivot.price.toFixed(2)} with ${(upperWick / range * 100).toFixed(0)}% wick rejection`;
                        break;
                    }
                }
                if (sweep) break;
            }
        }

        return { score, sweep, reason };
    }

    /**
     * Analyze price action and return unified alpha score [-1.0, +1.0]
     */
    analyze(bars, currentPrice) {
        if (!Array.isArray(bars) || bars.length < 15) {
            return {
                score: 0,
                reason: 'Insufficient bars for price action geometry',
                meta: { pattern: null, structure: 'INSUFFICIENT_DATA', sweeps: null }
            };
        }

        const effectivePrice = Number.isFinite(currentPrice) && currentPrice > 0
            ? currentPrice
            : bars[bars.length - 1].close;

        const { swingHighs, swingLows } = this.findSwings(bars);
        const doublePat = this.detectDoublePattern(swingHighs, swingLows, effectivePrice);
        const structure = this.detectMarketStructure(bars, swingHighs, swingLows, effectivePrice);
        const sweep = this.detectLiquiditySweep(bars, swingHighs, swingLows);

        // Blended geometric score: Patterns (40%) + Market Structure (40%) + Liquidity Sweeps (20%)
        let totalScore = 0;
        const reasons = [];

        if (doublePat.pattern) {
            totalScore += doublePat.score * 0.45;
            reasons.push(doublePat.reason);
        }
        if (structure.structure !== 'NEUTRAL') {
            totalScore += structure.score * 0.40;
            reasons.push(structure.reason);
        }
        if (sweep.sweep) {
            totalScore += sweep.score * 0.35;
            reasons.push(sweep.reason);
        }

        // If no discrete patterns fired, fallback to mild trend structure or neutral
        if (!reasons.length) {
            if (structure.score !== 0) {
                totalScore = structure.score * 0.5;
                reasons.push(structure.reason);
            } else {
                reasons.push('Price action consolidation / neutral geometry');
            }
        }

        const finalScore = clamp(totalScore, -1.0, 1.0);
        return {
            score: finalScore,
            reason: `PriceAction: ${reasons.slice(0, 2).join(' | ')}`,
            meta: {
                pattern: doublePat.pattern,
                structure: structure.structure,
                sweep: sweep.sweep,
                swingHighCount: swingHighs.length,
                swingLowCount: swingLows.length
            }
        };
    }
}

export const priceActionEngine = new PriceActionEngine();

export function detectPriceAction(bars, currentPrice) {
    return priceActionEngine.analyze(bars, currentPrice);
}
