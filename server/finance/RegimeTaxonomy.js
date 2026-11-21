/**
 * RegimeTaxonomy — Canonical Market Regime & Strategy Archetype Vocabulary
 *
 * Unifies the previously fragmented regime strings across:
 *   - MarketRegimeDetector ('TRENDING_UP', 'TRENDING_DOWN', 'RANGING', 'VOLATILE', 'CRASH')
 *   - CompiledStrategyBacktester / EvolutionLab ('TRENDING_BULL', 'TRENDING_BEAR', 'RANGING', 'VOLATILE')
 *   - HollyPlaybookEngine ('trending_bull', 'trending_bear', 'mean_reverting', 'high_volatility')
 *   - Arbiters ('BULL', 'BEAR', 'CALM')
 */

export const CANONICAL_REGIMES = Object.freeze({
    TRENDING_UP: 'TRENDING_UP',
    TRENDING_DOWN: 'TRENDING_DOWN',
    RANGING: 'RANGING',
    VOLATILE: 'VOLATILE',
    CRASH: 'CRASH',
    UNKNOWN: 'UNKNOWN'
});

const KNOWN_CRYPTO_BASES = new Set([
    'BTC', 'ETH', 'SOL', 'AVAX', 'LINK', 'LTC', 'DOGE', 'ADA', 'XRP',
    'DOT', 'MATIC', 'POL', 'UNI', 'ATOM', 'NEAR', 'APT', 'ARB', 'OP',
    'SUI', 'INJ', 'PEPE', 'SHIB', 'BCH', 'AAVE', 'MKR', 'RNDR', 'FET'
]);

/**
 * Normalize any regime string or detector object to a single canonical constant.
 */
export function normalizeRegime(input) {
    if (!input) return CANONICAL_REGIMES.UNKNOWN;
    const raw = typeof input === 'string'
        ? input
        : (input.regime || input.type || input.marketRegime || '');
    const clean = String(raw).trim().toUpperCase().replace(/[\s-]+/g, '_');

    if (!clean || clean === 'UNKNOWN') return CANONICAL_REGIMES.UNKNOWN;
    if (clean === 'ALL' || clean === 'ANY') return 'ALL';

    if (['TRENDING_UP', 'TRENDING_BULL', 'BULL', 'BULLISH', 'UPTREND', 'STRONG_BULL'].includes(clean)) {
        return CANONICAL_REGIMES.TRENDING_UP;
    }
    if (['TRENDING_DOWN', 'TRENDING_BEAR', 'BEAR', 'BEARISH', 'DOWNTREND', 'STRONG_BEAR'].includes(clean)) {
        return CANONICAL_REGIMES.TRENDING_DOWN;
    }
    if (['RANGING', 'MEAN_REVERTING', 'MEAN_REVERSION', 'SIDEWAYS', 'CHOP', 'CALM', 'CONSOLIDATION'].includes(clean)) {
        return CANONICAL_REGIMES.RANGING;
    }
    if (['VOLATILE', 'HIGH_VOLATILITY', 'HIGH_VOL', 'BREAKOUT_VOL'].includes(clean)) {
        return CANONICAL_REGIMES.VOLATILE;
    }
    if (['CRASH', 'PANIC', 'CAPITULATION', 'BLACK_SWAN'].includes(clean)) {
        return CANONICAL_REGIMES.CRASH;
    }
    if (clean.includes('BULL') || clean.includes('UP')) return CANONICAL_REGIMES.TRENDING_UP;
    if (clean.includes('BEAR') || clean.includes('DOWN')) return CANONICAL_REGIMES.TRENDING_DOWN;
    if (clean.includes('RANG') || clean.includes('REVERT')) return CANONICAL_REGIMES.RANGING;
    if (clean.includes('VOLATIL')) return CANONICAL_REGIMES.VOLATILE;
    if (clean.includes('CRASH')) return CANONICAL_REGIMES.CRASH;

    return CANONICAL_REGIMES.UNKNOWN;
}

/**
 * Convert any regime into HollyPlaybookEngine's 4-bucket key.
 */
export function toHollyRegime(input) {
    const norm = normalizeRegime(input);
    switch (norm) {
        case CANONICAL_REGIMES.TRENDING_UP: return 'trending_bull';
        case CANONICAL_REGIMES.TRENDING_DOWN: return 'trending_bear';
        case CANONICAL_REGIMES.RANGING: return 'mean_reverting';
        case CANONICAL_REGIMES.VOLATILE:
        case CANONICAL_REGIMES.CRASH:
            return 'high_volatility';
        default:
            return 'trending_bull';
    }
}

/**
 * Check whether currentRegime is permitted by an allowedRegimes list (handling all aliases).
 */
export function regimeMatchesAllowed(currentRegime, allowedRegimes = ['ALL']) {
    if (!Array.isArray(allowedRegimes) || allowedRegimes.length === 0) return true;
    const normalizedAllowed = allowedRegimes.map(r => normalizeRegime(r));
    if (normalizedAllowed.includes('ALL')) return true;
    const current = normalizeRegime(currentRegime);
    if (current === CANONICAL_REGIMES.UNKNOWN) return false;
    return normalizedAllowed.includes(current);
}

/**
 * Accurate spot/perp crypto symbol detector (avoids false positives on equities like BRK-B).
 */
export function isCryptoSymbol(symbol) {
    const raw = String(symbol || '').trim().toUpperCase();
    if (!raw) return false;
    if (raw.endsWith('-USD') || raw.endsWith('/USD') || raw.endsWith('USDT') || raw.endsWith('USDC') || raw.endsWith('-SWAP')) {
        return true;
    }
    const base = raw.split(/[-/]/)[0];
    if (KNOWN_CRYPTO_BASES.has(base) && (raw.includes('-') || raw.includes('/') || raw.endsWith('USD') || KNOWN_CRYPTO_BASES.has(raw))) {
        return true;
    }
    return false;
}

/**
 * Classify a strategy preset or compiled DSL into an institutional execution archetype:
 *   'mean_reversion' | 'scalping' | 'breakout' | 'trend' | 'hybrid'
 */
export function classifyStrategyArchetype(strategyId = '', dsl = null) {
    const mode = String(dsl?.entry?.mode || '').trim().toLowerCase();
    const id = String(strategyId || '').trim().toLowerCase();

    if (mode === 'scalping_confluence' || id.includes('scalp') || id.includes('fast')) {
        return 'scalping';
    }
    if (['mean_reversion', 'range_reversion', 'rsi_reversion'].includes(mode)
        || id.includes('mean_reversion') || id.includes('reversion') || id.includes('grid') || id.includes('pullback')) {
        return 'mean_reversion';
    }
    if (['breakout', 'volatility_breakout'].includes(mode) || id.includes('breakout')) {
        return 'breakout';
    }
    if (['trend', 'slow_trend', 'volume_momentum', 'cross_asset_momentum', 'carry_trend', 'microstructure_momentum'].includes(mode)
        || ['full_aggression', 'trend_following', 'trend', 'momentum'].some(k => id.includes(k))) {
        return 'trend';
    }
    return 'hybrid';
}

export default {
    CANONICAL_REGIMES,
    normalizeRegime,
    toHollyRegime,
    regimeMatchesAllowed,
    isCryptoSymbol,
    classifyStrategyArchetype
};
