import test from 'node:test';
import assert from 'node:assert/strict';

import { VALID_REGIMES_BY_MODE } from '../server/finance/OfflineStrategyEvolutionLab.js';
import { candidateExecutionSymbol } from '../server/finance/MissionControlRuntime.js';

test('VALID_REGIMES_BY_MODE prevents contradictory trend/reversion regime pairings', () => {
    const trendModes = [
        'trend', 'slow_trend', 'breakout', 'volatility_breakout',
        'volume_momentum', 'trend_pullback', 'cross_asset_momentum',
        'carry_trend', 'microstructure_momentum'
    ];
    for (const mode of trendModes) {
        const regimes = VALID_REGIMES_BY_MODE[mode];
        assert.ok(Array.isArray(regimes) && regimes.length > 0, `expected regimes for ${mode}`);
        assert.equal(
            regimes.some(entry => entry.length === 1 && entry[0] === 'RANGING'),
            false,
            `${mode} must never be restricted solely to RANGING`
        );
    }

    const reversionModes = ['mean_reversion', 'range_reversion', 'rsi_reversion'];
    for (const mode of reversionModes) {
        const regimes = VALID_REGIMES_BY_MODE[mode];
        assert.ok(Array.isArray(regimes) && regimes.length > 0, `expected regimes for ${mode}`);
        assert.equal(
            regimes.some(entry => entry.length === 1 && (entry[0] === 'TRENDING' || entry[0] === 'VOLATILE')),
            false,
            `${mode} must not be paired solely with TRENDING or VOLATILE`
        );
    }
});

test('candidateExecutionSymbol normalizes bare crypto tickers and preserves equities', () => {
    const bareCrypto = ['BTC', 'ETH', 'SOL', 'LINK', 'LTC', 'AVAX', 'DOGE', 'XRP'];
    for (const sym of bareCrypto) {
        assert.equal(candidateExecutionSymbol({ symbol: sym }), `${sym}-USD`);
        assert.equal(candidateExecutionSymbol({ key: `slow_trend:${sym}:abc123` }), `${sym}-USD`);
        assert.equal(candidateExecutionSymbol({ key: `slow_trend:${sym}` }), `${sym}-USD`);
    }

    assert.equal(candidateExecutionSymbol({ key: 'trend:BTC-USD:7', symbol: 'BTC' }), 'BTC-USD');
    assert.equal(candidateExecutionSymbol({ symbol: 'AAPL' }), 'AAPL');
    assert.equal(candidateExecutionSymbol({ symbol: 'SPY' }), 'SPY');
    assert.equal(candidateExecutionSymbol({ symbol: 'LINK', assetClass: 'equity' }), 'LINK');
});
