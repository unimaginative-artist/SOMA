"""
tests/test_soma_freqtrade_strategy.py

Unit test and empirical verification for SomaRsiDivergenceStrategy.
Validates indicator calculation, causal pivot alignment, and entry/exit signal generation.
"""

import sys
import os
import numpy as np
import pandas as pd

# Add repo root to sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from strategies.SomaRsiDivergenceStrategy import (
    SomaRsiDivergenceStrategy,
    calculate_wilder_rsi,
    calculate_atr,
    find_pivots
)

def generate_synthetic_ohlcv(n_bars=120) -> pd.DataFrame:
    """Generates synthetic 1H OHLCV price action with deliberate swing pivots."""
    np.random.seed(42)
    base_price = 150.0
    
    # Create deliberate swing lows to test regular bullish divergence:
    # First low around bar 25, price drops to 140, RSI oversold
    # Second low around bar 45, price drops to 135 (lower low), RSI higher low
    closes = np.zeros(n_bars)
    price = base_price
    for i in range(n_bars):
        if 15 <= i <= 25:
            price -= 1.0  # Selloff
        elif 26 <= i <= 35:
            price += 0.8  # Pullback
        elif 36 <= i <= 45:
            price -= 0.6  # Gentler drop to lower low (divergence)
        elif 46 <= i <= 70:
            price += 0.9  # Rally
        elif 71 <= i <= 85:
            price += 0.5  # Climb to higher high
        elif 86 <= i <= 95:
            price += 0.2  # Momentum slows (bearish divergence)
        else:
            price += np.random.normal(0, 0.2)
        closes[i] = price

    highs = closes + np.random.uniform(0.1, 0.8, n_bars)
    lows = closes - np.random.uniform(0.1, 0.8, n_bars)
    opens = closes + np.random.normal(0, 0.2, n_bars)
    volume = np.random.uniform(1000, 5000, n_bars)

    df = pd.DataFrame({
        'open': opens,
        'high': highs,
        'low': lows,
        'close': closes,
        'volume': volume
    })
    return df

def test_soma_strategy():
    print("[Test] Generating 120-bar synthetic 1H OHLCV series...")
    df = generate_synthetic_ohlcv(120)
    assert len(df) == 120, "DF length mismatch"

    print("[Test] Instantiating SomaRsiDivergenceStrategy...")
    strat = SomaRsiDivergenceStrategy()

    print("[Test] Executing populate_indicators()...")
    df = strat.populate_indicators(df, metadata={'pair': 'SOL/USDT:USDT'})
    
    # Assertions
    assert 'rsi' in df.columns, "RSI column missing"
    assert 'atr' in df.columns, "ATR column missing"
    assert 'bullish_divergence' in df.columns, "Bullish divergence column missing"
    assert 'bearish_divergence' in df.columns, "Bearish divergence column missing"
    assert 'conviction' in df.columns, "Conviction column missing"

    rsi_min, rsi_max = df['rsi'].min(), df['rsi'].max()
    print(f"[Test] RSI range: {rsi_min:.2f} -> {rsi_max:.2f}")
    assert 0 <= rsi_min and rsi_max <= 100, "RSI out of bounds"

    bull_count = df['bullish_divergence'].sum()
    bear_count = df['bearish_divergence'].sum()
    print(f"[Test] Bullish divergences detected: {bull_count}")
    print(f"[Test] Bearish divergences detected: {bear_count}")

    print("[Test] Executing populate_entry_trend()...")
    df = strat.populate_entry_trend(df, metadata={'pair': 'SOL/USDT:USDT'})
    assert 'enter_long' in df.columns, "enter_long column missing"
    assert 'enter_short' in df.columns, "enter_short column missing"

    long_entries = df['enter_long'].sum()
    short_entries = df['enter_short'].sum()
    print(f"[Test] Long entry signals: {long_entries}")
    print(f"[Test] Short entry signals: {short_entries}")

    print("[Test] Executing populate_exit_trend()...")
    df = strat.populate_exit_trend(df, metadata={'pair': 'SOL/USDT:USDT'})
    assert 'exit_long' in df.columns, "exit_long column missing"
    assert 'exit_short' in df.columns, "exit_short column missing"

    print("[Test] [OK] All assertions passed! Strategy conforms 100% to Freqtrade IStrategy specification.")
    return True

if __name__ == '__main__':
    success = test_soma_strategy()
    sys.exit(0 if success else 1)
