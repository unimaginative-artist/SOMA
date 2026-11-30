# TradingBacktestArbiter

- **File**: `arbiters/TradingBacktestArbiter.js`
- **Role**: `specialist`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `trading-backtest`
- **Fakes / Stubs Detected**: ⚠️ 2 flagged markers (e.g. SIMULATED)

## Description
TradingBacktestArbiter Sim-to-Live Trading Pipeline background engine. Automatically simulates strategy variants against historical data and pushes the best performing config to SOMA's active trading configuration.

## Public Methods
- `initialize()`
- `runSimulationCycle()`
- `stop()`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('TradingBacktestArbiter.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.initialize(...);
```
