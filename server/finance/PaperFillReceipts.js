import { hashEvidence, readObject, validPaperFee } from './PaperTradeIntegrity.js';

export function preparePaperFeeCoverage(db) {
    const names = ['paper_fills', 'paper_fill_fees', 'paper_fill_actions'];
    const ready = db.prepare('SELECT count(*) AS n FROM sqlite_master WHERE type = ? AND name IN (?, ?, ?)')
        .get('table', ...names).n === names.length;
    if (!ready) return () => false;
    const query = db.prepare(`
        SELECT f.fill_id, f.event_id, e.receipt_id, e.amount_usd, e.currency, e.to_usd_rate, a.receipt_json, f.economics_json
        FROM paper_fills f
        LEFT JOIN paper_fill_fees e ON e.fill_id = f.fill_id
        LEFT JOIN paper_fill_actions a ON a.fill_id = f.fill_id AND a.action = 'applied'
        WHERE f.trade_id = ?
    `);
    return (tradeId, stages) => {
        const fills = Array.isArray(stages) ? stages.filter(stage => ['fill', 'add_fill', 'exit_fill'].includes(stage?.stage)) : [];
        const actual = query.all(tradeId);
        if (!fills.length || actual.length !== fills.length) return false;
        const byId = new Map(actual.map(record => [record.fill_id, record]));
        return fills.every(({ provenance }) => {
            const expected = provenance?.feeReceipt;
            const fill = provenance?.fill;
            const stored = byId.get(expected?.fillId);
            if (!stored || !fill || !expected) return false;
            const { eventId: _deliveryId, ...payload } = fill;
            return stored.event_id === expected.eventId && stored.receipt_id === expected.feeReceiptId
                && stored.amount_usd === expected.feeApplied && stored.currency === expected.feeCurrency
                && stored.to_usd_rate === expected.feeToUsdRate
                && hashEvidence(readObject(stored.economics_json)) === hashEvidence({ phase: expected.phase, fill: payload })
                && hashEvidence(readObject(stored.receipt_json)) === hashEvidence(expected);
        });
    };
}

export function auditStoredPaperFees(rows, coverage) {
    return rows.map(row => {
        const evidence = readObject(row.paper_integrity_json);
        return evidence.feeReceiptVersion === 1 && !coverage(row.id, evidence.stages)
            ? { ...row, paper_fee_storage_invalid: true } : row;
    });
}

export class PaperFillReceipts {
    constructor(db) {
        this.db = db;
        db.exec(`
            CREATE TABLE IF NOT EXISTS paper_fills (
                fill_id TEXT PRIMARY KEY NOT NULL,
                event_id TEXT NOT NULL UNIQUE,
                trade_id INTEGER NOT NULL,
                economics_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS paper_fill_fees (
                receipt_id TEXT PRIMARY KEY NOT NULL,
                fill_id TEXT NOT NULL UNIQUE REFERENCES paper_fills(fill_id),
                amount_usd REAL NOT NULL CHECK (amount_usd >= 0),
                currency TEXT NOT NULL CHECK (currency = 'USD'),
                to_usd_rate REAL NOT NULL CHECK (to_usd_rate = 1)
            );
            CREATE TABLE IF NOT EXISTS paper_fill_actions (
                id INTEGER PRIMARY KEY,
                fill_id TEXT NOT NULL REFERENCES paper_fills(fill_id),
                event_id TEXT NOT NULL,
                action TEXT NOT NULL CHECK (action IN ('applied', 'duplicate_ignored', 'conflict_quarantined')),
                receipt_json TEXT NOT NULL,
                conflict_json TEXT
            );
            CREATE INDEX IF NOT EXISTS paper_fills_trade ON paper_fills(trade_id);
            CREATE UNIQUE INDEX IF NOT EXISTS paper_fill_first_apply ON paper_fill_actions(fill_id) WHERE action = 'applied';
        `);
        this.find = db.prepare('SELECT * FROM paper_fills WHERE fill_id = ?');
        this.insertFill = db.prepare('INSERT INTO paper_fills VALUES (?, ?, ?, ?)');
        this.insertFee = db.prepare('INSERT INTO paper_fill_fees VALUES (?, ?, ?, ?, ?)');
        this.insertAction = db.prepare('INSERT INTO paper_fill_actions (fill_id, event_id, action, receipt_json, conflict_json) VALUES (?, ?, ?, ?, ?)');
        this.findApplied = db.prepare("SELECT receipt_json FROM paper_fill_actions WHERE fill_id = ? AND action = 'applied'");
        this.findTrade = db.prepare('SELECT * FROM trades WHERE id = ?');
        this.setEvidence = db.prepare('UPDATE trades SET paper_integrity_json = ? WHERE id = ?');
        this.covers = preparePaperFeeCoverage(db);
    }

    repeat(identity, target) {
        this.requireTransaction();
        const previous = this.find.get(identity.fillId);
        if (!previous) return null;
        const owner = this.findTrade.get(previous.trade_id);
        // Legacy maintenance can archive a trade. Its fill IDs remain reserved.
        const archived = !owner && JSON.parse(this.findApplied.get(identity.fillId).receipt_json);
        const row = target ?? owner ?? {
            id: previous.trade_id, entry_fee: archived.cumulativeEntryFeesAfter, exit_fee: archived.cumulativeExitFeesAfter
        };
        const duplicate = previous.event_id === identity.eventId && previous.trade_id === row.id;
        const action = duplicate ? 'duplicate_ignored' : 'conflict_quarantined';
        const conflict = duplicate ? null : {
            original: { tradeId: previous.trade_id, eventId: previous.event_id, ...JSON.parse(previous.economics_json) },
            incoming: { tradeId: row.id, eventId: identity.eventId, ...identity.economics }
        };
        if (conflict) {
            for (const affected of new Map([owner, target].filter(Boolean).map(record => [record.id, record])).values()) {
                const evidence = readObject(affected.paper_integrity_json);
                evidence.incompleteReasons = [...new Set([...(evidence.incompleteReasons ?? []), 'conflicting_fill_receipt'])];
                evidence.ledgerEligibility = 'quarantined';
                this.setEvidence.run(JSON.stringify(evidence), affected.id);
            }
        }
        return this.record(identity, row, action, 0, conflict);
    }

    apply(identity, row) {
        this.requireTransaction();
        const { fill } = identity.economics;
        if (!validPaperFee(fill)) throw new Error('Invalid paper fill fee currency, conversion or amount');
        if (!this.findTrade.get(row.id)) throw new Error('Paper fill has no persisted trade');
        this.insertFill.run(identity.fillId, identity.eventId, row.id, JSON.stringify(identity.economics));
        this.insertFee.run(identity.feeReceiptId, identity.fillId, fill.fee, fill.feeCurrency, fill.feeToUsdRate);
        return this.record(identity, row, 'applied', fill.fee, null);
    }

    record(identity, row, action, feeApplied, conflict) {
        const exit = identity.phase === 'exit';
        const entryBefore = row.entry_fee;
        const exitBefore = row.exit_fee;
        const entryAfter = entryBefore + (exit ? 0 : feeApplied);
        const exitAfter = exitBefore + (exit ? feeApplied : 0);
        if (![entryBefore, exitBefore, entryAfter, exitAfter].every(value => Number.isFinite(value) && value >= 0)
            || entryAfter < entryBefore || exitAfter < exitBefore) throw new Error('Non-monotonic paper fee totals');
        const { fill } = identity.economics;
        const receipt = {
            fillId: identity.fillId,
            eventId: identity.eventId,
            feeReceiptId: identity.feeReceiptId,
            tradeId: row.id,
            orderId: identity.orderId,
            phase: identity.phase,
            action,
            feeApplied,
            feeCurrency: fill.feeCurrency ?? null,
            feeToUsdRate: fill.feeToUsdRate ?? null,
            cumulativeEntryFeesBefore: entryBefore,
            cumulativeEntryFeesAfter: entryAfter,
            cumulativeExitFeesBefore: exitBefore,
            cumulativeExitFeesAfter: exitAfter,
            createdAt: new Date().toISOString()
        };
        this.insertAction.run(receipt.fillId, receipt.eventId, action, JSON.stringify(receipt), conflict ? JSON.stringify(conflict) : null);
        return receipt;
    }

    requireTransaction() {
        if (!this.db.inTransaction) throw new Error('Paper fill receipt requires a ledger transaction');
    }
}
