import performanceCalculator from './PerformanceCalculator.js';
import { auditPaperTrades } from './TradeEvidenceScope.js';
import { equityDrawdown, hashEvidence, readObject, reconcilePaperPnl } from './PaperTradeIntegrity.js';

const closedScopes = {
    paper_provenance_complete: ['paper_eligibility', 'Passes the full paper evidence predicate'],
    paper_provenance_incomplete: ['paper_eligibility', 'Fails the full paper evidence predicate'],
    broker_provenance_complete: [null, 'Requires independent broker attestation; no supported attestation reader yet'],
    broker_missing: [null, 'Broker field is absent or blank'],
    fill_provenance_complete: ['fill_chain', 'Both fills and the complete parent-linked chain pass structural and arithmetic checks'],
    fill_provenance_incomplete: ['fill_chain', 'The fill chain fails those checks'],
    internally_simulated: [null, 'Consistent explicit paper mode and an internal simulation marker; not completeness'],
    legacy_excluded: [null, 'Closed row has no current-version integrity record'],
    conflicting_mode_rejected: [null, 'Present mode values disagree'],
    duplicate_rejected: [null, 'Order ID repeats in the closed-row audit universe']
};

export function buildPaperIntegrityReport({ rows, pending = null, openPositions = null, localBeeCloses = null, now = Date.now(), windowDays = 30 } = {}) {
    const closed = rows.filter(row => row.status === 'closed');
    const scope = auditPaperTrades(closed);
    const pendingCount = pending === null ? null : new Set(pending.filter(row => row.result === 'pending_approval'
        && row.phases?.execute?.delegated !== true).map(row => row.id).filter(Boolean)).size;
    scope.counts.pending_not_executed = pendingCount;
    const within = row => Date.parse(row.exit_time) >= now - windowDays * 86400_000 && Date.parse(row.exit_time) <= now;
    const recorded = closed.filter(row => within(row) && row.mode === 'paper'
        && typeof row.order_id === 'string' && row.order_id.startsWith('paper_') && Number.isFinite(row.pnl)
        && readObject(row.paper_integrity_json).version !== 1
        && !scope.excluded.some(item => item.id === row.id && item.reasons.some(reason => ['conflicting_mode_rejected', 'duplicate_rejected'].includes(reason))));
    const rolling = scope.included.filter(within);
    const excludedInWindow = closed.filter(within).length > rolling.length;
    const reconciliation = {};
    for (const row of closed) {
        const key = reconcilePaperPnl(row).pnlReconciliationStatus;
        reconciliation[key] = (reconciliation[key] || 0) + 1;
    }
    const semantics = (value, denominator, window, predicate, partition = null) => ({
        value, denominator, window, predicate, partition,
        overlap: partition ? 'exclusive_within_partition_only' : 'may_overlap_other_counts'
    });
    const all = { universe: 'central_closed_rows_retained', count: closed.length };
    const rollingBase = { universe: 'central_closed_rows_in_window', count: closed.filter(within).length };
    const window = { type: 'rolling', days: windowDays, from: new Date(now - windowDays * 86400_000).toISOString(), through: new Date(now).toISOString() };
    const statusSchema = {
        version: 1, countsAreGloballyAdditive: false,
        partitions: { paper_eligibility: ['paper_provenance_complete', 'paper_provenance_incomplete'],
            fill_chain: ['fill_provenance_complete', 'fill_provenance_incomplete'], reconciliation: Object.keys(reconciliation).map(key => `reconciliation:${key}`) },
        counts: {
            ...Object.fromEntries(Object.entries(closedScopes).map(([key, [partition, predicate]]) =>
                [key, semantics(scope.counts[key], all, 'retained_history', predicate, partition)])),
            pending_not_executed: semantics(pendingCount, { universe: 'rsi_cycles_supplied', count: pending === null ? null : new Set(pending.map(r => r.id).filter(Boolean)).size },
                'current_snapshot', 'Unique RSI cycle pending approval with no delegation; never a central trade'),
            quarantined: semantics(scope.excluded.length, all, 'retained_history', 'Alias of paper_provenance_incomplete; do not add'),
            rolling_eligible_closes: semantics(rolling.length, rollingBase, window, 'Passes full predicate and close time falls within window'),
            rolling_eligible_wins: semantics(rolling.filter(row => row.pnl > 0).length, { universe: 'rolling_eligible_closes', count: rolling.length }, window, 'Positive calculated P&L'),
            rolling_eligible_losses: semantics(rolling.filter(row => row.pnl < 0).length, { universe: 'rolling_eligible_closes', count: rolling.length }, window, 'Negative calculated P&L; break-even is neither a win nor a loss'),
            historical_diagnostic_closes: semantics(recorded.length, rollingBase, window, 'Legacy explicit paper row with finite recorded P&L and paper order prefix, with no mode conflict or duplicate; not eligible'),
            open_central_positions: semantics(openPositions, { universe: 'central_open_rows', count: openPositions }, 'current_snapshot', 'Central trade row is open'),
            local_bee_reported_closes: semantics(localBeeCloses, { universe: 'local_bee_cumulative_counters', count: localBeeCloses },
                'local_ledger_snapshot', 'Sum of reported BeeBot counters; no central join or eligibility established'),
            ...Object.fromEntries(Object.entries(reconciliation).map(([key, value]) =>
                [`reconciliation:${key}`, semantics(value, all, 'retained_history', `Calculated accounting status equals ${key}`, 'reconciliation')]))
        }
    };
    return {
        ...performanceCalculator.calculateReport(rolling, null, { incompleteProvenance: excludedInWindow }),
        provenance: scope.counts, excluded: scope.excluded, reconciliation, statusSchema,
        quarantined: scope.excluded.length,
        historicalDiagnostic: { count: recorded.length, recordedPnl: recorded.length ? recorded.reduce((sum, row) => sum + row.pnl, 0) : null,
            ...equityDrawdown(recorded, null) },
        promotion: { eligible: false, status: 'blocked_no_continuous_equity_evidence' },
        notice: 'Performance is descriptive only. Historical records are not independent execution verification.'
    };
}

export function dailyPaperReportMessage(report, { cycle = null, runId }) {
    const c = report.provenance;
    const d = report.historicalDiagnostic;
    const m = report.metrics;
    const unavailable = m.maxDrawdownPct === null;
    const formatUsd = value => Number.isFinite(value) ? `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}` : 'unavailable';
    const description = [
        m.sampleStatus === 'insufficient_sample' ? 'Insufficient sample. Performance is descriptive only; historical provenance is incomplete where rows are excluded.' : report.notice,
        `Eligible closes (${report.statusSchema.counts.rolling_eligible_closes.window.days}d): ${m.totalTrades}. Open central positions: ${report.statusSchema.counts.open_central_positions.value ?? 'unknown'}.`,
        `Retained close labels (overlap; do not add): ${c.paper_provenance_complete} complete, ${c.paper_provenance_incomplete} incomplete, ${c.internally_simulated} internally simulated, ${c.broker_provenance_complete} broker-provenanced, ${c.broker_missing} missing broker.`,
        `Fill chain: ${c.fill_provenance_complete} complete, ${c.fill_provenance_incomplete} incomplete. Legacy excluded: ${c.legacy_excluded}; conflicting mode: ${c.conflicting_mode_rejected}; duplicate: ${c.duplicate_rejected}.`,
        `Pending, not executed: ${c.pending_not_executed ?? 'unknown'}. Latest RSI: ${cycle?.id || 'unavailable'} (${cycle?.result || 'unknown'}).`,
        `Historical ${report.statusSchema.counts.historical_diagnostic_closes.window.days}d diagnostic only: ${d.count} recorded closes, ${formatUsd(d.recordedPnl)} recorded P&L, ${d.count ? formatUsd(d.realizedDrawdownDollars) : 'unavailable'} realized drawdown (dollars).`,
        `P&L reconciliation: ${Object.entries(report.reconciliation).map(([key, count]) => `${key}: ${count}`).join(', ') || 'no closes'}.`,
        report.statusSchema.counts.local_bee_reported_closes.value === null ? '' :
            `BeeBot local records (not central evidence): ${report.statusSchema.counts.local_bee_reported_closes.value}.`,
        `Promotion: ${report.promotion.status}.`
    ].filter(Boolean).join('\n');
    const fields = [
        { name: 'Profit factor', value: m.profitFactor == null ? m.profitFactorStatus : m.profitFactor.toFixed(2), inline: true },
        { name: 'Drawdown availability', value: unavailable ? m.maxDrawdownStatus : `${m.maxDrawdownPct}%`, inline: true }
    ];
    const contentHash = hashEvidence({ description, fields });
    return { description, fields, runId, eventId: `paper-integrity:${runId}`, contentHash };
}
