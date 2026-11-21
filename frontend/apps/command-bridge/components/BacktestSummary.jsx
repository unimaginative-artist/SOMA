import React from 'react';

const fields = [['sharpe_ratio', 'Sharpe ratio'], ['annual_return', 'Annual return'], ['max_drawdown', 'Max drawdown']];
export default function BacktestSummary({ results }) {
  const metrics = fields.filter(([key]) => Number.isFinite(results?.[key]) ||
    (typeof results?.[key] === 'string' && /^[+-]?\d+(?:\.\d+)?%?$/.test(results[key].trim())));
  return <div className="space-y-3 text-xs text-zinc-400">
    {metrics.length ? <dl>{metrics.map(([key, label]) =>
      <div key={key} className="flex justify-between border-b border-white/5 py-1">
        <dt>{label}</dt><dd className="font-mono">{results[key]}</dd>
      </div>)}</dl> : <p>No backtest metrics reported.</p>}
    <p>Equity curve unavailable: no recorded backtest series is connected.</p>
  </div>;
}
