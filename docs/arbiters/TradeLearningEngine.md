# TradeLearningEngine

- **File**: `arbiters/TradeLearningEngine.js`
- **Role**: `specialist`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `trade-learning-engine`
- **Fakes / Stubs Detected**: ✅ Clean

## Description
Trade Learning Engine - SOMA learns from every trade outcome Concept: After each trade closes, analyze what went right/wrong and update agent strategies to improve future performance.

## Public Methods
- `initialize()`
- `recordTrade(trade)`
- `learnFromClosedTrade(trade)`
- `extractPatterns(trade, analysis)`
- `updateStrategyPerformance(trade, lesson)`
- `getStrategyInsights(symbol, proposedThesis)`
- `findSimilarTrades(symbol, thesis)`
- `thesisSimilarity(thesis1, thesis2)`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('TradeLearningEngine.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.initialize(...);
```
