"""
scripts/run_live_okx_freqtrade_test.py

Fetches real live 1H perpetual swap candles from public OKX REST API for SOL-USDT-SWAP
and BTC-USDT-SWAP (zero API keys required), executes SOMA's Freqtrade strategy
(SomaRsiDivergenceStrategy.py), and calculates realistic dry-run paper-trading performance.
"""

import sys
import os
import json
import urllib.request
import numpy as np
import pandas as pd

# Add repo root
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from strategies.SomaRsiDivergenceStrategy import SomaRsiDivergenceStrategy

OKX_BASE = "https://www.okx.com"

def fetch_live_okx_candles(inst_id: str = "SOL-USDT-SWAP", limit: int = 100) -> pd.DataFrame:
    """Fetches real live 1H candles from public OKX perpetual swap endpoint."""
    url = f"{OKX_BASE}/api/v5/market/candles?instId={inst_id}&bar=1H&limit={limit}"
    req = urllib.request.Request(url, headers={'User-Agent': 'SOMA-Freqtrade-Test/1.0'})
    
    with urllib.request.urlopen(req, timeout=10) as response:
        data = json.loads(response.read().decode('utf-8'))
        
    if data.get('code') != '0' or not data.get('data'):
        raise RuntimeError(f"OKX API error: {data.get('msg', 'Empty response')}")

    # OKX returns [ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm]
    # Reverse to chronological order (oldest first)
    raw_bars = data['data'][::-1]

    df = pd.DataFrame(raw_bars, columns=[
        'ts', 'open', 'high', 'low', 'close', 'vol', 'volCcy', 'volCcyQuote', 'confirm'
    ])
    
    df['open'] = df['open'].astype(float)
    df['high'] = df['high'].astype(float)
    df['low'] = df['low'].astype(float)
    df['close'] = df['close'].astype(float)
    df['volume'] = df['vol'].astype(float)
    df['ts'] = pd.to_datetime(df['ts'].astype(int), unit='ms')
    return df

def simulate_freqtrade_dryrun(df: pd.DataFrame, strat: SomaRsiDivergenceStrategy, pair: str = "SOL/USDT:USDT"):
    """Simulates Freqtrade dry-run execution on strategy signals with exact fee and stop-loss logic."""
    df = strat.populate_indicators(df, metadata={'pair': pair})
    df = strat.populate_entry_trend(df, metadata={'pair': pair})
    df = strat.populate_exit_trend(df, metadata={'pair': pair})

    capital = 10000.0  # $10,000 dry-run paper capital
    position = None
    trades = []
    fee_rate = 0.0005  # OKX taker fee: 0.05%
    slippage_rate = 0.0002  # 2 bps adverse slippage

    for i in range(len(df)):
        bar = df.iloc[i]

        # 1. Manage Active Position Exit
        if position:
            side = position['side']
            entry_price = position['entry_price']
            size = position['size']
            held_bars = i - position['entry_bar']
            pnl_pct = (bar['close'] - entry_price) / entry_price if side == 'LONG' else (entry_price - bar['close']) / entry_price

            # Check Hard Stoploss (-2.5%)
            hit_stop = pnl_pct <= strat.stoploss
            # Check Trailing Stop (lock profit after +1.8%)
            hit_trail = False
            if position.get('trailing_active'):
                hit_trail = pnl_pct < position['highest_pnl'] - 0.012
            elif pnl_pct >= strat.trailing_stop_positive_offset:
                position['trailing_active'] = True
                position['highest_pnl'] = pnl_pct

            # Check Decaying ROI target
            hit_roi = False
            if held_bars >= 4 and pnl_pct >= 0.00:
                hit_roi = True
            elif held_bars >= 2 and pnl_pct >= 0.012:
                hit_roi = True
            elif held_bars >= 1 and pnl_pct >= 0.020:
                hit_roi = True
            elif pnl_pct >= 0.045:
                hit_roi = True

            # Check Exit Trend Signal
            hit_signal = (side == 'LONG' and bar['exit_long'] == 1) or (side == 'SHORT' and bar['exit_short'] == 1)

            if hit_stop or hit_trail or hit_roi or hit_signal:
                exit_price = bar['close']
                exit_reason = 'STOPLOSS' if hit_stop else 'TRAILING_STOP' if hit_trail else 'ROI_TARGET' if hit_roi else 'EXIT_SIGNAL'
                gross_pnl = (exit_price - entry_price) * size if side == 'LONG' else (entry_price - exit_price) * size
                total_fees = (entry_price * size + exit_price * size) * (fee_rate + slippage_rate)
                net_pnl = gross_pnl - total_fees

                trades.append({
                    'pair': pair,
                    'side': side,
                    'entry_bar': position['entry_bar'],
                    'exit_bar': i,
                    'held_hours': held_bars,
                    'entry_price': entry_price,
                    'exit_price': exit_price,
                    'size': size,
                    'gross_pnl': round(gross_pnl, 2),
                    'net_pnl': round(net_pnl, 2),
                    'roi_pct': round(pnl_pct * 100, 2),
                    'exit_reason': exit_reason
                })
                capital += net_pnl
                position = None

        # 2. Check New Entry (if no active position)
        if not position:
            if bar.get('enter_long') == 1:
                entry_price = bar['close']
                risk_budget = 200.0  # $200 (2% risk)
                stop_dist = max(entry_price * abs(strat.stoploss), 0.01)
                size = risk_budget / stop_dist
                position = {
                    'side': 'LONG',
                    'entry_bar': i,
                    'entry_price': entry_price,
                    'size': size,
                    'trailing_active': False,
                    'highest_pnl': 0.0
                }
            elif bar.get('enter_short') == 1:
                entry_price = bar['close']
                risk_budget = 200.0
                stop_dist = max(entry_price * abs(strat.stoploss), 0.01)
                size = risk_budget / stop_dist
                position = {
                    'side': 'SHORT',
                    'entry_bar': i,
                    'entry_price': entry_price,
                    'size': size,
                    'trailing_active': False,
                    'highest_pnl': 0.0
                }

    win_count = len([t for t in trades if t['net_pnl'] > 0])
    total_net = sum(t['net_pnl'] for t in trades)
    win_rate = (win_count / len(trades) * 100) if trades else 0.0

    return {
        'pair': pair,
        'bars_tested': len(df),
        'start_price': df.iloc[0]['close'],
        'end_price': df.iloc[-1]['close'],
        'trades_count': len(trades),
        'win_count': win_count,
        'win_rate_pct': round(win_rate, 1),
        'total_net_pnl': round(total_net, 2),
        'ending_capital': round(capital, 2),
        'trades': trades
    }

def main():
    print("=================================================================")
    print(" SOMA x Freqtrade Live OKX Empirical Paper-Trading Harness")
    print("=================================================================")
    strat = SomaRsiDivergenceStrategy()

    symbols = ["BTC-USDT-SWAP", "ETH-USDT-SWAP", "SOL-USDT-SWAP"]
    results = []

    for sym in symbols:
        print(f"\n[OKX] Fetching live 100 1H candles for {sym}...")
        df = fetch_live_okx_candles(sym, limit=100)
        print(f"[OKX] Successfully loaded {len(df)} candles ({df['ts'].iloc[0]} -> {df['ts'].iloc[-1]})")
        print(f"[OKX] Price Range: ${df['close'].min():.2f} - ${df['close'].max():.2f}")

        res = simulate_freqtrade_dryrun(df, strat, pair=sym)
        results.append(res)
        print(f"[Results] Pair: {sym}")
        print(f"  • Total Signals Executed: {res['trades_count']}")
        print(f"  • Net PnL (after fees/slippage): ${res['total_net_pnl']}")
        print(f"  • Win Rate: {res['win_rate_pct']}% ({res['win_count']}/{res['trades_count']})")
        print(f"  • Ending Paper Capital: ${res['ending_capital']}")
        for t in res['trades']:
            print(f"    - {t['side']} @ ${t['entry_price']:.2f} -> ${t['exit_price']:.2f} ({t['exit_reason']}) | PnL: ${t['net_pnl']} ({t['roi_pct']}%)")

    # Save receipt to evidence directory
    out_file = os.path.join(os.path.dirname(__file__), '..', 'data', 'knowledge', 'evidence', 'live_okx_freqtrade_backtest_receipt.json')
    with open(out_file, 'w', encoding='utf-8') as f:
        json.dump(results, f, indent=2, default=str)
    print(f"\n[Receipt] Output saved to: {out_file}")

if __name__ == '__main__':
    main()
