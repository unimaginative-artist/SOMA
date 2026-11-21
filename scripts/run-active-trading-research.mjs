import fs from 'node:fs/promises';
import path from 'node:path';
import {
    TradingHistoricalDataPipeline,
    DEFAULT_LIQUID_CRYPTO_MARKETS,
    DEFAULT_LIQUID_EQUITY_MARKETS
} from '../server/finance/TradingHistoricalDataPipeline.js';
import evolutionLab, { evaluateWalkForward } from '../server/finance/OfflineStrategyEvolutionLab.js';
import { TradingResearchDirector } from '../server/finance/TradingResearchDirector.js';
import { COMPOSITIONAL_ALPHA_MODES } from '../server/finance/OfflineStrategyEvolutionLab.js';
import experimentRegistry from '../server/finance/TradingExperimentRegistry.js';
import microstructurePipeline from '../server/finance/TradingMicrostructurePipeline.js';
import carryPipeline from '../server/finance/TradingCarryPipeline.js';
import { fingerprintResearchEvaluator, TradingResearchClusterCoordinator } from '../server/finance/TradingResearchCluster.js';
import { diagnoseResearchStagnation, planResearchCycle } from '../server/finance/TradingResearchStagnationPolicy.js';
import { runBeeResearchIntegration } from '../server/trading/BeeResearchIntegration.js';
import shadowPortfolioLab from '../server/finance/ShadowPortfolioLab.js';

const root = process.cwd();
const progressPath = path.join(root, 'data', 'trading', 'research-progress.json');

async function readJson(file, fallback = null) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

// Compact shadow-portfolios.json up front so bloated legacy arrays never slow research cycles
let shadowCompaction = null;
try {
    shadowCompaction = shadowPortfolioLab.compact();
} catch (err) {
    shadowCompaction = { error: err.message };
}

const previous = await readJson(progressPath, {
    schemaVersion: 1, experimentIndex: 0, consecutiveNoQualified: 0, history: []
});
const experimentIndex = Number(previous.experimentIndex || 0) + 1;
const stagnation = Number(previous.consecutiveNoQualified || 0);
const stagnationPlan = diagnoseResearchStagnation({
    consecutiveNoQualified: stagnation,
    rejectionReasons: previous.lastCycle?.rejectionReasons || {}
});
const previousEvolution = await readJson(path.join(root, 'data', 'market-lab', 'offline-evolution-latest.json'));
const previousEquityEvolution = await readJson(path.join(root, 'data', 'market-lab', 'offline-evolution-equities-latest.json'));
const frozenCandidates = Array.from(new Map([
    ...(previousEvolution?.qualifiedCandidates || []),
    ...(previousEvolution?.topCandidates || []),
    ...(previousEquityEvolution?.qualifiedCandidates || []),
    ...(previousEquityEvolution?.topCandidates || [])
].map(row => row?.candidate).filter(Boolean).map(candidate => [candidate.id || candidate.key, candidate])).values());
const previousQualifiedCount = (previousEvolution?.qualifiedCandidates?.length || 0)
    + (previousEquityEvolution?.qualifiedCandidates?.length || 0);
// Never lock into 7-day 'observe' mode when 0 qualified evolution candidates exist to observe!
const researchPlan = planResearchCycle({
    stagnation: stagnationPlan,
    lastExplorationAt: previous.lastExplorationAt || previous.lastCycle?.startedAt,
    candidateCount: previousQualifiedCount > 0 ? frozenCandidates.length : 0
});
const populationSize = stagnationPlan.populationSize;
const generations = stagnationPlan.generations;
const seed = `active-edge-${experimentIndex}-${Date.now()}`;
const startedAt = new Date().toISOString();
const researchTimeframes = ['1H', '4H', '1D'];
let microstructure = null;
try {
    microstructure = await microstructurePipeline.sample(DEFAULT_LIQUID_CRYPTO_MARKETS.map(row => row.symbol));
} catch (error) {
    microstructure = { sampled: 0, error: error.message };
}
const carry = await carryPipeline.refresh(DEFAULT_LIQUID_CRYPTO_MARKETS.map(row => row.symbol));

let dataRefresh = null;
try {
    dataRefresh = await new TradingHistoricalDataPipeline().refreshCoreMarkets({
        timeframes: researchTimeframes
    });
} catch (error) {
    // Verified existing caches remain usable when a provider is temporarily
    // unavailable; provenance checks in the director still fail closed.
    dataRefresh = { success: false, error: error.message };
}

if (!dataRefresh?.success) {
    throw new Error(`Venue-aligned Alpaca data refresh failed: ${dataRefresh?.error || 'unknown error'}`);
}
const equityTimeframes = ['1D', '1H'];
let equityDataRefresh = null;
try {
    equityDataRefresh = await new TradingHistoricalDataPipeline().refreshEquityMarkets({
        markets: DEFAULT_LIQUID_EQUITY_MARKETS,
        timeframes: equityTimeframes
    });
} catch (error) {
    equityDataRefresh = { success: false, error: error.message, results: [] };
}
let evolution;
let equityEvolution = null;
let registration = null;
let researchCluster = null;
let clusterProbe = null;
if (researchPlan.mode === 'observe') {
    evolution = { summary: { mode: 'observation_only', frozenCandidates: frozenCandidates.length,
        newSearchTrials: 0 }, qualifiedCandidates: [], topCandidates: frozenCandidates.map(candidate => ({ candidate })) };
} else {
    const protocol = await experimentRegistry.ensureProtocol({ datasets: dataRefresh.results });
    registration = await experimentRegistry.begin({
        seed,
        plannedTrials: populationSize * generations,
        families: COMPOSITIONAL_ALPHA_MODES,
        protocol,
        metadata: { timeframes: researchTimeframes, venue: 'alpaca_crypto_us' }
    });
    researchCluster = new TradingResearchClusterCoordinator({
        engineFingerprint: fingerprintResearchEvaluator(evaluateWalkForward)
    });
    clusterProbe = await researchCluster.probe();
    try {
        evolution = await evolutionLab.runFromExistingReports({
            populationSize, generations, folds: 4, seed,
            finalHoldoutStartTimestamp: protocol.sealedHoldoutStartTimestamp,
            trialCountOffset: registration.cumulativeEffectiveIndependentTrials - registration.effectiveIndependentTrials,
            experimentRegistration: registration,
            evaluationDispatcher: researchCluster
        });
    } catch (error) {
        await experimentRegistry.complete(registration.id, { error: error.message });
        throw error;
    }
    if (equityDataRefresh?.results?.some(r => r?.validation?.valid)) {
        try {
            equityEvolution = await evolutionLab.runFromExistingReports({
                researchTrack: 'equity',
                populationSize: Math.min(populationSize, 96),
                generations: Math.min(generations, 6),
                folds: 4,
                seed: `${seed}-eq`,
                evaluationDispatcher: researchCluster
            });
        } catch (eqErr) {
            equityEvolution = { summary: { error: eqErr.message }, qualifiedCandidates: [], topCandidates: [] };
        }
    }
}
const candidates = [
    ...(evolution.qualifiedCandidates || []).map(row => row.candidate),
    ...(equityEvolution?.qualifiedCandidates || []).map(row => row.candidate),
    ...(evolution.topCandidates || []).map(row => row.candidate),
    ...(equityEvolution?.topCandidates || []).map(row => row.candidate)
].filter(Boolean);
const unique = Array.from(new Map(candidates.map(candidate => [
    candidate.id || candidate.key || `${candidate.strategyId}:${candidate.symbol}`,
    candidate
])).values());
const research = await new TradingResearchDirector().run({ candidates: unique, limit: 64 });
// Share validated Market Lab tuning and collect separate OKX Bee diagnostics.
// This proxy has no authority over the Alpaca paper executor or promotion.
const beeResearch = await runBeeResearchIntegration();

const rejectionReasons = {};
for (const audit of research.audits || []) {
    for (const reason of audit.validation?.reasons || []) {
        rejectionReasons[reason] = (rejectionReasons[reason] || 0) + 1;
    }
}
const qualified = Number(research.summary?.paperPromotionEligible || 0);
const researchPassed = Number(research.summary?.researchPassed || 0);
const nextConsecutiveNoQualified = (qualified > 0 || researchPassed > 0) ? 0 : stagnation + 1;
const meaningfulOutcome = qualified > 0
    ? `${qualified} candidate(s) earned paper-canary eligibility`
    : researchPassed > 0
        ? `${researchPassed} candidate(s) passed research and entered prospective shadow observation`
        : `No candidate passed after ${nextConsecutiveNoQualified} stagnant run(s); ${stagnationPlan.recommendation}`;
const cycle = {
    experimentIndex, startedAt, completedAt: new Date().toISOString(), seed,
    populationSize, generations, timeframes: researchTimeframes,
    shadowCompaction,
    dataRefresh, equityDataRefresh, microstructure, carry, beeResearch,
    cluster: { probe: clusterProbe, execution: researchCluster?.status() || null },
    stagnation: stagnationPlan,
    researchPlan,
    evolution: evolution.summary,
    equityEvolution: equityEvolution?.summary || null,
    research: research.summary,
    hollyPlaybook: research.hollyPlaybook || null,
    rejectionReasons,
    meaningfulOutcome
};
const progress = {
    schemaVersion: 1,
    experimentIndex,
    consecutiveNoQualified: nextConsecutiveNoQualified,
    lastMeaningfulOutcome: meaningfulOutcome,
    lastExplorationAt: researchPlan.mode === 'explore' ? startedAt
        : previous.lastExplorationAt || previous.lastCycle?.startedAt,
    stagnation: stagnationPlan,
    lastCycle: cycle,
    history: [...(previous.history || []), cycle].slice(-40)
};
if (registration) await experimentRegistry.complete(registration.id, {
    qualified, researchPassed, evolution: evolution.summary, research: research.summary,
    cluster: researchCluster.status()
});
await fs.mkdir(path.dirname(progressPath), { recursive: true });
const temporary = `${progressPath}.${process.pid}.tmp`;
await fs.writeFile(temporary, `${JSON.stringify(progress, null, 2)}\n`, 'utf8');
await fs.rename(temporary, progressPath);
console.log(JSON.stringify({ meaningfulOutcome, shadowCompaction, evolution: evolution.summary, research: research.summary, hollyPlaybook: research.hollyPlaybook }, null, 2));
