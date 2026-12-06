import crypto from 'node:crypto';
import { ecosystemPaperConfig, ecosystemCandidate, ECOSYSTEM_SYMBOLS, MISSION_SUPPORTED_SYMBOLS } from './TradingEcosystemCatalog.js';
import { TRADING_ECONOMICS_VERSION } from './TradingResearchPolicy.js';

import { paperPromotionDomain } from './PaperPromotionDomain.js';
import { hashEvidence } from './PaperTradeIntegrity.js';

export const MISSION_POLICY_VERSION = 'paper-mission-v1';
export const MISSION_RECHECK_MS = 15 * 60_000;
const MODES = new Set(['trend', 'mean_reversion', 'range_reversion', 'rsi_reversion', 'breakout',
    'volume_momentum', 'volatility_breakout', 'trend_pullback', 'ensemble', 'slow_trend', 'scalping_confluence']);

// Research can propose a recipe, never execution authority. Freeze and validate
// the actual paper recipe before auditing it; no client-supplied config enters here.
export function missionCandidate(input) {
    const candidate = structuredClone(input);
    const dsl = candidate?.compiledStrategy?.dsl;
    const isCatalogCandidate = String(candidate?.id || '').startsWith('ecosystem-');
    const symbolAllowed = isCatalogCandidate
        ? ECOSYSTEM_SYMBOLS.includes(candidate?.symbol)
        : MISSION_SUPPORTED_SYMBOLS.includes(candidate?.symbol);
    if (!symbolAllowed || candidate.researchOnly
        || candidate.ecosystemLane === 'grid' || !dsl || !MODES.has(dsl.entry?.mode)
        || dsl.risk?.shortingAllowed === true || dsl.entry?.direction !== 'long_only' || dsl.execution?.style !== 'taker_market'
        || !['1Min', '5Min', '15Min', '1H', '4H', '1D'].includes(dsl.execution?.timeframe)
        || candidate.economicsVersion !== TRADING_ECONOMICS_VERSION
        || candidate.compiledStrategy.economicsVersion !== TRADING_ECONOMICS_VERSION
        || candidate.compiledStrategy.paperOnly === false) throw new Error('Recipe is outside the supported paper mission universe');
    for (const key of ['stopLossPct', 'takeProfitPct', 'trailingStopPct']) {
        if (!Number.isFinite(dsl.exit?.[key]) || dsl.exit[key] <= 0 || dsl.exit[key] > 0.2) throw new Error(`Invalid ${key}`);
    }
    if (!Number.isFinite(dsl.exit?.maxPositionAgeMs) || dsl.exit.maxPositionAgeMs < 60_000
        || dsl.exit.maxPositionAgeMs > 7 * 86400_000) throw new Error('Missing or unsupported holding limit');
    if (String(candidate.id).startsWith('ecosystem-')) {
        const canonical = ecosystemCandidate(candidate.ecosystemLane, candidate.symbol);
        if (candidate.id !== canonical.id || candidate.key !== canonical.key || candidate.strategyId !== canonical.strategyId
            || JSON.stringify(dsl) !== JSON.stringify(canonical.compiledStrategy.dsl)) throw new Error('Catalog identity does not match its frozen recipe');
    } else {
        candidate.ecosystemLane = 'holding';
        dsl.sizing = { maxPositionPct: 0.025, maxPaperTradeValue: 250 };
        dsl.risk = { ...dsl.risk, shortingAllowed: false };
        const hash = crypto.createHash('sha256').update(JSON.stringify({ policy: MISSION_POLICY_VERSION, dsl })).digest('hex').slice(0, 12);
        candidate.id = `mission-${hash}`;
        candidate.key = `${candidate.symbol}|${candidate.strategyId}|${candidate.id}`;
        candidate.compiledStrategy.id = candidate.id;
    }
    // Also rejects an invalid catalog lane or accidental research-only recipe.
    ecosystemPaperConfig(candidate);
    const domain = paperPromotionDomain(candidate);
    if (candidate.symbol.endsWith('-USD') && !domain) throw new Error('Recipe requires a new trial for its execution domain');
    if (candidate.promotionDomain && (!domain || hashEvidence(candidate.promotionDomain) !== hashEvidence(domain))) {
        throw new Error('Reported trial domain differs from the executable paper domain');
    }
    return { ...candidate, promotionDomain: domain };
}

export function missionConfig(candidate, runId, qualificationId = null) {
    const frozen = missionCandidate(candidate);
    const promotionDomain = paperPromotionDomain(frozen, 'primary');
    return { ...ecosystemPaperConfig(frozen), missionRunId: runId, qualificationId, promotionDomain, dcaEnabled: false,
        promotionDomainId: promotionDomain ? hashEvidence(promotionDomain) : null,
        selectedBy: 'mission_autopilot', missionPolicyVersion: MISSION_POLICY_VERSION };
}

export function assessMissionCandidate({ candidate, forward, historical, data, beeTrial }) {
    const reasons = [];
    if (!data?.ready) reasons.push(data?.reason || 'Native market data is unavailable');
    if (!historical || !Number.isFinite(historical.netPnl)) reasons.push('No current after-cost historical audit');
    if (historical?.frictionPassed !== true) reasons.push('Profit target does not clear the modeled cost buffer');
    if (historical?.observedCloses >= 5 && historical.netPnl <= 0) reasons.push('Historical evaluation loses after costs');
    const riskHistory = forward.riskHistory || forward;
    if (riskHistory.trades >= 5 && riskHistory.netPnl <= 0) reasons.push('Current-version recorded outcomes lose after costs');
    if (riskHistory.netPnl <= -10) reasons.push('Paper experiment loss budget reached ($10)');
    if (beeTrial && forward.incompleteCount !== 0) reasons.push('Primary fill evidence is incomplete');
    if (beeTrial?.compatibility?.executionModel?.reason) reasons.push(beeTrial.compatibility.executionModel.reason);
    if (beeTrial && beeTrial.ready !== true && !reasons.includes(beeTrial.reason)) {
        reasons.push(beeTrial.reason || 'Bee trial has not qualified this version.');
    }
    const supported = forward.trades >= 30 && forward.netPnl > 0 && forward.profitFactor >= 1.2
        && (forward.incompleteCount ?? 0) === 0;
    // A bounded experiment is not a profitable strategy. Ten completed trials
    // without enough promise require research/revision, not perpetual resets.
    if (!supported && riskHistory.trades >= 10 && !(forward.netPnl > 0 && forward.profitFactor >= 1.2)) {
        reasons.push('Exploratory sample exhausted without sufficient after-cost evidence');
    }
    const historicalSupport = historical?.observedCloses >= 5 && historical.netPnl > 0;
    const quoteQualified = beeTrial?.ready===true && beeTrial?.compatibility?.compatible===true
        && Number.isFinite(beeTrial?.quoteTrial?.meanNetReturn);
    const evidenceClass = supported ? 'paper_supported' : quoteQualified ? 'quote_paper_qualified'
        : historicalSupport ? 'historical_candidate' : 'paper_experiment';
    return { candidate, data, forward, historical, beeTrial, eligible: reasons.length === 0, reasons, evidenceClass,
        // Compare net return per unit of exposure, not dollars across horizons.
        rank: [supported ? 4 : quoteQualified ? 3 : historicalSupport ? 2 : 1,
            supported ? forward.meanNetReturn : quoteQualified ? beeTrial.quoteTrial.meanNetReturn
                : historicalSupport ? historical.meanNetReturn : -forward.trades] };
}

export function selectMissionCandidate(rows) {
    return rows.filter(row => row.eligible).sort((a, b) =>
        b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || a.candidate.key.localeCompare(b.candidate.key))[0] || null;
}
