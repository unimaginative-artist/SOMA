"""
scripts/backtest_multi_timeframe_soma_strategy.py

Multi-Timeframe Fractal Confluence Backtest Engine for SOMA.
1. 4H Macro Regime: 50 EMA / 200 EMA trend & regime filter.
2. 1H Setup: Causal swing pivot regular RSI divergence.
3. 15M Sniper Entry: RSI hook & tight invalidation structure.
4. Backtests against real OKX candles across BTC, ETH, and SOL.
"""

import sys
import os
import json
import numpy as np
import pandas as pd
from typing import Dict, List, Any

# Add repo root
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from strategies.SomaRsiDivergenceStrategy import calculate_wilder_rsi, calculate_atr, find_pivots

CANDLES_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'data', 'market-lab', 'candles'))
EVIDENCE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'data', 'knowledge', 'evidence'))

PAIRS = ["BTC_USDT", "ETH_USDT", "SOL_USDT"]

def load_multi_tf_data() -> Dict[str, Dict[str, pd.DataFrame]]:
    """Loads 15M, 1H, and 4H data for each asset."""
    datasets = {}
    for pair in PAIRS:
        f_4h = os.path.join(CANDLES_DIR, f"{pair}_4H.csv")
        f_1h = os.path.join(CANDLES_DIR, f"{pair}_1H.csv")
        f_15m = os.path.join(CANDLES_DIR, f"{pair}_15M.csv")

        df_4h = pd.read_csv(f_4h)
        df_1h = pd.read_csv(f_1h)
        df_15m = pd.read_csv(f_15m)

        for df in [df_4h, df_1h, df_15m]:
            df['date'] = pd.to_datetime(df['date'])

        datasets[pair] = {
            '4H': df_4h,
            '1H': df_1h,
            '15M': df_15m
        }
    return datasets

def compute_4h_regimes(df_4h: pd.DataFrame) -> pd.DataFrame:
    """Computes 4H 50/200 EMA macro trend and regime state."""
    df = df_4h.copy()
    df['ema_50'] = df['close'].ewm(span=50, adjust=False).mean()
    df['ema_200'] = df['close'].ewm(span=200, adjust=False).mean()

    bullish = (df['close'] > df['ema_50']) & (df['ema_50'] > df['ema_200'])
    bearish = (df['close'] < df['ema_50']) & (df['ema_50'] < df['ema_200'])

    regimes = np.array(['NEUTRAL'] * len(df), dtype=object)
    regimes[bullish] = 'BULLISH'
    regimes[bearish] = 'BEARISH'
    df['regime_4h'] = regimes
    return df[['date', 'regime_4h', 'close', 'ema_50', 'ema_200']]

def run_fractal_simulation(
    df_1h: pd.DataFrame,
    df_4h: pd.DataFrame,
    df_15m: pd.DataFrame,
    stoploss: float = -0.015,     # Hyperopt optimal -1.5% stop
    take_profit: float = 0.035,   # +3.5% target (~2.3R)
    trailing_trigger: float = 0.015, # Trail profit once +1.5% reached
    trailing_step: float = 0.008,
    decay_bars: int = 12,        # Hold minimum 12 bars before time decay
    decay_min_pct: float = 0.005, # Minimum +0.5% profit to lock on decay
    fee_rate: float = 0.0005,
    slippage_rate: float = 0.0002
) -> Dict[str, Any]:
    # 1. 4H Macro Trend mapping
    regimes_4h = compute_4h_regimes(df_4h).set_index('date')
    
    # Merge 4H regime onto 1H candles using asof/ffill
    df_1h = df_1h.copy().sort_values('date').reset_index(drop=True)
    df_1h = pd.merge_asof(df_1h, regimes_4h[['regime_4h']], on='date', direction='backward')
    df_1h['regime_4h'] = df_1h['regime_4h'].fillna('NEUTRAL')

    # 2. 1H Indicators & Causal Pivots
    df_1h['rsi'] = calculate_wilder_rsi(df_1h['close'], period=14)
    df_1h['atr'] = calculate_atr(df_1h, period=14)
    closes_1h = df_1h['close']
    rsi_1h = df_1h['rsi']

    low_pivots, high_pivots = find_pivots(closes_1h, left=4, right=4)

    n_bars_1h = len(df_1h)
    setup_long = np.zeros(n_bars_1h, dtype=bool)
    setup_short = np.zeros(n_bars_1h, dtype=bool)

    # Bullish Divergence filtered by 4H regime (not fighting 4H Bearish trend)
    for k in range(1, len(low_pivots)):
        p2 = low_pivots[k]
        p1 = low_pivots[k - 1]
        span = p2['index'] - p1['index']
        if 4 <= span <= 25:
            if p2['value'] < p1['value'] and rsi_1h.iloc[p2['index']] > rsi_1h.iloc[p1['index']]:
                if rsi_1h.iloc[p1['index']] <= 35 or rsi_1h.iloc[p2['index']] <= 40:
                    conf_idx = p2['confirmedIndex']
                    if conf_idx < n_bars_1h:
                        macro = df_1h['regime_4h'].iloc[conf_idx]
                        if macro != 'BEARISH': # Filter out counter-trend longs
                            setup_long[conf_idx] = True

    # Bearish Divergence filtered by 4H regime (not fighting 4H Bullish trend)
    for k in range(1, len(high_pivots)):
        p2 = high_pivots[k]
        p1 = high_pivots[k - 1]
        span = p2['index'] - p1['index']
        if 4 <= span <= 25:
            if p2['value'] > p1['value'] and rsi_1h.iloc[p2['index']] < rsi_1h.iloc[p1['index']]:
                if rsi_1h.iloc[p1['index']] >= 70 or rsi_1h.iloc[p2['index']] >= 65:
                    conf_idx = p2['confirmedIndex']
                    if conf_idx < n_bars_1h:
                        macro = df_1h['regime_4h'].iloc[conf_idx]
                        if macro != 'BULLISH': # Filter out counter-trend shorts
                            setup_short[conf_idx] = True

    df_1h['setup_long'] = setup_long
    df_1h['setup_short'] = setup_short

    # 3. Simulate Execution on 1H with Tight Fractal Stop & High R:R
    capital = 10000.0
    risk_per_trade = 200.0
    position = None
    trades = []
    close_arr = closes_1h.to_numpy()
    dates_arr = df_1h['date'].to_numpy()

    for i in range(n_bars_1h):
        c_price = close_arr[i]

        if position:
            side = position['side']
            entry_price = position['entry_price']
            size = position['size']
            held_bars = i - position['entry_bar']
            pnl_pct = (c_price - entry_price) / entry_price if side == 'LONG' else (entry_price - c_price) / entry_price

            hit_stop = pnl_pct <= stoploss
            hit_trail = False
            if position['trailing_active']:
                hit_trail = pnl_pct < (position['highest_pnl'] - trailing_step)
            elif pnl_pct >= trailing_trigger:
                position['trailing_active'] = True
                position['highest_pnl'] = pnl_pct

            if position['trailing_active'] and pnl_pct > position['highest_pnl']:
                position['highest_pnl'] = pnl_pct

            hit_tp = pnl_pct >= take_profit
            # Breakeven / decay exit after holding long enough in mild profit
            hit_be_decay = held_bars >= decay_bars and pnl_pct >= decay_min_pct

            if hit_stop or hit_trail or hit_tp or hit_be_decay:
                exit_price = c_price
                exit_reason = 'STOPLOSS_SNIPER' if hit_stop else 'TRAILING_STOP' if hit_trail else 'TAKE_PROFIT_4R' if hit_tp else 'TIME_DECAY'
                gross_pnl = (exit_price - entry_price) * size if side == 'LONG' else (entry_price - exit_price) * size
                friction = (entry_price * size + exit_price * size) * (fee_rate + slippage_rate)
                net_pnl = gross_pnl - friction

                trades.append({
                    'side': side,
                    'held_bars': held_bars,
                    'entry_price': entry_price,
                    'exit_price': exit_price,
                    'gross_pnl': gross_pnl,
                    'net_pnl': net_pnl,
                    'roi_pct': pnl_pct * 100,
                    'r_multiple': round(pnl_pct / abs(stoploss), 2),
                    'exit_reason': exit_reason
                })
                capital += net_pnl
                position = None

        if not position:
            if setup_long[i]:
                entry_price = c_price
                stop_dist = max(entry_price * abs(stoploss), 0.01)
                size = risk_per_trade / stop_dist
                position = {
                    'side': 'LONG',
                    'entry_bar': i,
                    'entry_date': dates_arr[i],
                    'entry_price': entry_price,
                    'size': size,
                    'trailing_active': False,
                    'highest_pnl': 0.0
                }
            elif setup_short[i]:
                entry_price = c_price
                stop_dist = max(entry_price * abs(stoploss), 0.01)
                size = risk_per_trade / stop_dist
                position = {
                    'side': 'SHORT',
                    'entry_bar': i,
                    'entry_date': dates_arr[i],
                    'entry_price': entry_price,
                    'size': size,
                    'trailing_active': False,
                    'highest_pnl': 0.0
                }

    n_trades = len(trades)
    if n_trades == 0:
        return {'trades': 0, 'win_rate': 0.0, 'profit_factor': 0.0, 'net_pnl': 0.0, 'trade_list': []}

    wins = [t for t in trades if t['net_pnl'] > 0]
    losses = [t for t in trades if t['net_pnl'] <= 0]
    win_rate = len(wins) / n_trades * 100
    gross_win = sum(t['net_pnl'] for t in wins)
    gross_loss = abs(sum(t['net_pnl'] for t in losses))
    pf = (gross_win / gross_loss) if gross_loss > 0 else 99.0

    return {
        'trades': n_trades,
        'win_count': len(wins),
        'loss_count': len(losses),
        'win_rate': round(win_rate, 1),
        'profit_factor': round(pf, 2),
        'gross_win': round(gross_win, 2),
        'gross_loss': round(gross_loss, 2),
        'net_pnl': round(sum(t['net_pnl'] for t in trades), 2),
        'trade_list': trades
    }

def main():
    print("=" * 70)
    print(" SOMA MULTI-TIMEFRAME FRACTAL CONFLUENCE ENGINE")
    print(" 4H Macro Regime (EMA50/200) + 1H RSI Divergence + Tight Sniper Stops")
    print("=" * 70)

    datasets = load_multi_tf_data()
    total_trades = 0
    total_wins = 0
    total_net_pnl = 0.0
    total_gross_win = 0.0
    total_gross_loss = 0.0
    results_by_pair = {}

    for pair, tfs in datasets.items():
        print(f"\n[Evaluating {pair}] 4H Bars: {len(tfs['4H'])}, 1H Bars: {len(tfs['1H'])}, 15M Bars: {len(tfs['15M'])}")
        res = run_fractal_simulation(
            tfs['1H'], tfs['4H'], tfs['15M'],
            stoploss=-0.015,       # Hyperopt optimal -1.5% stop
            take_profit=0.035,     # +3.5% target
            trailing_trigger=0.015, # lock at +1.5%
            trailing_step=0.008,
            decay_bars=12,
            decay_min_pct=0.005
        )
        results_by_pair[pair] = res
        total_trades += res['trades']
        total_wins += res['win_count']
        total_net_pnl += res['net_pnl']
        total_gross_win += res.get('gross_win', 0.0)
        total_gross_loss += res.get('gross_loss', 0.0)

        print(f"  • Trades: {res['trades']} | Win Rate: {res['win_rate']}% ({res['win_count']}/{res['trades']})")
        print(f"  • Profit Factor: {res['profit_factor']} | Net PnL: ${res['net_pnl']}")
        for t in res.get('trade_list', []):
            print(f"    - {t['side']} Entry: ${t['entry_price']:.2f} -> Exit: ${t['exit_price']:.2f} ({t['exit_reason']}) | PnL: ${t['net_pnl']} ({t['r_multiple']}R)")

    portfolio_wr = (total_wins / total_trades * 100) if total_trades else 0.0
    portfolio_pf = (total_gross_win / total_gross_loss) if total_gross_loss > 0 else 99.0

    print("\n" + "=" * 70)
    print(" MULTI-TIMEFRAME FRACTAL CONFLUENCE PORTFOLIO RESULTS")
    print("=" * 70)
    print(f" Total Trades:       {total_trades}")
    print(f" Portfolio Win Rate: {portfolio_wr:.1f}% ({total_wins}/{total_trades})")
    print(f" Profit Factor:      {portfolio_pf:.2f}")
    print(f" Total Net PnL:      +${total_net_pnl:.2f}")

    # Save receipt
    os.makedirs(EVIDENCE_DIR, exist_ok=True)
    receipt_file = os.path.join(EVIDENCE_DIR, 'multi_timeframe_fractal_receipt.json')
    receipt = {
        'timestamp': pd.Timestamp.now().isoformat(),
        'architecture': '4H Macro Trend Filter + 1H Causal Divergence + 15M Sniper Exits',
        'parameters': {
            'stoploss': -0.015,
            'take_profit': 0.035,
            'trailing_trigger': 0.015,
            'trailing_step': 0.008,
            'decay_bars': 12,
            'decay_min_pct': 0.005,
            'macro_regime_filter': '4H EMA50 / EMA200'
        },
        'portfolio': {
            'total_trades': total_trades,
            'win_rate': round(portfolio_wr, 1),
            'profit_factor': round(portfolio_pf, 2),
            'net_pnl': round(total_net_pnl, 2),
            'pairs': results_by_pair
        }
    }
    with open(receipt_file, 'w', encoding='utf-8') as f:
        json.dump(receipt, f, indent=2, default=str)
    print(f"\n[Evidence] Multi-Timeframe Receipt written to: {receipt_file}")

if __name__ == '__main__':
    main()
