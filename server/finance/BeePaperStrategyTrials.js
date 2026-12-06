import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ShadowPortfolioLab } from './ShadowPortfolioLab.js';
import { reviewBeeStrategy, BEE_REVIEW_VERSION } from './BeeStrategyReview.js';
import { observeBeeQuote, summarizeBeeQuoteTrial } from './BeeQuoteStrategyTrial.js';
import { barTimestampMs } from './TradingDataFreshness.js';
import { hashEvidence } from './PaperTradeIntegrity.js';

import { assessPromotionCompatibility, compatiblePromotionDomains, EXECUTION_COMPATIBILITY_POLICY, paperPromotionDomain, primaryDomainMatches } from './PaperPromotionDomain.js';

const ROOT = path.join(process.cwd(), 'data', 'trading');
const MAX_TRIAL_BARS = 24000;
const WARMUP_BARS = 250;
const MAX_TRIALS = 24;
const MIN_TRIAL_CLOSES = 30;
const LABELS = { research: 'researched', bee_trial: 'trial-tested', candle_trial_complete: 'trial-tested', quote_trial:'trial-tested', quote_trial_blocked:'trial-tested', primary_paper_ready: 'paper-qualified',
    primary_paper_running: 'primary paper-active', paper_incumbent: 'primary paper-active', demoted: 'demoted' };
export const paperStageLabel = stage => LABELS[stage] || 'researched';

function hasCurrentHistoricalProof(historical) {
    return historical?.kind === 'historical_70_30_split_not_prospective' && historical.source === 'alpaca_crypto_us'
        && historical.frictionPassed === true && historical.observedCloses >= 5 && Number.isFinite(historical.netPnl)
        && historical.netPnl > 0 && historical.friction?.roundTripCostPct > 0
        && historical.firstBar < historical.splitBar && historical.splitBar < historical.lastBar;
}

function paperLoss(forward) {
    const history = forward?.riskHistory || forward;
    return history?.netPnl <= -10 || (history?.trades >= 5 && history.netPnl <= 0);
}

function trialQualifies(proof) {
    return proof?.prospectiveClosedTrades >= MIN_TRIAL_CLOSES
        && proof.closedTrades === proof.prospectiveClosedTrades && proof.netPnl > 0
        && Number.isFinite(proof.profitFactor) && proof.profitFactor >= 1.2
        && proof.candidateFingerprint && proof.lastEvaluatedBar > proof.prospectiveStartTimestamp
        && proof.returnInterval?.lower95 > 0 && !proof.replayBlockedReason;
}

const PRIMARY_STAGES = ['primary_paper_ready','primary_paper_running','paper_incumbent'];

export function hasCompatibleExecution(record) {
    if (record?.compatibility?.policy !== EXECUTION_COMPATIBILITY_POLICY
        || record.compatibility.compatible !== true || !record.targetPromotionDomain
        || record.primaryDomainId !== hashEvidence(record.targetPromotionDomain)) return false;
    const verified = assessPromotionCompatibility(record.promotionDomain,record.targetPromotionDomain,
        { quoteObservations:record.quoteObservations });
    return verified.compatible && hashEvidence(verified) === hashEvidence(record.compatibility);
}

export function hasDurableQuoteQualification(record) {
    const proof=record?.quoteQualification;
    const trial=record?.quoteTrial;
    if (!proof || !trial || !hasCompatibleExecution(record)
        || record.review?.verdict!=='PASS' || record.review.id!==proof.reviewId
        || record.primaryDomainId!==proof.primaryDomainId || record.recipeHash!==proof.recipeHash
        || record.qualificationId!==hashEvidence(proof)
        || proof.tradeEvidenceHash!==hashEvidence(trial.trades)
        || hashEvidence(trial.quoteObservations)!==hashEvidence(record.quoteObservations)) return false;
    const verified=summarizeBeeQuoteTrial(trial);
    return !verified.blocked && !verified.openPosition && verified.closes>=MIN_TRIAL_CLOSES && verified.netPnl>0
        && verified.profitFactor>=1.2 && verified.returnInterval.lower95>0
        && record.quoteObservations.length===verified.closes*2;
}

export class BeePaperStrategyTrials {
    constructor({ statePath = path.join(ROOT,'bee-strategy-trials.sqlite'),
        lab = new ShadowPortfolioLab({ statePath:path.join(ROOT,'bee-strategy-shadow.json') }), now = Date.now } = {}) {
        this.statePath = statePath;
        this.lab = lab;
        this.now = now;
    }

    _withDb(work) {
        fs.mkdirSync(path.dirname(this.statePath),{recursive:true});
        const db = new DatabaseSync(this.statePath);
        try {
            db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, record TEXT NOT NULL); '
                +'CREATE TABLE IF NOT EXISTS trial_bars (id TEXT NOT NULL, timestamp INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(id,timestamp)); '
                +'CREATE TABLE IF NOT EXISTS paper_postmortems (id TEXT PRIMARY KEY, record TEXT NOT NULL); '
                +'CREATE TABLE IF NOT EXISTS trial_events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, stage TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, evidence TEXT);');
            return work(db);
        } finally { db.close(); }
    }

    get(id) {
        return this._withDb(db=>{
            const row=db.prepare('SELECT record FROM trials WHERE id=?').get(id);
            return row ? JSON.parse(row.record) : null;
        });
    }

    status() {
        return this._withDb(db=>({
            paperOnly:true, executionAllowed:false, liveApproved:false, minimumTrialCloses:MIN_TRIAL_CLOSES,
            quoteTrialPolicy:{ source:'alpaca_crypto_us', sampleIntervalMs:15_000,
                mode:'forward_native_bid_ask', orderSubmission:false, reviewVersion:BEE_REVIEW_VERSION },
            trials:db.prepare('SELECT record FROM trials ORDER BY rowid DESC LIMIT 36').all().map(row=>{
                const {candidate, quoteObservations, quoteTrial, ...report}=JSON.parse(row.record);
                const compatibility = report.compatibility
                    || assessPromotionCompatibility(report.promotionDomain,report.targetPromotionDomain);
                const ready = Boolean(report.ready && hasCompatibleExecution({...report,quoteObservations}));
                const lifecycle = PRIMARY_STAGES.includes(report.stage) && !ready ? 'trial-tested' : paperStageLabel(report.stage);
                return { ...report, compatibility, ready, lifecycle, liveApproved:false,
                    quoteTrial:quoteTrial ? summarizeBeeQuoteTrial(quoteTrial) : null };
            }),
            primaryPostmortems:db.prepare('SELECT record FROM paper_postmortems ORDER BY rowid DESC LIMIT 36').all()
                .map(row=>JSON.parse(row.record)),
            recentTransitions:db.prepare('SELECT seq,id,stage,at,reason,evidence FROM trial_events ORDER BY seq DESC LIMIT 36').all()
                .map(event=>({...event, lifecycle:paperStageLabel(event.stage), evidence:JSON.parse(event.evidence || 'null')})),
        }));
    }

    activeCandidates() {
        return this._withDb(db=>db.prepare("SELECT record FROM trials WHERE json_extract(record, '$.stage') NOT IN ('demoted','candle_trial_complete','quote_trial_blocked') ORDER BY rowid")
            .all().map(row=>JSON.parse(row.record).candidate).filter(Boolean));
    }

    _persist(record, stage, reason, evidence = null) {
        return this._withDb(db=>{
            db.exec('BEGIN IMMEDIATE');
            try {
                const previous = db.prepare('SELECT record FROM trials WHERE id=?').get(record.id);
                const persisted = previous ? JSON.parse(previous.record) : null;
                const at = this.now();
                const next = {...record, stage, reason, lifecycle:paperStageLabel(stage), updatedAt:at, paperOnly:true,
                    liveApproved:false, ready:PRIMARY_STAGES.includes(stage) && hasCompatibleExecution(record) };
                if (persisted?.stage !== stage) {
                    const event = db.prepare('INSERT INTO trial_events(id,stage,at,reason,evidence) VALUES (?,?,?,?,?)')
                        .run(next.id,stage,at,reason,JSON.stringify(evidence));
                    next.transitionId = Number(event.lastInsertRowid);
                }
                db.prepare('INSERT INTO trials VALUES (?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record')
                    .run(next.id,JSON.stringify(next));
                db.exec('COMMIT');
                return next;
            } catch(error) {
                db.exec('ROLLBACK');
                throw error;
            }
        });
    }

    _retainBars(id, bars, lastTimestamp) {
        return this._withDb(db=>{
            db.exec('BEGIN IMMEDIATE');
            try {
                const count = db.prepare('SELECT COUNT(*) AS total FROM trial_bars WHERE id=?').get(id).total;
                const retainedThrough = db.prepare('SELECT MAX(timestamp) AS last FROM trial_bars WHERE id=?').get(id).last;
                const batch = count ? bars.filter(bar=>barTimestampMs(bar)>Math.max(lastTimestamp,retainedThrough)) : bars.slice(-WARMUP_BARS);
                const newBars = batch.filter(bar=>Number.isSafeInteger(barTimestampMs(bar)) && barTimestampMs(bar)>0);
                if (count + newBars.length > MAX_TRIAL_BARS) throw new Error('The forward trial reached its retained bar limit.');
                const add = db.prepare('INSERT OR IGNORE INTO trial_bars VALUES (?,?,?)');
                for (const bar of newBars) add.run(id,barTimestampMs(bar),JSON.stringify(bar));
                const result = db.prepare('SELECT record FROM trial_bars WHERE id=? ORDER BY timestamp').all(id)
                    .map(row=>JSON.parse(row.record));
                db.exec('COMMIT');
                return result;
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        });
    }

    observe(candidate, {bars, data, forward, historical} = {}) {
        const id = candidate.key;
        const dsl = candidate.compiledStrategy?.dsl;
        if (!id || !dsl || candidate.researchOnly || candidate.compiledStrategy.paperOnly === false) {
            throw new Error('Bee trials require a frozen paper recipe.');
        }
        let record = this.get(id);
        const recipeHash = hashEvidence(dsl);
        const domain = paperPromotionDomain(candidate);
        const primaryDomain = paperPromotionDomain(candidate, 'primary');
        const domainId = domain ? hashEvidence(domain) : null;
        if (record?.stage==='demoted') return record;
        const compatibility = assessPromotionCompatibility(domain,primaryDomain);
        if (record && PRIMARY_STAGES.includes(record.stage)) {
            if (!hasCompatibleExecution(record)) return this._rejectLegacyPrimary(record,primaryDomain);
            if (record.version !== candidate.id || record.recipeHash !== recipeHash
                || record.primaryDomainId !== hashEvidence(primaryDomain ?? null)) {
                return this._persist(record,'demoted','The exact recipe or quote execution domain changed.');
            }
            record = this.reviewPrimary(candidate,forward);
            if (record.stage==='demoted') return record;
            if (!data?.ready || data.currentBidAskAvailable !== true || forward?.incompleteCount !== 0) {
                return {...record,ready:false,reason:'Waiting for fresh native quotes and complete fill evidence.'};
            }
            if (record.stage==='primary_paper_running' && forward.trades>=30 && forward.netPnl>0
                && forward.profitFactor>=1.2) {
                return this._persist(record,'paper_incumbent','The exact recipe cleared the primary paper evidence check.',forward);
            }
            return this._quoteTrialView(record);
        }
        if (!domain || hashEvidence(candidate.promotionDomain ?? null) !== hashEvidence(domain)) {
            return record ? this._persist(record,'demoted','The candidate execution domain is unsupported or changed.')
                : { id, stage:'research', lifecycle:'researched', ready:false, compatibility, reason:'This execution domain needs its own trial.' };
        }
        if (record && (record.promotionDomainId !== domainId || hashEvidence(record.promotionDomain ?? null) !== domainId
            || record.primaryDomainId !== hashEvidence(primaryDomain)
            || record.recipeHash!==recipeHash || record.economicsVersion!==candidate.economicsVersion)) {
            return this._persist(record,'demoted','The recipe or cost model changed under the original version.');
        }
        if (record && forward?.incompleteCount > 0) return this._persist(record,'demoted','Primary fill evidence is incomplete.',forward);
        if (record && paperLoss(forward)) return this._persist(record,'demoted','Recorded primary paper outcomes breached the loss policy.',forward);
        if (record?.stage === 'candle_trial_complete' && record.review?.version !== BEE_REVIEW_VERSION
            && data?.native && (data.barsFresh ?? data.ready) && Array.isArray(bars) && hasCurrentHistoricalProof(historical)) {
            return this._reviewCandles(record,candidate,bars,historical);
        }
        if (['candle_trial_complete','quote_trial','quote_trial_blocked'].includes(record?.stage)) return this._quoteTrialView(record);
        if (!data?.native || !(data.barsFresh ?? data.ready) || data.source!==domain.dataSource || data.timeframe!==domain.timeframe ||
            !Array.isArray(bars) || bars.length<200 || bars.some(bar=>bar.isMock || bar.source!==data.source)) {
            return { compatibility,...record, id, stage:record?.stage || 'research', ready:false, reason:'Waiting for fresh native data.' };
        }
        const ordered = [...bars].sort((a,b)=>barTimestampMs(a)-barTimestampMs(b));
        const barSnapshotId = hashEvidence({ source:domain.dataSource, timeframe:domain.timeframe, bars:ordered });
        if (forward?.incompleteCount !== 0) return {id,stage:'research',ready:false,compatibility,reason:'Primary fill evidence is incomplete.'};
        if (!record) {
            if (!hasCurrentHistoricalProof(historical)) return {id,stage:'research',ready:false,compatibility,
                reason:'Historical screen has not shown a sufficient after-cost sample.'};
            const alias = this._withDb(db=>db.prepare("SELECT id FROM trials WHERE json_extract(record, '$.recipeHash')=? "
                +"AND json_extract(record, '$.promotionDomainId')=? LIMIT 1").get(recipeHash,domainId));
            if (alias) return {id,stage:'research',ready:false,compatibility,reason:'This exact recipe and domain already have a trial under another name.'};
            const active = this._withDb(db=>db.prepare("SELECT COUNT(*) as count FROM trials WHERE json_extract(record, '$.stage') NOT IN ('demoted','candle_trial_complete','quote_trial_blocked')").get().count);
            if (active>=MAX_TRIALS) return {id,stage:'research',ready:false,compatibility,reason:'The Bee trial pool is full.'};
            const evaluationWindow = { firstBar:historical.firstBar, holdoutStart:historical.splitBar,
                lastBar:historical.lastBar, enrollmentBar:barTimestampMs(ordered.at(-1)), enrolledAt:this.now(), barSnapshotId };
            const evaluationId = hashEvidence({ candidateKey:id, recipeHash, domainId, evaluationWindow });
            record = this._persist({id,promotionDomain:domain,targetPromotionDomain:primaryDomain,compatibility,
                promotionDomainId:domainId,primaryDomainId:hashEvidence(primaryDomain),
                evaluationId,evaluationWindow,symbol:candidate.symbol,strategyId:candidate.strategyId,version:candidate.id,
                recipeHash,economicsVersion:candidate.economicsVersion,startedAt:this.now(),lastBar:null,candidate:structuredClone(candidate)},
            'bee_trial','Historical screen accepted the exact recipe for prospective testing.',{ historical,evaluationId,domainId,evaluationWindow,compatibility });
        }
        if (record.lastBar && !this.lab.status(id)) {
            return this._persist(record,'demoted','The stored forward evidence is unavailable; this version cannot restart its sample.');
        }
        const frozen = {...candidate,id};
        const previousTimestamp = Number(record.lastBar || 0);
        const firstTimestamp = barTimestampMs(ordered[0]);
        if (previousTimestamp && firstTimestamp>previousTimestamp) {
            return this._persist(record,'demoted','The native bar window skipped past the last observed trial bar.');
        }
        let retained;
        try { retained = this._retainBars(id,ordered,previousTimestamp); }
        catch (error) {
            if (!/retained bar limit/.test(error.message)) throw error;
            return this._persist(record,'demoted',error.message);
        }
        const proof = this.lab.replayCandidate(frozen,retained);
        if (!proof) throw new Error('The Bee trial could not reopen its shadow portfolio.');
        const {id:shadowId,prospectiveClosedTrades,netPnl,profitFactor,returnInterval,replayBlockedReason,lastEvaluatedBar} = proof;
        record = {...record, lastBar:lastEvaluatedBar, lastBarSnapshotId:barSnapshotId,
            shadow:{id:shadowId,prospectiveClosedTrades,netPnl,profitFactor,returnInterval,replayBlockedReason, observations:proof.observations, lastEvaluatedBar}};
        if (replayBlockedReason) return this._persist(record,'demoted','Bee trial evidence is incomplete: '+replayBlockedReason,proof);
        if (prospectiveClosedTrades>=5 && netPnl<=-10) return this._persist(record,'demoted','The Bee trial exhausted its simulated loss budget.',proof);
        if (record.stage==='bee_trial' && trialQualifies(proof) && hasCurrentHistoricalProof(historical)) {
            const candleEvidence = { evaluationId:record.evaluationId, trialDomainId:domainId, primaryDomainId:record.primaryDomainId,
                barSnapshotId, evaluationWindow:record.evaluationWindow, compatibility,
                retainedBarHash:hashEvidence(retained), historical, proof };
            const completed=this._persist({...record,candleEvidenceId:hashEvidence(candleEvidence)},'candle_trial_complete',
                compatibility.reason,candleEvidence);
            return this._reviewCandles(completed,candidate,ordered,historical);
        }
        return this._persist(record,record.stage,record.reason);
    }

    _quoteTrialView(record) {
        const { quoteTrial, ...report }=record;
        const quoteTrialReview=quoteTrial && report.targetPromotionDomain
            ? assessPromotionCompatibility(report.targetPromotionDomain,report.targetPromotionDomain,
                {quoteObservations:quoteTrial.quoteObservations}) : null;
        return {...report, quoteTrial:quoteTrial ? {...summarizeBeeQuoteTrial(quoteTrial),compatibility:quoteTrialReview} : null};
    }

    _reviewCandles(record,candidate,bars,historical) {
        const review=reviewBeeStrategy(candidate,bars,{holdoutStart:historical.splitBar});
        return this._quoteTrialView(this._persist({...record,review},'candle_trial_complete',
            'execution_model_mismatch'));
    }

    quoteCandidates(limit=4) {
        return this._withDb(db=>db.prepare("SELECT record FROM trials WHERE json_extract(record,'$.stage') IN ('candle_trial_complete','quote_trial') "
            +"AND json_extract(record,'$.review.verdict')='PASS' AND json_extract(record,'$.review.version')=? "
            +"ORDER BY COALESCE(json_extract(record,'$.quoteTrial.lastPolledAt'),0), rowid LIMIT ?").all(BEE_REVIEW_VERSION,limit)
            .map(row=>JSON.parse(row.record).candidate));
    }

    recordQuoteSample(candidate,sample) {
        const record=this.get(candidate.key);
        if (!record || !['quote_trial','candle_trial_complete'].includes(record.stage) || record.review?.verdict!=='PASS'
            || record.review?.version!==BEE_REVIEW_VERSION || record.recipeHash!==hashEvidence(candidate.compiledStrategy.dsl)) return null;
        const targetPromotionDomain=paperPromotionDomain(candidate,'primary');
        if (record.primaryDomainId!==hashEvidence(targetPromotionDomain ?? null)) return null;
        const quoteTrial=observeBeeQuote(record,sample);
        quoteTrial.lastPolledAt=sample.decisionAt;
        const evidence=summarizeBeeQuoteTrial(quoteTrial);
        const next={...record,quoteTrial};
        if (quoteTrial.blocked || (evidence.closes>=5 && evidence.netPnl<=-10)) {
            return this._quoteTrialView(this._persist(next,'quote_trial_blocked',quoteTrial.blocked || 'quote_trial_loss_budget',evidence));
        }
        if (evidence.closes>=MIN_TRIAL_CLOSES && evidence.netPnl>0 && evidence.profitFactor>=1.2
            && evidence.returnInterval.lower95>0 && !quoteTrial.position) {
            const quoteObservations=quoteTrial.quoteObservations;
            const compatibility=assessPromotionCompatibility(targetPromotionDomain,targetPromotionDomain,{quoteObservations});
            if (compatibility.compatible && quoteObservations.length===evidence.closes*2) {
                const receipt={ symbol:record.symbol, recipeHash:record.recipeHash, evaluationId:record.evaluationId,
                    candleEvidenceId:record.candleEvidenceId,
                    quoteEvaluationId:hashEvidence({candleEvaluationId:record.evaluationId,startedAt:quoteTrial.startedAt,domain:record.primaryDomainId}), reviewId:record.review.id, primaryDomainId:record.primaryDomainId,
                    compatibility, evidence, tradeEvidenceHash:hashEvidence(quoteTrial.trades) };
                return this._quoteTrialView(this._persist({...next,promotionDomain:targetPromotionDomain,targetPromotionDomain,
                    promotionDomainId:record.primaryDomainId,qualificationId:hashEvidence(receipt),quoteQualification:receipt,quoteObservations,compatibility},
                    'primary_paper_ready','Forward native quote trial qualified after costs.',receipt));
            }
        }
        const started=quoteTrial.acceptedQuotes>0;
        return this._quoteTrialView(this._persist(next,started ? 'quote_trial' : record.stage,
            started ? 'Collecting forward native quote evidence.' : 'execution_model_mismatch',evidence));
    }

    recordPostmortems(records) {
        if (!records.length) return;
        this._withDb(db=>{
            const insert=db.prepare('INSERT OR IGNORE INTO paper_postmortems VALUES (?,?)');
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const item of records) insert.run(item.id,JSON.stringify(item));
                db.exec('COMMIT');
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        });
    }

    researchFeedback() {
        const report=this.status();
        const items=[...report.primaryPostmortems,
            ...report.trials.flatMap(trial=>(trial.quoteTrial?.failurePostmortems || [])
                .map(item=>({...item,provenance:{source:'bee_quote_trial',candidateKey:trial.id,evaluationId:trial.evaluationId}})))];
        const groups=new Map();
        for (const item of items.filter(item=>item.netPnl<=0)) {
            const key=item.diagnosis;
            const group=groups.get(key) || { diagnosis:key, hypothesis:item.nextHypothesis, evidenceIds:[], candidateKeys:[] };
            if (!group.evidenceIds.includes(item.id)) group.evidenceIds.push(item.id);
            if (!group.candidateKeys.includes(item.provenance.candidateKey)) group.candidateKeys.push(item.provenance.candidateKey);
            groups.set(key,group);
        }
        return { scope:'hypotheses_for_fresh_holdout', sampledPostmortems:items.length,
            hypotheses:[...groups.values()].sort((a,b)=>b.evidenceIds.length-a.evidenceIds.length) };
    }

    _rejectLegacyPrimary(record,primaryDomain) {
        const compatibility = assessPromotionCompatibility(record.promotionDomain,primaryDomain);
        return this._persist({...record,compatibility,targetPromotionDomain:primaryDomain},'demoted',
            compatibility.executionModel.reason || compatibility.reason || 'execution_compatibility_evidence_missing',
            { compatibility, previousQualificationId:record.qualificationId ?? null });
    }

    reviewPrimary(candidate, forward) {
        const record = this.get(candidate.key);
        if (record && PRIMARY_STAGES.includes(record.stage) && !hasCompatibleExecution(record)) {
            return this._rejectLegacyPrimary(record,paperPromotionDomain(candidate,'primary'));
        }
        if (record && record.stage!=='demoted' && forward?.incompleteCount > 0) {
            return this._persist(record,'demoted','Primary fill evidence is incomplete.',forward);
        }
        if (record && record.stage!=='demoted' && paperLoss(forward)) {
            return this._persist(record,'demoted','Recorded primary paper outcomes breached the loss policy.',forward);
        }
        return record;
    }

    acknowledgePrimary(candidate, session) {
        const record = this.get(candidate.key);
        if (record && !hasCompatibleExecution(record)) {
            if (PRIMARY_STAGES.includes(record.stage)) this._rejectLegacyPrimary(record,paperPromotionDomain(candidate,'primary'));
            const mismatch = assessPromotionCompatibility(record.promotionDomain,paperPromotionDomain(candidate,'primary'));
            throw new Error(mismatch.executionModel.reason || mismatch.reason || 'execution_compatibility_evidence_missing');
        }
        if (!record || !PRIMARY_STAGES.includes(record.stage)
            || record.version!==candidate.id || record.recipeHash!==hashEvidence(candidate.compiledStrategy.dsl)
            || !record.qualificationId || !record.evaluationId
            || !compatiblePromotionDomains(record.promotionDomain, session?.config?.promotionDomain)
            || !primaryDomainMatches(candidate, session.config) || record.primaryDomainId!==session.config.promotionDomainId
            || session.config.qualificationId!==record.qualificationId
            || session?.paperMode!==true || !session.isRunning || session.symbol!==record.symbol
            || session.config?.strategyVersion!==record.version || !session.config.missionRunId || session.config.entriesPaused) {
            throw new Error('Primary paper engine did not acknowledge the eligible exact-version procedure.');
        }
        if (record.stage!=='primary_paper_ready') return record;
        return this._persist(record,'primary_paper_running','Primary paper executor acknowledged the same frozen recipe.',
            {symbol:session.symbol,version:session.config.strategyVersion,missionRunId:session.config.missionRunId,promotionDomainId:record.primaryDomainId,
                evaluationId:record.evaluationId,qualificationId:record.qualificationId,paper:true});
    }
}

export const beePaperStrategyTrials = new BeePaperStrategyTrials();
