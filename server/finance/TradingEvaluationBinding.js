import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { barTimestampMs } from './TradingDataFreshness.js';
import { hashEvidence } from './PaperTradeIntegrity.js';
import paperExecutionSimulator from './PaperExecutionSimulator.js';
import { TRADING_ECONOMICS_VERSION } from './TradingResearchPolicy.js';

// Bind the files actually present, including local changes not in a Git commit.
const codeRevision = hashEvidence(['CompiledStrategyBacktester.js', 'PaperExecutionSimulator.js', 'TradingResearchValidator.js',
    'TradingEvaluationBinding.js', 'OfflineStrategyEvolutionLab.js', 'ScalpingSignal.js', 'TradingResearchPolicy.js',
    'TradingDataFreshness.js', 'RegimeTaxonomy.js']
    .map(file => fs.readFileSync(new URL(file, import.meta.url), 'utf8')));

export function evaluationBinding({ candidate, bars, timeframe, datasetId, runId = randomUUID() }) {
    if (!bars?.length || !candidate?.compiledStrategy?.dsl || !datasetId) return null;
    const first = barTimestampMs(bars[0]), last = barTimestampMs(bars.at(-1));
    if (!Number.isFinite(first) || !Number.isFinite(last) || first >= last) return null;
    const costs = structuredClone(paperExecutionSimulator.config);
    return {
        strategyId: candidate.strategyId || candidate.strategy?.id || null,
        strategyVersion: candidate.strategyVersion || candidate.compiledStrategy.id || null,
        parameterHash: hashEvidence(candidate.compiledStrategy.dsl),
        symbol: candidate.symbol || candidate.compiledStrategy.symbol || null,
        timeframe: timeframe || candidate.compiledStrategy.dsl.execution?.timeframe || null,
        datasetId, datasetVersion: hashEvidence(bars), startAt: new Date(first).toISOString(), endAt: new Date(last).toISOString(),
        runId, codeRevision, executionCosts: { model: TRADING_ECONOMICS_VERSION, feeBps: costs.takerFeeBps, spreadBps: costs.baseSpreadBps,
            impactModel: 'sqrt_notional_volatility', config: costs }
    };
}
