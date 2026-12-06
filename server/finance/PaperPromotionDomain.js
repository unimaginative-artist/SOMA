import { feesForSymbol, TRADING_ECONOMICS_VERSION } from './TradingResearchPolicy.js';
import paperExecutionSimulator, { calculateUsableNotional } from './PaperExecutionSimulator.js';
import { executableStreamQuote, EXECUTABLE_QUOTE_MAX_AGE_MS } from './TradingExecutionQuote.js';
import { barTimestampMs } from './TradingDataFreshness.js';
import { hashEvidence } from './PaperTradeIntegrity.js';

const TRIAL = 'completed_bar_next_open';
const PRIMARY = 'native_bid_ask_paper_fill';
export const EXECUTION_COMPATIBILITY_POLICY = 'exact_execution_model_v1';

function freeze(value) {
    for (const child of Object.values(value)) if (child && typeof child === 'object') freeze(child);
    return Object.freeze(value);
}

export function paperPromotionDomain(candidate, role = 'trial') {
    if (!candidate?.symbol) return null;
    const dsl = candidate.compiledStrategy?.dsl;
    const fees = feesForSymbol(candidate.symbol);
    if (fees.venue !== 'alpaca_crypto_spot' || !candidate.symbol.endsWith('-USD')
        || (dsl?.execution?.venue && dsl.execution.venue !== fees.venue)
        || [candidate.instrumentType, dsl?.execution?.instrumentType].some(type => type && type !== 'spot')
        || [candidate.venue, dsl?.venue].some(venue => venue && venue !== fees.venue)
        || [candidate.leverage, dsl?.execution?.leverage, dsl?.risk?.leverage].some(leverage => leverage != null && leverage !== 1)
        || !dsl?.execution?.timeframe || dsl.execution.style !== 'taker_market'
        || dsl.entry?.direction !== 'long_only' || dsl.risk?.shortingAllowed === true
        || !(dsl.sizing?.maxPositionPct > 0) || !(dsl.sizing?.maxPaperTradeValue > 0)) return null;
    const simulator = paperExecutionSimulator.config;
    const quoteBased = role === 'primary';
    const executionSimulator = quoteBased
        ? { engine:'soma_paper_execution', mode:PRIMARY, settings:{ ...simulator },
            bidAsk:'required_at_each_fill_decision', fillAssumptions:'quote_midpoint_plus_modeled_spread_and_impact',
            intrabarSequencing:'observed_quote_sequence', entryQuoteMaxAgeMs:EXECUTABLE_QUOTE_MAX_AGE_MS,
            exitQuoteMaxAgeMs:{ stream:EXECUTABLE_QUOTE_MAX_AGE_MS, poll:300_000 }, partialFills:{ entry:true, exit:false,
                aboveNotionalUsd:simulator.partialFillThreshold },
            latency:{ treatment:'recorded_simulated_latency_no_market_advance', minMs:simulator.latencyMsMin, maxMs:simulator.latencyMsMax } }
        : { engine:'soma_paper_execution', mode:TRIAL, bidAsk:'no_executable_quote_sequence',
            fillAssumptions:'next_bar_open_with_modeled_costs', intrabarSequencing:'stop_before_target_when_both_touch',
            partialFills:{ entry:false, exit:false }, latency:{ treatment:'no_simulated_order_latency' } };
    return freeze({
        schema: 2, venue: fees.venue, instrumentType: 'spot', symbol: candidate.symbol, quoteCurrency: 'USD',
        timeframe: dsl.execution.timeframe, feeSchedule: { makerBps: fees.makerBps, takerBps: fees.takerBps },
        fundingModel: { type: 'none_spot', rateBps: 0 }, leverage: 1, shortingAllowed: false,
        slippageModel: { version: TRADING_ECONOMICS_VERSION, baseSpreadBps: fees.baseSpreadBps,
            volatilitySpreadMultiplier: simulator.volatilitySpreadMultiplier, observedSpreadFloor: true },
        positionSizing: { maxPositionPct: dsl.sizing.maxPositionPct, maxTradeValue: dsl.sizing.maxPaperTradeValue,
            maxPositions: 1, riskPercent: 0.01, maxDollarRisk: 5, buyingPowerFraction: 0.9, dca: false,
            reserveSpreadBps: 10, reserveSlippageBps: 10, reserveFundingBps: 0 },
        orderRules: { style: 'taker_market', minimumCashUsd: 10, minimumQuantity: 0.000001,
            quantityDecimals: 6, contractMultiplier: null },
        dataSource: 'alpaca_crypto_us',
        executionSimulator
    });
}

const MARKET_FIELDS = ['schema','venue','instrumentType','symbol','quoteCurrency','timeframe','leverage','shortingAllowed','dataSource'];
const COST_FIELDS = ['feeSchedule','fundingModel','slippageModel','positionSizing','orderRules'];
const sameFields = (left,right,fields) => fields.every(field=>Object.hasOwn(left || {},field)
    && Object.hasOwn(right || {},field) && hashEvidence(left[field]) === hashEvidence(right[field]));

export function quoteEvidenceQuality(domain, observations = []) {
    if (!Array.isArray(observations) || !observations.length) return { compatible:false, reason:'missing_bid_ask_evidence', count:0 };
    let previous = 0;
    let lastDecisionAt = 0;
    for (const sample of observations) {
        const { observation, decisionAt } = sample || {};
        const timestamp = barTimestampMs(observation || {});
        const bid = Number(observation?.bid ?? observation?.BidPrice ?? observation?.bp);
        const ask = Number(observation?.ask ?? observation?.AskPrice ?? observation?.ap);
        if (!(bid > 0) || !Number.isFinite(bid) || !Number.isFinite(ask) || ask < bid) {
            return { compatible:false, reason:'missing_bid_ask_evidence', count:observations.length };
        }
        if (!Number.isFinite(decisionAt) || !(timestamp > 0) || timestamp > decisionAt
            || decisionAt - timestamp > EXECUTABLE_QUOTE_MAX_AGE_MS) {
            return { compatible:false, reason:'stale_or_out_of_sequence_quote', count:observations.length };
        }
        if (timestamp < previous || decisionAt < lastDecisionAt || (observation.symbol && observation.symbol !== domain.symbol)
            || !executableStreamQuote(domain.symbol,observation,decisionAt)) {
            return { compatible:false, reason:'unverified_quote_evidence', count:observations.length };
        }
        previous = timestamp;
        lastDecisionAt = decisionAt;
    }
    return { compatible:true, reason:null, count:observations.length, evidenceHash:hashEvidence(observations) };
}

export function assessPromotionCompatibility(trial, primary, { quoteObservations = [] } = {}) {
    const marketDomain = { compatible:sameFields(trial,primary,MARKET_FIELDS), reason:null };
    const costModel = { compatible:Boolean(trial?.fundingModel && primary?.fundingModel && sameFields(trial,primary,COST_FIELDS)), reason:null };
    const executionModel = { compatible:primary?.executionSimulator?.mode === PRIMARY
        && sameFields(trial,primary,['executionSimulator']), reason:null };
    const dataQuality = primary?.symbol ? quoteEvidenceQuality(primary,quoteObservations)
        : { compatible:false, reason:'missing_bid_ask_evidence', count:0 };
    marketDomain.reason = marketDomain.compatible ? null : 'market_domain_mismatch';
    costModel.reason = costModel.compatible ? null : 'cost_model_mismatch';
    executionModel.reason = executionModel.compatible ? null : 'execution_model_mismatch';
    const reason = marketDomain.reason || costModel.reason || executionModel.reason || dataQuality.reason;
    return { policy:EXECUTION_COMPATIBILITY_POLICY, compatible:!reason, reason, marketDomain,costModel,executionModel,dataQuality };
}

export function compatiblePromotionDomains(trial, primary) {
    const { marketDomain,costModel,executionModel } = assessPromotionCompatibility(trial,primary);
    return marketDomain.compatible && costModel.compatible && executionModel.compatible;
}

export function primaryDomainMatches(candidate, config) {
    const expected = paperPromotionDomain(candidate, 'primary');
    return Boolean(expected && config?.promotionDomain && config.promotionDomainId === hashEvidence(expected)
        && hashEvidence(config.promotionDomain) === config.promotionDomainId
        && config.timeframe === expected.timeframe && config.maxPositionPct === expected.positionSizing.maxPositionPct
        && config.maxPaperTradeValue === expected.positionSizing.maxTradeValue
        && config.executionStyle === 'taker_market' && config.dcaEnabled === false
        && config.maxOpenPositions === 1 && !config.maxPaperPositionUsd
        && (config.riskPercent ?? 0.01) === 0.01 && (config.maxDollarRiskPerTrade ?? 5) === 5
        && [config.leverage, config.maxLeverage].every(value => value == null || value === 1)
        && config.shortingAllowed !== true
        && config.forcePaper === true && config.paperMode === true
        && config.liveEligible === false && config.liveTradingEnabled === false);
}

export function governedPaperSize(domain, { equity, buyingPower, price, stopLossPct }) {
    const { positionSizing: rules, orderRules } = domain;
    const rawMaxValue = Math.min(equity * rules.maxPositionPct, rules.maxTradeValue);
    const reserve = calculateUsableNotional({ maxPositionValue: rawMaxValue,
        takerFeeBps: domain.feeSchedule.takerBps, spreadBps: rules.reserveSpreadBps,
        slippageBps: rules.reserveSlippageBps, fundingBps: rules.reserveFundingBps });
    const plannedRisk = Math.min(equity * rules.riskPercent, rules.maxDollarRisk);
    const budget = Math.min(reserve.usableNotional, buyingPower * rules.buyingPowerFraction,
        plannedRisk / Math.max(0.002, stopLossPct));
    const steps = 10 ** orderRules.quantityDecimals;
    const qty = buyingPower > orderRules.minimumCashUsd ? Math.floor(Math.max(0, budget / price) * steps) / steps : 0;
    return { qty, maxValue: reserve.usableNotional, rawMaxValue, frictionReserve: reserve.reservedFrictionUsd, equity };
}
