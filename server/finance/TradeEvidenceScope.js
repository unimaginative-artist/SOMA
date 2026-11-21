import { checkPaperChain, completeIdentity, PAPER_PRODUCERS, profitFactorEvidence, readObject, reconcilePaperPnl, tradeIdentity } from './PaperTradeIntegrity.js';

export const PROVENANCE_STATUSES = [
    'paper_provenance_complete', 'paper_provenance_incomplete', 'broker_provenance_complete', 'broker_missing',
    'fill_provenance_complete', 'fill_provenance_incomplete', 'internally_simulated', 'legacy_excluded',
    'conflicting_mode_rejected', 'duplicate_rejected', 'pending_not_executed'
];

export function isBeeStrategy(trade = {}) {
    const strategy = String(trade.strategy || '').toLowerCase();
    return strategy.startsWith('beebots_') || strategy.startsWith('beebot_');
}

export function classifyPaperTrade(trade = {}, { includeBeeBots = true, duplicate = false } = {}) {
    const evidence = readObject(trade.paper_integrity_json);
    const attribution = readObject(trade.attribution_json);
    const nested = readObject(trade.signal_scores_json)?.attribution || {};
    const modes = [trade.mode, attribution.mode, attribution.executionMode, attribution.signalMode, nested.mode, nested.executionMode, evidence.mode]
        .filter(x => x != null && x !== '').map(x => String(x).trim().toLowerCase());
    const conflicting = new Set(modes).size > 1;
    const paper = trade.mode === 'paper' && modes.every(mode => mode === 'paper');
    const simulated = paper && (String(trade.order_id || '').startsWith('paper_') || evidence.source === 'internal_paper_simulator'
        || attribution.source === 'soma_beebots' && attribution.mode === 'paper');
    const fillComplete = paper && trade.paper_fee_storage_invalid !== true && evidence.version === 1 && evidence.mode === 'paper'
        && checkPaperChain(trade, evidence.stages, { allowQuarantined: true });
    const accounting = reconcilePaperPnl(trade);
    const reasons = [];
    const statuses = [];
    const pending = /^(?:proposal|proposed|pending|pending_approval|pending_execution|admission_deferred|not_executed)$/.test(trade.status || '');
    if (pending) { statuses.push('pending_not_executed'); reasons.push('pending_not_executed'); }
    else if (trade.status !== 'closed') reasons.push('not_closed');
    if (conflicting) { statuses.push('conflicting_mode_rejected'); reasons.push('conflicting_mode_rejected'); }
    if (!paper) reasons.push(modes.some(mode => mode !== 'paper') ? 'non_paper_mode' : 'missing_explicit_paper_mode');
    if (attribution.mode !== 'paper' && attribution.executionMode !== 'paper') reasons.push('missing_paper_attribution_mode');
    if (!simulated || evidence.source !== 'internal_paper_simulator' || typeof trade.order_id !== 'string'
        || !/^(?:paper_|mb_order_|pos_)[a-zA-Z0-9_-]+$/.test(trade.order_id) || !Object.hasOwn(PAPER_PRODUCERS, trade.broker)) reasons.push('missing_simulator_provenance');
    if (simulated) statuses.push('internally_simulated');
    if (isBeeStrategy(trade) && (!includeBeeBots || attribution.source !== 'soma_beebots' || attribution.mode !== 'paper'
        || attribution.strategyId !== trade.strategy)) reasons.push('missing_beebot_paper_provenance_or_scope');
    if (typeof trade.broker !== 'string' || !trade.broker.trim()) statuses.push('broker_missing');
    // A simulator name is not a broker receipt. Broker completeness is not inferred.
    if (!fillComplete) reasons.push('incomplete_fill_chain');
    if (trade.paper_fee_storage_invalid === true) reasons.push('fee_receipt_storage_mismatch');
    if (Array.isArray(evidence.incompleteReasons)) reasons.push(...evidence.incompleteReasons.filter(reason =>
        ['entry_fill_admission_or_identity_missing', 'exit_fill_receipt_missing', 'fee_receipt_missing', 'conflicting_fill_receipt'].includes(reason)));
    if (!Array.isArray(evidence.stages) || evidence.stages.at(-1)?.status !== 'included') reasons.push('not_admitted_to_paper_metrics');
    statuses.push(fillComplete ? 'fill_provenance_complete' : 'fill_provenance_incomplete');
    if (!completeIdentity(trade)) reasons.push('incomplete_strategy_attribution');
    if (!['reconciled', 'calculated_no_reported_value'].includes(accounting.pnlReconciliationStatus)
        || !Number.isFinite(trade.pnl) || Math.abs(trade.pnl - accounting.calculatedPnl) > 0.0001
        || evidence.pnlReconciliationStatus !== accounting.pnlReconciliationStatus
        || evidence.calculatedPnl !== accounting.calculatedPnl || evidence.pnlDifference !== accounting.pnlDifference) reasons.push('pnl_reconciliation_not_established');
    if (duplicate) { statuses.push('duplicate_rejected'); reasons.push('duplicate_rejected'); }
    if (evidence.version !== 1 && trade.status === 'closed') statuses.push('legacy_excluded');
    statuses.push(reasons.length ? 'paper_provenance_incomplete' : 'paper_provenance_complete');
    return { eligible: reasons.length === 0, statuses, reasons, accounting };
}

export function auditPaperTrades(trades = [], options = {}) {
    const ids = new Map();
    for (const row of trades) if (row.order_id) {
        const key = String(row.order_id).trim().toLowerCase();
        ids.set(key, (ids.get(key) || 0) + 1);
    }
    const counts = Object.fromEntries(PROVENANCE_STATUSES.map(status => [status, 0]));
    const included = [], excluded = [];
    for (const row of trades) {
        const record = classifyPaperTrade(row, { ...options, duplicate: (ids.get(String(row.order_id || '').trim().toLowerCase()) || 0) > 1 });
        for (const status of record.statuses) counts[status]++;
        if (record.eligible) included.push(row);
        else excluded.push({ id: row.id, strategy: row.strategy, identity: tradeIdentity(row), ...record });
    }
    return { included, excluded, counts };
}

export function eligiblePaperTrade(trade = {}, options = {}) {
    return classifyPaperTrade(trade, options).eligible;
}

export function eligibleSpotPaperTrade(trade = {}) {
    return eligiblePaperTrade(trade, { includeBeeBots: false });
}

export function summarizePaperTrades(trades = [], options = {}) {
    const rows = auditPaperTrades(trades, options).included;
    const wins = rows.filter(row => Number(row.pnl || 0) > 0);
    const losses = rows.filter(row => row.pnl < 0);
    const profit = wins.reduce((sum, row) => sum + Number(row.pnl || 0), 0);
    const loss = losses.reduce((sum, row) => sum + Math.abs(Number(row.pnl || 0)), 0);
    const slippage = rows.filter(row => row.slippage_pct != null);
    return {
        totalTrades: rows.length, wins: wins.length, losses: losses.length,
        winRate: rows.length ? wins.length / rows.length * 100 : 0,
        totalPnl: rows.reduce((sum, row) => sum + Number(row.pnl || 0), 0),
        totalProfit: profit, totalLoss: loss,
        avgWin: wins.length ? profit / wins.length : 0,
        avgLoss: losses.length ? loss / losses.length : 0,
        ...profitFactorEvidence(rows.map(row => row.pnl), { incomplete: trades.length > rows.length }),
        largestWin: wins.length ? Math.max(...wins.map(row => Number(row.pnl))) : 0,
        largestLoss: losses.length ? Math.min(...losses.map(row => Number(row.pnl))) : 0,
        avgSlippage: slippage.length ? slippage.reduce((sum, row) => sum + Number(row.slippage_pct), 0) / slippage.length : 0,
    };
}
