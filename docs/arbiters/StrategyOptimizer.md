# StrategyOptimizer

- **File**: `arbiters/StrategyOptimizer.js`
- **Role**: `specialist`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `strategy-optimizer`
- **Fakes / Stubs Detected**: ✅ Clean

## Description
StrategyOptimizer.js - Intelligent Strategy Selection System THE STRATEGIC INTELLIGENCE - Learns which strategies work best. Uses Multi-Armed Bandit algorithms to solve the exploration-exploitation tradeoff: - Exploration: Try new/uncertain strategies to learn about them - Exploitation: Use known good strategies to maximize reward

## Public Methods
- `initialize()`
- `loadHistoricalData()`
- `selectStrategy(domain, context = {}, availableStrategies = null)`
- `recordOutcome(domain, strategyName, outcome)`
- `getDomainStats(domain)`
- `getTopStrategies(domain, limit = 5)`
- `getRecommendation(domain, context = {}, availableStrategies = null)`
- `getStats()`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('StrategyOptimizer.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.initialize(...);
```
