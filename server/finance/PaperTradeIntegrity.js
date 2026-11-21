import { createHash } from 'node:crypto';

export const PAPER_STAGES = ['proposal', 'approval', 'admission', 'order', 'fill', 'position', 'exit_order', 'exit_fill', 'close', 'pnl_calculation', 'ledger_inclusion'];
export const hashEvidence = value => createHash('sha256').update(JSON.stringify(canonical(value)) ?? 'null').digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const readObject = value => {
    try {
        const result = typeof value === 'string' ? JSON.parse(value) : value;
        return result && typeof result === 'object' && !Array.isArray(result) ? result : {};
    } catch { return {}; }
};
const present = value => typeof value === 'string' && value.trim() !== '' && value.trim().toLowerCase() !== 'unknown';
const nonnegative = value => Number.isFinite(value) && value >= 0;
const positive = value => Number.isFinite(value) && value > 0;
const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-8, Math.abs(b) * 1e-9);
export const IDENTITY_FIELDS = ['strategyId', 'strategyVersion', 'symbol', 'timeframe', 'signalSource', 'parameterHash', 'ruleVersion', 'runId'];
export const PAPER_PRODUCERS = Object.freeze({
    autonomous_paper: { admission: 'RiskGateway', costs: 'embedded_in_fills' },
    machine_b_sentinel_bridge: { admission: 'RiskGateway', costs: 'embedded_in_fills' },
    isolated_paper_sandbox: { admission: 'SignedSignalGuardrails', costs: 'embedded_in_fills' },
    beebots_paper: { admission: 'EnterpriseRiskGate', costs: 'separate_reserves' }
});

export function tradeIdentity(row) {
    const a = readObject(row.attribution_json);
    return { ...Object.fromEntries(IDENTITY_FIELDS.map(k => [k, present(a[k]) ? a[k] : 'unknown'])),
        strategyId: row.strategy || 'unknown', strategyVersion: row.strategy_version || 'unknown', symbol: row.symbol || 'unknown' };
}

export function completeIdentity(row) {
    const a = readObject(row.attribution_json);
    const id = tradeIdentity(row);
    return IDENTITY_FIELDS.every(k => present(id[k]) && a[k] === id[k]) && /^[a-f0-9]{64}$/.test(id.parameterHash)
        && /^[1-9]\d*(?:m|min|h|d|w)$/i.test(id.timeframe);
}

// Prices already contain spread/impact when the simulator moves the fill.
// Separate reserves are deducted only when they were not embedded in fills.
export function reconcilePaperPnl(row, { tolerance } = {}) {
    const stored = readObject(row.paper_integrity_json);
    const limit = tolerance ?? stored.pnlTolerance ?? 0.0001;
    const modern = stored.version === 1;
    const reportedPnl = modern ? stored.reportedPnl ?? null : row.pnl ?? null;
    const entry = row.filled_price;
    const exit = row.exit_price;
    const fees = [row.entry_fee, row.exit_fee];
    const costs = [row.modeled_execution_cost ?? 0, row.modeled_funding_reserve ?? 0];
    const timestamps = [Date.parse(row.entry_time), Date.parse(row.exit_time)];
    const valid = positive(entry) && positive(exit) && positive(row.qty) && ['buy', 'sell'].includes(row.side)
        && Number.isFinite(limit) && limit >= 0 && limit <= 0.01
        && fees.every(nonnegative) && costs.every(nonnegative)
        && timestamps.every(Number.isFinite) && timestamps[0] <= timestamps[1];
    const calculatedPnl = valid ? (exit - entry) * row.qty * (row.side === 'buy' ? 1 : -1)
        - fees[0] - fees[1] - (modern && stored.costTreatment === 'embedded_in_fills' ? 0 : costs[0]) - costs[1] : null;
    const pnlDifference = Number.isFinite(reportedPnl) && Number.isFinite(calculatedPnl) ? reportedPnl - calculatedPnl : null;
    const status = !valid || !Number.isFinite(calculatedPnl) || (reportedPnl !== null && !Number.isFinite(reportedPnl)) ? 'unavailable_invalid_inputs'
        : pnlDifference !== null && Math.abs(pnlDifference) > limit ? 'quarantined_pnl_mismatch'
        : !modern && fees.every(f => f === 0) ? 'historical_fee_provenance_missing'
        : !modern ? 'historical_arithmetic_only'
        : !['embedded_in_fills', 'separate_reserves'].includes(stored.costTreatment) ? 'unavailable_cost_provenance'
        : reportedPnl === null ? 'calculated_no_reported_value' : 'reconciled';
    return { reportedPnl, calculatedPnl, pnlDifference, pnlReconciliationStatus: status };
}

export function appendPaperStage(stages, row, stage, status, at, provenance) {
    const parentId = stages.at(-1)?.id || null;
    const event = { stage, status, at, ...tradeIdentity(row), mode: 'paper', orderId: row.order_id, tradeId: row.id, provenance, parentId };
    stages.push({ ...event, id: hashEvidence(event) });
}

export function describePaperFill(producer, fill, phase) {
    if (!Object.hasOwn(PAPER_PRODUCERS, producer) || !present(fill?.orderId) || !present(fill.symbol)
        || !['buy', 'sell'].includes(fill.side) || !['entry', 'add', 'exit'].includes(phase)) return null;
    const sourceId = [fill.providerExecutionId, fill.executionId, fill.fillId].find(present);
    const at = typeof fill.executionAt === 'number' ? fill.executionAt : Date.parse(fill.executionAt);
    const key = sourceId ? { sourceId } : positive(at) && Number.isSafeInteger(fill.executionSequence) && fill.executionSequence >= 0
        ? { orderId: fill.orderId, symbol: fill.symbol, side: fill.side, executionAt: at, executionSequence: fill.executionSequence } : null;
    if (!key) return null;
    const fillId = hashEvidence({ producer, key });
    const { eventId: _deliveryId, ...payload } = fill;
    const economics = { phase, fill: payload };
    const eventId = hashEvidence({ fillId, economics });
    const feeReceiptId = hashEvidence({ fillId, type: 'paper_fee' });
    return { fillId, eventId, feeReceiptId, economics, producer, orderId: fill.orderId, phase };
}

export function validPaperFee(fill) {
    // All current paper producers settle synthetic fees directly in USD.
    // Non-USD fees require a separate, verified conversion model.
    return nonnegative(fill?.fee) && fill.feeCurrency === 'USD' && fill.feeToUsdRate === 1;
}

export function validPaperFill(fill, { symbol, side, qty, price, fee, orderId } = {}) {
    const quoteBased = fill?.economicsVersion === 'okx_public_quote_paper_v1';
    const q = fill?.quote;
    const priceMatchesCosts = quoteBased
        ? positive(q?.bid) && positive(q?.ask) && q.ask >= q.bid && Number.isFinite(q.at)
            && near(fill.referencePrice, (q.bid + q.ask) / 2)
            && Math.abs(fill.filledPrice - (side === 'buy' ? q.ask : q.bid)) <= 0.00005 + 1e-10
            && near(fill.spreadBps, (q.ask - q.bid) / fill.referencePrice * 10000)
            && near(fill.feeBps, 5) && near(fill.slippageReserve, fill.filledPrice * fill.filledQty * 0.0002)
        : fill?.liquidity === 'maker'
        ? fill.spreadPerUnit === 0 && fill.impactPerUnit === 0
        : nonnegative(fill?.spreadPerUnit) && nonnegative(fill?.impactPerUnit)
            && near(fill.filledPrice, fill.referencePrice + (side === 'buy' ? 1 : -1) * (fill.spreadPerUnit + fill.impactPerUnit))
            && near(fill.spreadPerUnit, fill.referencePrice * fill.spreadBps / 20000);
    return fill?.accepted === true && ['filled', 'partial_filled'].includes(fill.status)
        && present(fill.orderId) && (!orderId || fill.orderId === orderId) && fill.symbol === symbol && fill.side === side
        && positive(fill.filledQty) && positive(fill.requestedQty) && fill.filledQty <= fill.requestedQty + 1e-8
        && near(fill.filledQty, qty) && near(fill.filledPrice, price) && near(fill.fee, fee)
        && positive(fill.referencePrice) && nonnegative(fill.spreadBps) && Number.isFinite(fill.slippagePct)
        && priceMatchesCosts && near(fill.slippagePct, (side === 'buy' ? 1 : -1) * (fill.filledPrice - fill.referencePrice) / fill.referencePrice * 100)
        && nonnegative(fill.feeBps) && near(fill.fee, fill.filledPrice * fill.filledQty * fill.feeBps / 10000)
        && present(fill.economicsVersion);
}

export function checkPaperChain(row, stages, { beforeInclusion = false, allowQuarantined = false } = {}) {
    if (!Array.isArray(stages) || stages.some(e => !e || typeof e !== 'object') || !completeIdentity(row)) return false;
    const lifecycle = beforeInclusion ? PAPER_STAGES.slice(0, -1) : PAPER_STAGES;
    const base = stages.filter(e => !['add_order', 'add_fill', 'position_update'].includes(e.stage));
    if (base.length !== lifecycle.length || base.some((e, i) => e.stage !== lifecycle[i])) return false;
    const identity = tradeIdentity(row);
    const fillIds = new Set();
    const producer = Object.hasOwn(PAPER_PRODUCERS, row.broker) ? PAPER_PRODUCERS[row.broker] : null;
    const integrity = readObject(row.paper_integrity_json);
    if (!producer || integrity.costTreatment !== producer.costs || integrity.feeReceiptVersion !== 1) return false;
    let qty = 0, amount = 0, fees = 0, exitFees = 0, separateSlippage = 0;
    for (let index = 0; index < stages.length; index++) {
        const { id, ...event } = stages[index];
        if (id !== hashEvidence(event) || event.parentId !== (stages[index - 1]?.id || null) || event.mode !== 'paper'
            || event.orderId !== row.order_id || !Number.isSafeInteger(row.id) || event.tradeId !== row.id || !Number.isFinite(Date.parse(event.at))
            || (index && Date.parse(event.at) < Date.parse(stages[index - 1].at))
            || !IDENTITY_FIELDS.every(k => event[k] === identity[k])) return false;
        if (event.stage === 'fill' || event.stage === 'add_fill' || event.stage === 'exit_fill') {
            const f = event.provenance?.fill;
            const exit = event.stage === 'exit_fill';
            const phase = exit ? 'exit' : event.stage === 'fill' ? 'entry' : 'add';
            const identity = describePaperFill(row.broker, f, phase);
            const receipt = event.provenance?.feeReceipt;
            if (!identity || fillIds.has(identity.fillId) || !validPaperFee(f) || receipt?.action !== 'applied'
                || receipt.fillId !== identity.fillId || receipt.eventId !== identity.eventId || receipt.feeReceiptId !== identity.feeReceiptId
                || receipt.tradeId !== row.id || receipt.orderId !== f.orderId || receipt.phase !== phase
                || receipt.feeCurrency !== f.feeCurrency || receipt.feeToUsdRate !== f.feeToUsdRate || !near(receipt.feeApplied, f.fee)
                || !near(receipt.cumulativeEntryFeesBefore, fees) || !near(receipt.cumulativeExitFeesBefore, exitFees)) return false;
            fillIds.add(identity.fillId);
            if (!validPaperFill(f, { symbol: row.symbol, side: exit ? (row.side === 'buy' ? 'sell' : 'buy') : row.side,
                qty: exit ? row.qty : f.filledQty, price: exit ? row.exit_price : f.filledPrice,
                fee: exit ? row.exit_fee : f.fee, orderId: event.stage === 'fill' ? row.order_id : undefined })) return false;
            if (!exit) { qty += f.filledQty; amount += f.filledPrice * f.filledQty; fees += f.fee; }
            else exitFees += f.fee;
            if (!near(receipt.cumulativeEntryFeesAfter, fees) || !near(receipt.cumulativeExitFeesAfter, exitFees)
                || receipt.cumulativeEntryFeesAfter < receipt.cumulativeEntryFeesBefore
                || receipt.cumulativeExitFeesAfter < receipt.cumulativeExitFeesBefore) return false;
            if (producer.costs === 'separate_reserves') {
                if (f.economicsVersion !== 'okx_public_quote_paper_v1' || f.quote.at > Date.parse(event.at)
                    || Date.parse(event.at) - f.quote.at > 120000) return false;
                separateSlippage += f.slippageReserve;
            } else if (f.economicsVersion === 'okx_public_quote_paper_v1') return false;
        }
    }
    const orderMatches = (order, fill) => order?.provenance?.orderId === fill?.provenance?.fill?.orderId
        && order?.provenance?.requestedQty === fill?.provenance?.fill?.requestedQty;
    const positionIndex = stages.findIndex(e => e.stage === 'position');
    const exitIndex = stages.findIndex(e => e.stage === 'exit_order');
    const adds = stages.slice(positionIndex + 1, exitIndex);
    const validAdds = adds.length % 3 === 0 && adds.every((event, i) => event.stage === ['add_order', 'add_fill', 'position_update'][i % 3]
        && (i % 3 !== 0 || orderMatches(event, adds[i + 1])));
    const pnlEvent = base.find(event => event.stage === 'pnl_calculation');
    const accounting = reconcilePaperPnl(row);
    const exit = stages[exitIndex + 1]?.provenance?.fill;
    const funding = producer.costs === 'separate_reserves'
        ? exit?.filledPrice * row.qty * 0.0001 * Math.ceil((Date.parse(row.exit_time) - Date.parse(row.entry_time)) / 28800000) : 0;
    return near(qty, row.qty) && near(amount / qty, row.filled_price) && near(fees, row.entry_fee) && near(exitFees, row.exit_fee) && validAdds
        && orderMatches(base[3], base[4]) && orderMatches(stages[exitIndex], stages[exitIndex + 1])
        && pnlEvent.status === accounting.pnlReconciliationStatus && hashEvidence(pnlEvent.provenance) === hashEvidence(accounting)
        && (producer.costs !== 'separate_reserves' || near(row.modeled_execution_cost, separateSlippage) && near(row.modeled_funding_reserve, funding))
        && base[0].at === row.entry_time && base.find(e => e.stage === 'close')?.at === row.exit_time
        && base[1].status === 'policy_not_human_approval' && base[2].status === 'admitted'
        && base[2].provenance?.admitted === true && base[2].provenance?.source === producer.admission
        && (row.broker !== 'machine_b_sentinel_bridge' || (base[2].provenance.guardrailsAllowed === true
            && base[2].provenance.sourceProposalId === row.order_id.slice('mb_order_'.length)
            && Number.isFinite(base[2].provenance.sourceSignalTime)))
        && (row.broker !== 'isolated_paper_sandbox' || (base[2].provenance.guardrailsAllowed === true
            && base[2].provenance.signedMode === 'paper' && /^[a-f0-9]{64}$/.test(base[2].provenance.sourceProposalId)
            && base[2].provenance.signalId === row.order_id.slice('paper_'.length)))
        && Number.isFinite(Date.parse(base[2].provenance.checkedAt)) && Date.parse(base[2].provenance.checkedAt) <= Date.parse(row.entry_time)
        && (beforeInclusion || base.at(-1).status === 'included' || allowQuarantined && base.at(-1).status === 'quarantined');
}

export function profitFactorEvidence(pnls, { minTrades = 30, minimumLoss = 0.01, minimumRelativeLoss = 1e-4, incomplete = false } = {}) {
    const explanations = {
        undefined_no_losses: 'No eligible trade lost money; the ratio is undefined and not comparable.',
        zero_gross_profit: 'No eligible trade made money; no comparable ratio is reported.',
        undefined_zero_gross_profit_and_loss: 'Both gross profit and gross loss are zero.',
        undefined_near_zero_gross_loss: 'Gross loss is too small for a stable comparison.',
        insufficient_sample: 'There are too few eligible closes for a comparable ratio.',
        incomplete_provenance: 'The evidence window contains incomplete or excluded records.',
        invalid_data: 'One or more P&L inputs are invalid.'
    };
    const output = (profitFactorStatus, profitFactor = null, outcomeStatus = null) => ({
        profitFactor, profitFactorStatus, outcomeStatus, interpretation: explanations[profitFactorStatus] || null
    });
    if (!Array.isArray(pnls) || pnls.some(pnl => !Number.isFinite(pnl))) return output('invalid_data');
    if (!pnls.length) return output(incomplete ? 'incomplete_provenance' : 'insufficient_sample');
    const wins = pnls.filter(n => n > 0), losses = pnls.filter(n => n < 0);
    const outcome = wins.length === pnls.length ? 'all_wins' : losses.length === pnls.length ? 'all_losses'
        : !wins.length && !losses.length ? 'zero_gross_profit_and_loss' : !wins.length ? 'no_wins' : !losses.length ? 'no_losses' : 'mixed';
    if (!losses.length) return output(wins.length ? 'undefined_no_losses' : 'undefined_zero_gross_profit_and_loss', null, outcome);
    if (!wins.length) return output('zero_gross_profit', null, outcome);
    const gain = wins.reduce((a, b) => a + b, 0), loss = -losses.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(gain) || !Number.isFinite(loss)) return output('invalid_data', null, outcome);
    if (loss < Math.max(minimumLoss, gain * minimumRelativeLoss)) return output('undefined_near_zero_gross_loss', null, outcome);
    if (incomplete) return output('incomplete_provenance', null, outcome);
    if (pnls.length < minTrades) return output('insufficient_sample', null, outcome);
    return output('comparable', gain / loss, outcome);
}

export function equityDrawdown(trades, baseline) {
    const ordered = [...trades].sort((a, b) => Date.parse(a.exit_time) - Date.parse(b.exit_time) || (a.id || 0) - (b.id || 0));
    let realized = 0, peak = 0, low = 0;
    for (const row of ordered) {
        if (!Number.isFinite(row.pnl) || !Number.isFinite(Date.parse(row.exit_time))) break;
        realized += row.pnl;
        peak = Math.max(peak, realized);
        low = Math.min(low, realized - peak);
    }
    const unavailable = status => ({ maxDrawdownPct: null, maxDrawdownStatus: status, realizedDrawdownDollars: low, displayWarning: true, equityCurve: [] });
    if (ordered.some(row => !Number.isFinite(row.pnl) || !Number.isFinite(Date.parse(row.exit_time)))) return unavailable('unavailable_invalid_data');
    if (!positive(baseline?.startingEquity) || !present(baseline?.accountId) || !Number.isFinite(Date.parse(baseline?.at))) {
        return unavailable('unavailable_missing_equity_baseline');
    }
    if (baseline.continuityProven !== true || baseline.cashFlowsComplete !== true || baseline.marksComplete !== true
        || !Array.isArray(baseline.cashFlows) || !Array.isArray(baseline.marks)
        || ordered.some(row => row.accountId !== baseline.accountId)) return unavailable('unavailable_equity_continuity');
    const rawEvents = [
        ...ordered.map(row => ({ at: row.exit_time, realized: row.pnl })),
        ...baseline.cashFlows.map(flow => ({ at: flow.at, cash: flow.amount, account: flow.accountId })),
        ...baseline.marks.map(mark => ({ at: mark.at, unrealized: mark.unrealizedNet, account: mark.accountId }))
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (rawEvents.some(e => !Number.isFinite(Date.parse(e.at)) || Date.parse(e.at) < Date.parse(baseline.at)
        || (('cash' in e || 'unrealized' in e) && (e.account !== baseline.accountId || !Number.isFinite(e.cash ?? e.unrealized))))) {
        return unavailable('unavailable_equity_continuity');
    }
    const grouped = new Map();
    for (const e of rawEvents) {
        const at = Date.parse(e.at);
        const group = grouped.get(at) || { at: new Date(at).toISOString(), realized: 0, cash: 0 };
        if ('unrealized' in e) {
            if ('unrealized' in group) return unavailable('unavailable_equity_continuity');
            group.unrealized = e.unrealized;
        }
        group.realized += e.realized || 0;
        group.cash += e.cash || 0;
        grouped.set(at, group);
    }
    const events = [...grouped.values()];
    let net = baseline.startingEquity, mark = 0, index = 1, high = 1, max = 0;
    const curve = [{ at: baseline.at, equity: net, flowAdjustedIndex: index }];
    for (const e of events) {
        const prior = net + mark;
        if (!positive(prior)) return unavailable('unavailable_equity_continuity');
        net += (e.realized || 0) + (e.cash || 0);
        mark = e.unrealized ?? mark;
        const value = net + mark;
        if (!Number.isFinite(value) || value < 0 || value - (e.cash || 0) < 0) return unavailable('unavailable_equity_continuity');
        index *= (value - (e.cash || 0)) / prior;
        high = Math.max(high, index);
        max = Math.max(max, (high - index) / high);
        curve.push({ at: e.at, equity: value, flowAdjustedIndex: index });
    }
    return { maxDrawdownPct: max * 100, maxDrawdownStatus: 'continuous_equity', realizedDrawdownDollars: low,
        displayWarning: trades.length < 30, equityCurve: curve };
}
