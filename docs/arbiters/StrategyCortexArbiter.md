# StrategyCortexArbiter

- **File**: `arbiters/StrategyCortexArbiter.js`
- **Role**: `strategy_cortex`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `high-level-planning`, `market-analysis`, `causal-reasoning`, `simulations`
- **Fakes / Stubs Detected**: ✅ Clean

## Description
StrategyCortexArbiter.js THE PLANNING LOBE (Governed by PROMETHEUS) Unifies simulation and strategic planning: - GoalPlannerArbiter (High-level directive management) - FinanceAgentArbiter (Economic/Market strategy)

## Public Methods
- `onInitialize()`
- `simulateFuture(action)`
- `getCurrentGoal()`
- `getStatus()`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('StrategyCortexArbiter.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.onInitialize(...);
```
