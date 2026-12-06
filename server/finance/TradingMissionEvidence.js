import { auditMarketWindow, holdoutObservations } from './BeeCandidateFunnel.js';
import { ECOSYSTEM_LANES, ECOSYSTEM_SYMBOLS, ecosystemCandidate } from './TradingEcosystemCatalog.js';
import { missionCandidate } from './TradingMissionPolicy.js';
import { selectExecutablePaperCandidate, selectQualifiedOfflinePaperCandidate } from './PaperCandidateSelector.js';
import { completedDecisionBars, assessDecisionDataFreshness, maxDecisionAgeForTimeframe } from './TradingDataFreshness.js';
import { executableStreamQuote } from './TradingExecutionQuote.js';
import { backtestBars } from './CompiledStrategyBacktester.js';
import { ALPACA_CRYPTO_FEES } from './TradingResearchPolicy.js';
import { auditPaperTrades } from './TradeEvidenceScope.js';
import { paperSignalPostmortem } from './BeeStrategyReview.js';
import { paperPromotionDomain } from './PaperPromotionDomain.js';
import { hashEvidence, profitFactorEvidence, readObject, tradeIdentity } from './PaperTradeIntegrity.js';

export function createMissionEvidence({ data, quotes, ledger, reports, beeTrials = null, now = Date.now }) {
    const cache = new Map();
    const quoteBars = new Map();
    let quoteSampling = null;
    function forward(candidate) {
        if (!ledger.db && ledger.initialize) ledger.initialize();
        if (!ledger.db) throw new Error('Authoritative trade ledger is not ready');
        const all = ledger.db.prepare("SELECT * FROM trades WHERE status='closed' ORDER BY exit_time,id").all();
        const scoped = row => row.symbol === candidate.symbol && row.strategy_version === candidate.id && row.strategy === candidate.strategyId;
        const recorded = all.filter(row => row.symbol === candidate.symbol && row.strategy_version === candidate.id);
        const dsl = candidate.compiledStrategy?.dsl;
        const domain = beeTrials ? paperPromotionDomain(candidate, 'primary') : null;
        const domainId = domain ? hashEvidence(domain) : null;
        const trial = beeTrials?.get(candidate.key);
        const rows = dsl ? auditPaperTrades(all).included.filter(row => scoped(row)
            && tradeIdentity(row).parameterHash === hashEvidence(dsl) && tradeIdentity(row).timeframe === dsl.execution?.timeframe
            && (!beeTrials || (domainId && trial?.qualificationId
                && readObject(row.attribution_json).promotionDomainId === domainId
                && readObject(row.attribution_json).qualificationId === trial.qualificationId))) : [];
        if (rows.some(row => !Number.isFinite(row.pnl) || !(row.entry_price > 0) || !(row.qty > 0))) throw new Error('Current-version ledger evidence is malformed');
        if (beeTrials && rows.length) beeTrials.recordPostmortems(rows.slice(-120).map(row=>{
            const provenance=readObject(row.paper_integrity_json);
            const lifecycleReceiptId=provenance.stages?.at(-1)?.id;
            const id=hashEvidence({ source:'primary_paper_fill', tradeId:row.id, lifecycleReceiptId });
            const result=paperSignalPostmortem({id,entryPrice:row.entry_price,exitPrice:row.exit_price,qty:row.qty,
                fees:Number(row.entry_fee)+Number(row.exit_fee),netPnl:row.pnl,reason:row.exit_reason});
            return {...result,provenance:{source:'primary_paper_fill',tradeId:row.id,lifecycleReceiptId,
                candidateKey:candidate.key,qualificationId:trial.qualificationId}};
        }));
        const returns = rows.map(row => row.pnl / (row.entry_price * row.qty));
        const incompleteCount = all.filter(scoped).length - rows.length;
        const recordedPnls = recorded.map(row => {
            const accounting = readObject(row.paper_integrity_json);
            return accounting.pnlReconciliationStatus === 'quarantined_pnl_mismatch' && Number.isFinite(accounting.reportedPnl)
                ? Math.min(row.pnl, accounting.reportedPnl) : row.pnl;
        });
        if (recorded.some(row => !Number.isFinite(row.pnl) || !(row.entry_price > 0) || !(row.qty > 0))) throw new Error('Recorded current-version risk history is malformed');
        const notional = rows.reduce((sum, row) => sum + row.entry_price * row.qty, 0);
        const fees = rows.reduce((sum, row) => sum + Math.max(0, Number(row.entry_fee) || 0) + Math.max(0, Number(row.exit_fee) || 0), 0);
        const feeBps = notional > 0 ? fees / notional * 10_000 : null;
        const slippages = rows.filter(row => row.slippage_pct != null)
            .map(row => Number(row.slippage_pct)).filter(Number.isFinite);
        const modeledRoundTripFeeBps = 2 * ALPACA_CRYPTO_FEES.takerBps;
        return { fillEvidenceIds:rows.map(row=>row.id), trades: rows.length, netPnl: rows.reduce((sum, row) => sum + row.pnl, 0), incompleteCount,
            riskHistory: { trades: recorded.length, netPnl: recordedPnls.reduce((sum, pnl) => sum + pnl, 0),
                comparable: profitFactorEvidence(recordedPnls, { minTrades: 10 }) },
            ...profitFactorEvidence(rows.map(row => row.pnl), { incomplete: incompleteCount > 0 }),
            meanNetReturn: returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0,
            costReconciliation: { observedRoundTripFeeBps: feeBps, modeledRoundTripFeeBps,
                averageAbsoluteEntrySlippageBps: slippages.length
                    ? slippages.reduce((sum, value) => sum + Math.abs(value), 0) / slippages.length * 100 : null,
                warning: rows.length && (feeBps === null || feeBps < modeledRoundTripFeeBps * 0.5)
                    ? 'paper_fee_evidence_below_model' : null } };
    }
    async function market(candidate, refresh = false) {
        const timeframe = candidate.compiledStrategy.dsl.execution.timeframe;
        const key = `${candidate.symbol}|${timeframe}`;
        let snapshot = cache.get(key);
        if (refresh || !snapshot || now() - snapshot.at > 60_000) {
            const [candleResult,quoteResult] = await Promise.allSettled([
                Promise.resolve().then(()=>data.getAlpacaCryptoBars(candidate.symbol,timeframe,2000)),
                Promise.resolve().then(()=>quotes.getCryptoQuote(candidate.symbol))
            ]);
            const raw=candleResult.value || [];
            const quote=quoteResult.value;
            const candleError=candleResult.reason;
            const quoteError=quoteResult.reason?.message;
            const bars = completedDecisionBars(raw, { timeframe, now: now() });
            const native = bars.length >= 200 && bars.every(bar => !bar.isMock && bar.source === 'alpaca_crypto_us');
            const fresh = assessDecisionDataFreshness(bars, { now: now(), maxAgeMs: maxDecisionAgeForTimeframe(timeframe) });
            const executable = executableStreamQuote(candidate.symbol, quote, now());
            const diagnostic=auditMarketWindow({ symbol:candidate.symbol,timeframe,raw,quote,
                candleError,quoteError,at:now() }).metrics;
            snapshot = { at:now(),bars,diagnostic,candleError,data: { native, ready: native && fresh.validForEntry && Boolean(executable),
                reason: !native ? 'Need 200 real completed native-venue candles' : !fresh.validForEntry ? 'Native candles are stale'
                    : !executable ? 'No fresh executable native bid/ask' : null,
                source: 'alpaca_crypto_us', barsFresh:fresh.validForEntry, currentBidAskAvailable:Boolean(executable), timeframe, barCount: bars.length, latestBar: bars.at(-1)?.timestamp,
                quoteError:quoteError ?? null, quoteTimestamp: quote?.timestamp, spreadBps: executable?.spreadBps ?? null } };
            cache.set(key, snapshot);
        }
        return snapshot;
    }
    async function collectQuoteTrialSamples(observeFunnel) {
        if (!beeTrials) return [];
        const candidates=beeTrials.quoteCandidates();
        const observations=new Map();
        const barSamples=new Map();
        return Promise.all(candidates.map(async candidate=>{
            const timeframe=candidate.compiledStrategy.dsl.execution.timeframe;
            const key=candidate.symbol+'|'+timeframe;
            if (!observations.has(candidate.symbol)) {
                observations.set(candidate.symbol,Promise.resolve().then(()=>quotes.getCryptoQuote(candidate.symbol))
                    .then(observation=>({observation}),error=>({observation:null,error:error.message})));
            }
            if (!barSamples.has(key)) {
                const cached=quoteBars.get(key);
                const bars=cached && now()-cached.at<45_000 ? Promise.resolve(cached.bars)
                    : Promise.resolve().then(()=>data.getAlpacaCryptoBars(candidate.symbol,timeframe,250))
                        .then(bars=>{ quoteBars.set(key,{at:now(),bars}); return bars; },()=>[]);
                barSamples.set(key,bars);
            }
            const [raw,quote]=await Promise.all([barSamples.get(key),observations.get(candidate.symbol)]);
            const decisionAt=now();
            const bars=completedDecisionBars(raw,{timeframe,now:decisionAt});
            const metrics=observeFunnel ? auditMarketWindow({symbol:candidate.symbol,timeframe,raw,quote:quote.observation,
                quoteError:quote.error,at:decisionAt}).metrics : null;
            try {
                const trial=beeTrials.recordQuoteSample(candidate,{bars,observation:quote.observation,
                    observationError:quote.error,decisionAt});
                observeFunnel?.({candidate,market:metrics,trial});
                return trial;
            } catch(error) {
                observeFunnel?.({candidate,market:metrics,fault:{code:/SQLITE|database|ENOSPC|EACCES/i.test(error.code+' '+error.message)
                    ? 'PERSISTENCE_FAILURE':'UNKNOWN_ERROR',message:error.message}});
                throw error;
            }
        }));
    }
    return {
        forward,
        async sampleQuoteTrials({observeFunnel}={}) {
            if (quoteSampling) return quoteSampling;
            quoteSampling=collectQuoteTrialSamples(observeFunnel);
            try { return await quoteSampling; }
            finally { quoteSampling=null; }
        },
        proposals() {
            const candidates = [], excluded = [{ source: 'grid', reason: 'Grid remains research-only: idealized fills are not execution evidence.' }];
            const add = (input, source) => {
                if (!input) return;
                try {
                    const candidate = { ...missionCandidate(input), proposalSource: source };
                    if (!candidates.some(row => row.key === candidate.key)) candidates.push(candidate);
                } catch (error) { excluded.push({ source, symbol:input.symbol,strategyId:input.strategyId,
                    diagnosticCandidate:input,reason:error.message }); }
            };
            const external = reports() || {};
            if (Array.isArray(external.hollyStrategies)) {
                for (const pick of external.hollyStrategies) {
                    if (pick?.compiledCandidate) add(pick.compiledCandidate, 'holly_daily_playbook');
                }
            }
            add(selectExecutablePaperCandidate(external.simToLive || {}), 'sim_to_paper_queue');
            add(selectQualifiedOfflinePaperCandidate(external.offline || {}), 'qualified_offline_research');
            for (const candidate of beeTrials?.activeCandidates() || []) add(candidate, candidate.proposalSource || 'bee_trial');
            for (const lane of ECOSYSTEM_LANES.filter(lane => !lane.researchOnly)) {
                for (const symbol of ECOSYSTEM_SYMBOLS) add(ecosystemCandidate(lane.id, symbol), 'ecosystem_catalog');
            }
            return { candidates, excluded };
        },
        async readiness(candidate) {
            const snapshot=await market(candidate,true);
            if(snapshot.candleError) throw snapshot.candleError;
            return snapshot.data;
        },
        async diagnose(candidate,{barSnapshots}={}) {
            const snapshot=await getSnapshot(candidate,barSnapshots);
            const evaluation=snapshot.diagnostic.candleReady ? evaluateHoldout(candidate,snapshot.bars) : {};
            return { market:snapshot.diagnostic, ...evaluation };
        },
        async inspect(candidate, { barSnapshots, observeFunnel } = {}) {
            let paper,snapshot,historical=null,holdout=null;
            try {
                paper=forward(candidate);
                snapshot=await getSnapshot(candidate,barSnapshots);
                if(snapshot.candleError) throw snapshot.candleError;
                if(snapshot.data.native) ({historical,holdout}=evaluateHoldout(candidate,snapshot.bars));
                const trial=beeTrials?.observe(candidate,{data:snapshot.data,bars:snapshot.bars,forward:paper,historical});
                observeFunnel?.({candidate,market:snapshot.diagnostic,historical,holdout,trial,attemptedEnqueue:Boolean(beeTrials)});
                return {data:snapshot.data,forward:paper,historical,beeTrial:trial};
            } catch (error) {
                const fault=error===snapshot?.candleError ? null : {message:error.message,
                    code:/SQLITE|database|readonly|ENOSPC|EACCES|EPERM|disk full|receipt.*save/i.test(error.code+' '+error.message)
                        ? 'PERSISTENCE_FAILURE' : 'UNKNOWN_ERROR'};
                let trial;
                if(observeFunnel && beeTrials) {
                    try { trial=beeTrials.get(candidate.key); } catch { /* The original storage error is retained above. */ }
                }
                observeFunnel?.({candidate,market:snapshot?.diagnostic,historical,holdout,trial,fault,
                    attemptedEnqueue:Boolean(beeTrials)});
                throw error;
            }
        }
    };

    function getSnapshot(candidate,barSnapshots) {
        const key=candidate.symbol+'|'+candidate.compiledStrategy.dsl.execution.timeframe;
        if(barSnapshots && !barSnapshots.has(key)) barSnapshots.set(key,market(candidate,true));
        return barSnapshots?.get(key) ?? market(candidate);
    }
}

function evaluateHoldout(candidate,bars) {
    const split=Math.floor(bars.length*0.7);
    const result=backtestBars({bars,candidate,tradeStartIndex:split,includeTrades:true});
    const trades=result.tradeLedger || [];
    const historical={kind:'historical_70_30_split_not_prospective',source:'alpaca_crypto_us',
        firstBar:bars[0].timestamp,splitBar:bars[split].timestamp,lastBar:bars.at(-1).timestamp,
        netPnl:result.excessPnlVsNoTrade,observedCloses:trades.filter(trade=>trade.exitReason!=='end_of_data').length,
        boundaryLiquidations:trades.filter(trade=>trade.exitReason==='end_of_data').length,
        meanNetReturn:trades.length?trades.reduce((sum,trade)=>sum+trade.netReturn,0)/trades.length:0,
        frictionPassed:result.frictionCheck?.passed===true,friction:result.frictionCheck};
    return {historical,holdout:holdoutObservations(result,candidate)};
}
