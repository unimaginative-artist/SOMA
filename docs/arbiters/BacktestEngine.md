# BacktestEngine

- **File**: `arbiters/BacktestEngine.js`
- **Role**: `specialist`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `backtest-engine`
- **Fakes / Stubs Detected**: ⚠️ 1 flagged markers (e.g. SIMULATE)

## Description
Backtest Engine - Test strategies on historical data before risking real money Concept: Never trade a strategy until you've backtested it. This engine simulates trading on historical data to evaluate: - Win rate - Profit factor

## Public Methods
- `initialize()`
- `runBacktest(symbol, strategy, strategyFunction, config = {})`
- `updateMetrics(state, trade)`
- `calculateSharpe(trades)`
- `generateReport(symbol, strategy, state, initialCapital, config)`
- `generateVerdict(metrics)`
- `getHistoricalData(symbol, timeframe, startDate, endDate)`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('BacktestEngine.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.initialize(...);
```
