"""
strategies/SomaRsiDivergenceStrategy.py

SOMA Sovereign Hourly RSI Divergence Strategy for Freqtrade.
Transpiles SOMA's Causal Pivot & Regular RSI Divergence logic (from TechnicalIndicators.js
and BeePaperBacktest.js) into a production-ready Freqtrade strategy.

Target Exchange: OKX (USDT Perpetuals & Spot)
Timeframe: 1H
Mechanism:
  1. Detects swing pivots using a causal left/right confirmation window.
  2. Identifies Regular Bullish Divergence (Price Lower Low + RSI Higher Low in oversold territory).
  3. Identifies Regular Bearish Divergence (Price Higher High + RSI Lower High in overbought territory).
  4. Applies SOMA Conviction Scoring (0 to 3) based on RSI depth, momentum, and regime.
  5. Manages exits with adaptive ATR trailing stops and time-decay take profit targets.
"""

from typing import Dict, List, Optional, Tuple
import numpy as np
import pandas as pd
from pandas import DataFrame

# Graceful Freqtrade import for standalone SOMA backtesting & REA disassembly
try:
    from freqtrade.strategy import IStrategy, DecimalParameter, IntParameter
except ImportError:
    class IStrategy:
        INTERFACE_VERSION = 3
    class IntParameter:
        def __init__(self, low: int, high: int, default: int = 14, space: str = "buy"):
            self.value = default
    class DecimalParameter:
        def __init__(self, low: float, high: float, default: float = 0.0, space: str = "buy"):
            self.value = default


def calculate_wilder_rsi(series: pd.Series, period: int = 14) -> pd.Series:
    """Computes Wilder's Smoothed RSI matching TechnicalIndicators.js calculateRSISeries."""
    delta = series.diff()
    gain = delta.where(delta > 0, 0.0)
    loss = -delta.where(delta < 0, 0.0)

    # Wilder's exponential smoothing
    avg_gain = gain.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()

    rs = avg_gain / avg_loss.replace(0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    return rsi.fillna(50.0)


def calculate_atr(df: DataFrame, period: int = 14) -> pd.Series:
    """Computes Average True Range matching TechnicalIndicators.js calculateATR."""
    high = df['high']
    low = df['low']
    close = df['close']
    prev_close = close.shift(1)

    tr1 = high - low
    tr2 = (high - prev_close).abs()
    tr3 = (low - prev_close).abs()

    true_range = pd.concat([tr1, tr2, tr3], axis=1).max(axis=1)
    return true_range.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()


def find_pivots(series: pd.Series, left: int = 3, right: int = 3) -> Tuple[List[dict], List[dict]]:
    """
    Find causal price pivots matching SOMA findPivots.
    Returns (low_pivots, high_pivots) where each pivot has {index, value, confirmedIndex}.
    """
    n = len(series)
    low_pivots = []
    high_pivots = []

    for i in range(left, n - right):
        val = series.iloc[i]
        is_low = True
        is_high = True

        for j in range(i - left, i + right + 1):
            if j == i:
                continue
            if series.iloc[j] <= val:
                is_low = False
            if series.iloc[j] >= val:
                is_high = False

        confirmed_idx = i + right
        if is_low:
            low_pivots.append({'index': i, 'value': val, 'confirmedIndex': confirmed_idx})
        if is_high:
            high_pivots.append({'index': i, 'value': val, 'confirmedIndex': confirmed_idx})

    return low_pivots, high_pivots


class SomaRsiDivergenceStrategy(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = '1h'

    # SOMA Dynamic Exit Strategy: 2.5R initial target, decaying after 2-4 hours
    minimal_roi: Dict[str, float] = {
        "0": 0.045,    # 4.5% target immediate
        "30": 0.030,   # 3.0% after 30 min
        "60": 0.020,   # 2.0% after 1 hour
        "120": 0.012,  # 1.2% after 2 hours
        "240": 0.0     # Break-even after 4 hours
    }

    # Hard stop loss guard (1.5x ATR equivalent on 1H crypto)
    stoploss: float = -0.025

    # Trailing Stop: locks profit once position reaches +1.8%
    trailing_stop: bool = True
    trailing_stop_positive: float = 0.012
    trailing_stop_positive_offset: float = 0.018
    trailing_only_offset_is_reached: bool = True

    process_only_new_candles: bool = True
    startup_candle_count: int = 60

    # Strategy Parameters
    rsi_period = IntParameter(10, 21, default=14, space="buy")
    oversold_threshold = IntParameter(20, 35, default=30, space="buy")
    overbought_threshold = IntParameter(65, 80, default=70, space="sell")
    left_bars = IntParameter(2, 5, default=3, space="buy")
    right_bars = IntParameter(2, 5, default=3, space="buy")
    min_span_bars = IntParameter(4, 8, default=5, space="buy")
    max_span_bars = IntParameter(20, 50, default=35, space="buy")

    def populate_indicators(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        """Calculates indicators, detects swing pivots, and marks divergences."""
        if len(dataframe) < self.startup_candle_count:
            dataframe['bullish_divergence'] = 0
            dataframe['bearish_divergence'] = 0
            dataframe['conviction'] = 0
            return dataframe

        # 1. Base Indicators
        dataframe['rsi'] = calculate_wilder_rsi(dataframe['close'], period=self.rsi_period.value)
        dataframe['atr'] = calculate_atr(dataframe, period=14)
        dataframe['sma_48'] = dataframe['close'].rolling(window=48).mean()
        dataframe['momentum_24'] = (dataframe['close'] - dataframe['close'].shift(24)) / dataframe['close'].shift(24)

        # 2. Detect Causal Pivots
        closes = dataframe['close']
        rsi_series = dataframe['rsi']
        low_pivots, high_pivots = find_pivots(closes, left=self.left_bars.value, right=self.right_bars.value)

        bullish_div = np.zeros(len(dataframe), dtype=int)
        bearish_div = np.zeros(len(dataframe), dtype=int)
        conviction = np.zeros(len(dataframe), dtype=int)

        # 3. Regular Bullish Divergence Detection: Price Lower Low + RSI Higher Low
        for k in range(1, len(low_pivots)):
            p2 = low_pivots[k]      # Latest confirmed pivot
            p1 = low_pivots[k - 1]  # Prior pivot

            span = p2['index'] - p1['index']
            if self.min_span_bars.value <= span <= self.max_span_bars.value:
                price_lower = p2['value'] < p1['value']
                rsi1 = rsi_series.iloc[p1['index']]
                rsi2 = rsi_series.iloc[p2['index']]
                rsi_higher = rsi2 > rsi1
                is_oversold = rsi1 <= self.oversold_threshold.value or rsi2 <= (self.oversold_threshold.value + 5)

                if price_lower and rsi_higher and is_oversold:
                    conf_idx = p2['confirmedIndex']
                    if conf_idx < len(dataframe):
                        bullish_div[conf_idx] = 1
                        # SOMA Conviction score
                        score = 1
                        if rsi1 < 25 or rsi2 < 25:
                            score += 1
                        if dataframe['close'].iloc[conf_idx] > dataframe['sma_48'].iloc[conf_idx]:
                            score += 1
                        conviction[conf_idx] = min(score, 3)

        # 4. Regular Bearish Divergence Detection: Price Higher High + RSI Lower High
        for k in range(1, len(high_pivots)):
            p2 = high_pivots[k]
            p1 = high_pivots[k - 1]

            span = p2['index'] - p1['index']
            if self.min_span_bars.value <= span <= self.max_span_bars.value:
                price_higher = p2['value'] > p1['value']
                rsi1 = rsi_series.iloc[p1['index']]
                rsi2 = rsi_series.iloc[p2['index']]
                rsi_lower = rsi2 < rsi1
                is_overbought = rsi1 >= self.overbought_threshold.value or rsi2 >= (self.overbought_threshold.value - 5)

                if price_higher and rsi_lower and is_overbought:
                    conf_idx = p2['confirmedIndex']
                    if conf_idx < len(dataframe):
                        bearish_div[conf_idx] = 1
                        score = 1
                        if rsi1 > 75 or rsi2 > 75:
                            score += 1
                        if dataframe['close'].iloc[conf_idx] < dataframe['sma_48'].iloc[conf_idx]:
                            score += 1
                        conviction[conf_idx] = min(score, 3)

        dataframe['bullish_divergence'] = bullish_div
        dataframe['bearish_divergence'] = bearish_div
        dataframe['conviction'] = conviction
        return dataframe

    def populate_entry_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        """Generates entry signals based on confirmed divergence and conviction."""
        dataframe['enter_long'] = 0
        dataframe['enter_short'] = 0

        # Long Entry: Confirmed Bullish Divergence with conviction >= 1
        long_cond = (
            (dataframe['bullish_divergence'] == 1) &
            (dataframe['conviction'] >= 1) &
            (dataframe['volume'] > 0)
        )
        dataframe.loc[long_cond, 'enter_long'] = 1

        # Short Entry (Futures / Swap): Confirmed Bearish Divergence with conviction >= 1
        short_cond = (
            (dataframe['bearish_divergence'] == 1) &
            (dataframe['conviction'] >= 1) &
            (dataframe['volume'] > 0)
        )
        dataframe.loc[short_cond, 'enter_short'] = 1
        return dataframe

    def populate_exit_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        """Generates exit signals on opposing divergence or overextended RSI."""
        dataframe['exit_long'] = 0
        dataframe['exit_short'] = 0

        # Exit Long: Opposing Bearish Divergence or RSI extreme overbought > 78
        exit_long_cond = (
            (dataframe['bearish_divergence'] == 1) |
            (dataframe['rsi'] > 78)
        )
        dataframe.loc[exit_long_cond, 'exit_long'] = 1

        # Exit Short: Opposing Bullish Divergence or RSI extreme oversold < 22
        exit_short_cond = (
            (dataframe['bullish_divergence'] == 1) |
            (dataframe['rsi'] < 22)
        )
        dataframe.loc[exit_short_cond, 'exit_short'] = 1
        return dataframe
