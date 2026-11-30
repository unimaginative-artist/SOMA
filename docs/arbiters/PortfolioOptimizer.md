# PortfolioOptimizer

- **File**: `arbiters/PortfolioOptimizer.js`
- **Role**: `specialist`
- **Lobe**: `general`
- **Health**: ✅ Syntax Valid
- **Capabilities**: `portfolio-optimizer`
- **Fakes / Stubs Detected**: ✅ Clean

## Description
Portfolio Optimizer - Production Grade Modern Portfolio Theory (Markowitz): - Calculates optimal asset allocation to maximize Sharpe ratio - Builds correlation/covariance matrices - Generates efficient frontier

## Public Methods
- `initialize()`
- `calculateReturns(prices)`
- `calculateExpectedReturn(returns)`
- `calculateVolatility(returns)`
- `calculateCovariance(returns1, returns2)`
- `calculateCorrelationMatrix(symbols, returnData)`
- `calculateCovarianceMatrix(symbols, returnData)`
- `calculatePortfolioVariance(weights, covarianceMatrix)`

## How SOMA Uses This Arbiter
1. **Load on demand**:
   ```javascript
   const arbiter = await system.arbiterLoader.loadByFile('PortfolioOptimizer.js');
   ```
2. **Execute capability**:
   ```javascript
await arbiter.initialize(...);
```
