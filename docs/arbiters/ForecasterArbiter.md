# ForecasterArbiter

- **File**: `arbiters/ForecasterArbiter.js`
- **Role**: `specialist`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `search-web`, `execute-code`
- **Fakes / Stubs Detected**: ✅ Clean

## Description
ForecasterArbiter V2 - "The Oracle" Implements the "Moneyball" Web Consensus System. Aggregates Models, Betting Markets, and Expert Analysis to form a weighted prediction.

## Public Methods
- `onInitialize()`
- `getForecast(query)`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('ForecasterArbiter.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.onInitialize(...);
```
