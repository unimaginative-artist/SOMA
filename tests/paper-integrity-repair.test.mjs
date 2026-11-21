import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TradeLogger } from '../server/finance/TradeLogger.js';
import { PaperExecutionSimulator } from '../server/finance/PaperExecutionSimulator.js';
import { auditPaperTrades, classifyPaperTrade } from '../server/finance/TradeEvidenceScope.js';
import { equityDrawdown, hashEvidence, profitFactorEvidence, reconcilePaperPnl, tradeIdentity } from '../server/finance/PaperTradeIntegrity.js';
import { evaluationBinding } from '../server/finance/TradingEvaluationBinding.js';
import { buildPaperIntegrityReport, dailyPaperReportMessage } from '../server/finance/PaperIntegrityReport.js';
import { evaluatePromotionLadder } from '../server/finance/PromotionLadder.js';
import { NotificationService } from '../server/services/NotificationService.js';
import { TradingNotificationDigest } from '../server/services/TradingNotificationDigest.js';

function fixture(t) {
    const prefix = path.join(os.tmpdir(), 'soma-paper-integrity-');
    const root = fs.mkdtempSync(prefix);
    const logger = new TradeLogger(path.join(root, 'test.db'), { recordEvidence: false });
    logger.initialize();
    t.after(() => {
        logger.close();
        assert.ok(path.resolve(root).startsWith(prefix));
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { logger, root };
}

const identity = { strategyId: 'vortex', strategyVersion: 'c1', symbol: 'AVAX-USD', timeframe: '4H', signalSource: 'compiled_strategy',
    parameterHash: hashEvidence({ example: true }), ruleVersion: 'c1', runId: 'fixture-run' };
const simulator = new PaperExecutionSimulator({ rejectProbability: 0 });

function record(logger, { pnl, missing = [], exitFill = true } = {}) {
    const attribution = { ...identity, executionMode: 'paper' };
    for (const key of missing) delete attribution[key];
    const fill = simulator.simulateFill({ symbol: identity.symbol, side: 'buy', qty: 2, referencePrice: 100, allowPartialFill: false });
    const id = logger.logTradeEntry({ orderId: fill.orderId, symbol: identity.symbol, side: 'buy', qty: 2,
        strategy: identity.strategyId, attribution, filledPrice: fill.filledPrice, entryPrice: fill.filledPrice,
        entryFee: fill.fee, mode: 'paper', broker: 'autonomous_paper', paperFill: fill,
        paperAdmission: { source: 'RiskGateway', admitted: true, checkedAt: new Date().toISOString(), signal: 'BUY' } });
    const exit = simulator.simulateFill({ symbol: identity.symbol, side: 'sell', qty: 2, referencePrice: 103, allowPartialFill: false });
    assert.equal(logger.logTradeExit(id, { exitPrice: exit.filledPrice, exitFee: exit.fee, pnl,
        ...(exitFill ? { paperFill: exit } : {}) }), true);
    return logger.db.prepare('SELECT * FROM trades WHERE id = ?').get(id);
}

test('new internal paper fill chain and independently calculated P&L qualify without a broker attestation', t => {
    const { logger } = fixture(t);
    const row = record(logger);
    const result = classifyPaperTrade(row);
    assert.equal(result.eligible, true, JSON.stringify(result));
    assert.ok(result.statuses.includes('internally_simulated'));
    assert.ok(result.statuses.includes('fill_provenance_complete'));
    assert.ok(!result.statuses.includes('broker_provenance_complete'));
    const saved = JSON.parse(row.paper_integrity_json);
    assert.equal(saved.stages.length, 11);
    assert.equal(saved.stages.at(-1).status, 'included');
    assert.equal(saved.reportedPnl, null);
    assert.equal(saved.calculatedPnl, row.pnl);
    assert.equal(row.pnl, (row.exit_price - row.filled_price) * row.qty - row.entry_fee - row.exit_fee);
    assert.equal(classifyPaperTrade({ ...row, mode: 'live' }).eligible, false);
    assert.ok(classifyPaperTrade({ ...row, mode: 'live' }).reasons.includes('conflicting_mode_rejected'));
    assert.ok(classifyPaperTrade({ ...row, broker: null }).statuses.includes('broker_missing'));
    assert.equal(classifyPaperTrade({ ...row, broker: null }).eligible, false);
    assert.equal(classifyPaperTrade({ ...row, mode: null }).eligible, false);
    assert.equal(classifyPaperTrade({ mode: 'live', strategy: 'ordinary', status: 'closed' }).eligible, false);
    assert.ok(classifyPaperTrade({ status: 'pending_approval' }).statuses.includes('pending_not_executed'));
    assert.equal(auditPaperTrades([row, { ...row, id: 999 }]).counts.duplicate_rejected, 2);
});

test('mismatched P&L, missing fill, missing version and missing timeframe fail closed', t => {
    const { logger } = fixture(t);
    const row = record(logger, { pnl: 999 });
    const accounting = reconcilePaperPnl(row);
    assert.equal(accounting.reportedPnl, 999);
    assert.equal(accounting.calculatedPnl, row.pnl);
    assert.equal(accounting.pnlReconciliationStatus, 'quarantined_pnl_mismatch');
    assert.equal(classifyPaperTrade(row).eligible, false);
    assert.equal(classifyPaperTrade(record(logger, { exitFill: false })).eligible, false);
    for (const key of ['strategyVersion', 'timeframe']) {
        const missing = record(logger, { missing: [key] });
        assert.equal(tradeIdentity(missing)[key], 'unknown');
        assert.ok(classifyPaperTrade(missing).reasons.includes('incomplete_strategy_attribution'));
    }
    const legacy = { ...row, paper_integrity_json: null, entry_fee: 0, exit_fee: 0,
        pnl: (row.exit_price - row.filled_price) * row.qty };
    assert.equal(reconcilePaperPnl(legacy).pnlReconciliationStatus, 'historical_fee_provenance_missing');
    assert.equal(classifyPaperTrade(legacy).eligible, false);
});

test('profit factor does not emit misleading numbers', () => {
    for (const [values, status] of [
        [[], 'insufficient_sample'], [[1], 'undefined_no_losses'], [[-1], 'zero_gross_profit'],
        [[0], 'undefined_zero_gross_profit_and_loss'], [[3, -1e-10], 'undefined_near_zero_gross_loss'],
        [[3, -1], 'insufficient_sample'], [[NaN], 'invalid_data']
    ]) {
        const r = profitFactorEvidence(values);
        assert.equal(r.profitFactor, null);
        assert.equal(r.profitFactorStatus, status);
    }
    assert.equal(profitFactorEvidence([3, -1], { incomplete: true }).profitFactorStatus, 'incomplete_provenance');
});

test('two historical closes yield $4.36 realized drawdown but no percent or reassuring verdict', () => {
    const rows = [-4.361172901664461, 0.2766531311578159].map((pnl, i) => ({
        id: i + 1, order_id: `paper_${i}`, exit_time: `2026-11-09T1${i}:00:00.000Z`, mode: 'paper', status: 'closed', pnl
    }));
    const d = equityDrawdown(rows, [{ equity: 100354.91 }, { equity: 20000 }]);
    assert.equal(d.maxDrawdownPct, null);
    assert.equal(d.maxDrawdownStatus, 'unavailable_missing_equity_baseline');
    assert.ok(Math.abs(d.realizedDrawdownDollars + 4.36) < 0.01);
    const report = buildPaperIntegrityReport({ rows, now: Date.parse('2026-11-14T19:00:00Z') });
    assert.equal(report.metrics.totalTrades, 0);
    assert.equal(report.historicalDiagnostic.count, 2);
    assert.equal(report.statusSchema.countsAreGloballyAdditive, false);
    assert.equal(report.statusSchema.counts.internally_simulated.denominator.count, 2);
    assert.equal(report.statusSchema.counts.internally_simulated.overlap, 'may_overlap_other_counts');
    assert.equal(report.statusSchema.counts.paper_provenance_incomplete.partition, 'paper_eligibility');
    assert.equal(report.statusSchema.counts.pending_not_executed.value, null);
    const discord = dailyPaperReportMessage(report, { runId: 'fixture' });
    assert.match(discord.description, /Insufficient sample/);
    assert.match(discord.description, /-\$4.36/);
    assert.doesNotMatch(JSON.stringify(discord), /0\.0%|Low drawdown|✅/);
});

test('promotion rejects mismatched candidate, negative holdout and negative lifetime even with valid-looking metrics', () => {
    const expectedBinding = { ...identity, datasetId: 'holdout', datasetVersion: 'v5', startAt: '2026-01-01',
        endAt: '2026-02-01', codeRevision: '143abcf', executionCosts: { model: 'fixture', feeBps: 25, spreadBps: 10, slippageBps: 3 } };
    const score = (change = {}, lifetimeEligiblePnl = 60, pnl = 42) => evaluatePromotionLadder({
        activeStrategy: { ...identity, score: 0.8 }, testingDays: 30, worstTradePct: 4,
        stats: { totalTrades: 130, winRate: 65, profitFactor: 1.6, profitFactorStatus: 'comparable', totalPnl: 35 },
        latestTraining: { status: 'completed', best: { pnl, trades: 35, scope: 'out_of_sample', binding: { ...expectedBinding, ...change } } },
        integrity: { expectedBinding, drawdownStatus: 'continuous_equity', incompleteCount: 0, attributionComplete: true, lifetimeEligiblePnl }
    });
    assert.equal(score().liveEligible, true, 'positive control is eligibility only, never an execution action');
    assert.ok(score({ strategyVersion: 'wrong' }).nextBlockedBy.some(g => g.id === 'outOfSample'));
    assert.ok(score({}, -90).nextBlockedBy.some(g => g.id === 'accounting'));
    assert.equal(score({}, 60, -10).liveEligible, false);
    assert.equal(score({ datasetVersion: 'wrong' }).liveEligible, false);
    assert.equal(evaluatePromotionLadder({}).liveEligible, false);
});

test('evaluation records change with parameters and dataset; cash flows do not look like equity losses', () => {
    const candidate = { ...identity, compiledStrategy: { id: identity.strategyVersion, dsl: { execution: { timeframe: '4H' }, entry: { fastWindow: 4 } } } };
    const bars = [1, 2].map((n, i) => ({ timestamp: Date.UTC(2026, 0, n), close: 100 + i }));
    const bind = (candidate, bars) => evaluationBinding({ candidate, bars, datasetId: 'sealed', runId: 'trial' });
    const baseline = bind(candidate, bars);
    const changed = structuredClone(candidate);
    changed.compiledStrategy.dsl.entry.fastWindow = 6;
    assert.notEqual(bind(changed, bars).parameterHash, baseline.parameterHash);
    assert.notEqual(bind(candidate, [...bars.slice(0, 1), { ...bars[1], close: 9 }]).datasetVersion, baseline.datasetVersion);
    const accountId = 'paper-acct';
    const drawdown = equityDrawdown([{ accountId, exit_time: '2026-01-03', pnl: -5 }], {
        accountId, startingEquity: 100, at: '2026-01-01', continuityProven: true, cashFlowsComplete: true, marksComplete: true,
        cashFlows: [{ accountId, at: '2026-01-02', amount: -50 }], marks: []
    });
    assert.ok(Math.abs(drawdown.maxDrawdownPct - 10) < 1e-8);
    assert.equal(drawdown.realizedDrawdownDollars, -5);
    assert.equal(drawdown.displayWarning, true, 'a continuous but tiny sample still cannot reassure');
});

test('concurrent report retries and retries after restart cannot send twice', async t => {
    const { root } = fixture(t);
    const digest = () => new TradingNotificationDigest({ statePath: path.join(root, 'digest.json') });
    const settingsPath = path.join(root, 'settings.json');
    const identity = { eventId: 'event-1', runId: 'run-1', contentHash: hashEvidence('report') };
    let sends = 0;
    const make = () => new NotificationService({ settingsPath, digest: digest(),
        gate: { evaluate: ({ message }) => ({ allowed: true, text: message, receipt: {} }), revokeUndeliveredReceipt() {} },
        broker: { async publish(_topic, { payload }) { sends++; assert.deepEqual(payload.eventIdentity, identity);
            await Promise.resolve(); payload.deliveryReceipt = { messageId: 'reply' }; } } });
    const send = service => service.sendAlert('Audit', 'Report', { eventType: 'trading_daily', eventIdentity: identity });
    const results = await Promise.all([send(make()), send(make())]);
    assert.equal(results.filter(r => r.sent).length, 1);
    assert.equal((await send(make())).suppressed, true);
    assert.equal((await make().sendAlert('Audit', 'Report', { eventType: 'trading_daily',
        eventIdentity: { ...identity, eventId: 'other-date', runId: 'different-run' } })).suppressed, true);
    assert.equal(sends, 1);
});
