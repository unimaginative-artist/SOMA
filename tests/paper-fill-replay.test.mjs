import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { TradeLogger } from '../server/finance/TradeLogger.js';
import { PaperExecutionSimulator } from '../server/finance/PaperExecutionSimulator.js';
import { hashEvidence, readObject } from '../server/finance/PaperTradeIntegrity.js';
import { classifyPaperTrade } from '../server/finance/TradeEvidenceScope.js';

function setup(t) {
    const prefix = path.join(os.tmpdir(), 'soma-fill-replay-');
    const dir = fs.mkdtempSync(prefix);
    const dbPath = path.join(dir, 'test.db');
    const connections = [];
    const connect = () => {
        const logger = new TradeLogger(dbPath, { recordEvidence: false });
        logger.initialize();
        connections.push(logger);
        return logger;
    };
    const logger = connect();
    t.after(() => {
        connections.forEach(connection => connection.close());
        assert.ok(path.resolve(dir).startsWith(prefix));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { logger, connect, dbPath };
}

const symbol = 'AVAX-USD';
const simulator = new PaperExecutionSimulator({ rejectProbability: 0 });
const fill = (side, qty, price, orderId) =>
    simulator.simulateFill({ symbol, side, qty, referencePrice: price, orderId, allowPartialFill: false });
const scheduledFee = f => f.filledQty * f.filledPrice * (f.feeBps / 10000);
const row = (logger, id) => logger.db.prepare('SELECT * FROM trades WHERE id = ?').get(id);
const count = (logger, table) => logger.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const add = (logger, id, f, extra) => logger.updateTradeDcaFill(id, { addedFee: f.fee, paperFill: f, ...extra });

function entry(logger, f = fill('buy', 1, 100), options) {
    return logger.logTradeEntry({
        orderId: f.orderId, symbol, side: 'buy', qty: f.filledQty, filledPrice: f.filledPrice, entryFee: f.fee,
        mode: 'paper', broker: 'autonomous_paper', strategy: 'vortex', paperFill: f,
        paperAdmission: { admitted: true, source: 'RiskGateway', checkedAt: new Date().toISOString() },
        attribution: { executionMode: 'paper', strategyId: 'vortex', strategyVersion: 'test-v1', symbol, timeframe: '4H',
            signalSource: 'isolated_fee_replay', parameterHash: hashEvidence({ fixture: 'fee-replay' }), ruleVersion: 'test-v1', runId: 'fee-replay-test' }
    }, options);
}

function close(logger, id, exit = fill('sell', row(logger, id).qty, 98), options) {
    return logger.logTradeExit(id, { paperFill: exit, exitFee: exit.fee, exitPrice: exit.filledPrice }, options);
}

test('the exact add-on replay leaves the scheduled cumulative fee and eligible P&L unchanged', t => {
    const { logger } = setup(t);
    const first = fill('buy', 1, 100);
    const topup = fill('buy', 1, 95);
    const receipt = entry(logger, first, { returnFillReceipt: true });
    const id = receipt?.tradeId ?? receipt;
    const vw = (first.filledPrice + topup.filledPrice) / 2;
    const update = { qty: 2, entryPrice: vw, filledPrice: vw, addedFee: topup.fee, paperFill: topup };
    const total = scheduledFee(first) + scheduledFee(topup);
    const applied = logger.updateTradeDcaFill(id, update);
    assert.equal(row(logger, id).entry_fee, total);
    const replay = logger.updateTradeDcaFill(id, update);
    assert.equal(row(logger, id).entry_fee, total, 'the same add-on must not be charged again');
    assert.equal(receipt.action, 'applied');
    assert.equal(entry(logger, first, { returnFillReceipt: true }).action, 'duplicate_ignored');
    assert.equal(applied.action, 'applied');
    assert.equal(applied.feeApplied, scheduledFee(topup));
    assert.equal(replay.action, 'duplicate_ignored');
    assert.equal(replay.eventId, applied.eventId);
    assert.equal(replay.feeApplied, 0);
    assert.equal(replay.cumulativeEntryFeesBefore, total);
    assert.equal(replay.cumulativeEntryFeesAfter, total);
    const sell = fill('sell', 2, 98);
    const exit = close(logger, id, sell, { returnFillReceipt: true });
    assert.equal(exit.action, 'applied');
    const exitReplay = close(logger, id, sell, { returnFillReceipt: true });
    assert.equal(exitReplay.action, 'duplicate_ignored');
    assert.equal(exitReplay.cumulativeExitFeesBefore, scheduledFee(sell));
    assert.equal(exitReplay.cumulativeExitFeesAfter, scheduledFee(sell));
    const closed = row(logger, id);
    assert.equal(closed.exit_fee, scheduledFee(sell));
    assert.equal(closed.pnl, (sell.filledPrice - vw) * 2 - total - scheduledFee(sell));
    assert.equal(classifyPaperTrade(closed).eligible, true);
    assert.equal(count(logger, 'paper_fills'), 3);
    assert.equal(count(logger, 'paper_fill_fees'), 3);
    t.diagnostic(JSON.stringify({ database: logger.dbPath, tradeId: id,
        receipts: [receipt, applied, exit].map(({ fillId, eventId, feeReceiptId }) => ({ fillId, eventId, feeReceiptId })) }));
});

test('persisted fill and fee survive reopening the database, and replay after close is a no-op', t => {
    const { logger, connect, dbPath } = setup(t);
    const id = entry(logger);
    const f = fill('buy', 1, 95);
    assert.equal(add(logger, id, f).action, 'applied');
    close(logger, id);
    const before = row(logger, id);
    logger.close();
    const script = `
        import { TradeLogger } from ${JSON.stringify(new URL('../server/finance/TradeLogger.js', import.meta.url).href)};
        const logger = new TradeLogger(${JSON.stringify(dbPath)}, { recordEvidence: false });
        logger.initialize();
        try {
            console.log(JSON.stringify(logger.updateTradeDcaFill(${id}, {
                paperFill: ${JSON.stringify({ ...f, eventId: 'new-transport-delivery' })}
            })));
        } finally { logger.close(); }
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 });
    const receipt = JSON.parse(output.trim().split(/\r?\n/).at(-1));
    assert.equal(receipt.action, 'duplicate_ignored');
    const restarted = connect();
    assert.deepEqual(row(restarted, id), before);
    assert.equal(count(restarted, 'paper_fill_fees'), 3);
});

for (const field of ['fee', 'filledQty']) {
    test(`changed ${field} on the same fill quarantines both payloads without changing totals`, t => {
        const { logger } = setup(t);
        const id = entry(logger);
        const f = fill('buy', 1, 95);
        const original = add(logger, id, f);
        const changed = { ...f, [field]: f[field] * 2 };
        const result = add(logger, id, changed);
        assert.equal(result.action, 'conflict_quarantined');
        assert.equal(result.feeApplied, 0);
        assert.equal(result.fillId, original.fillId);
        assert.notEqual(result.eventId, original.eventId);
        assert.equal(row(logger, id).entry_fee, original.cumulativeEntryFeesAfter);
        const event = logger.db.prepare("SELECT conflict_json FROM paper_fill_actions WHERE action = 'conflict_quarantined'").get();
        assert.equal(JSON.parse(event.conflict_json).original.fill[field], f[field]);
        assert.equal(JSON.parse(event.conflict_json).incoming.fill[field], changed[field]);
        close(logger, id);
        const decision = classifyPaperTrade(row(logger, id));
        assert.ok(decision.reasons.includes('conflicting_fill_receipt'));
        assert.equal(decision.eligible, false);
        assert.equal(count(logger, 'paper_fill_fees'), 3);
    });
}

test('distinct provider executions at equal economics apply on the same order', t => {
    const { logger } = setup(t);
    const first = fill('buy', 1, 100);
    const id = entry(logger, { ...first, providerExecutionId: 'venue-execution-1' });
    const a = add(logger, id, { ...first, providerExecutionId: 'venue-execution-2' });
    const b = add(logger, id, { ...first, providerExecutionId: 'venue-execution-3' });
    assert.equal(a.action, 'applied');
    assert.equal(b.action, 'applied');
    assert.notEqual(a.fillId, b.fillId);
    assert.equal(b.cumulativeEntryFeesAfter, scheduledFee(first) * 3);
    assert.equal(row(logger, id).qty, 3);
    close(logger, id);
    assert.equal(classifyPaperTrade(row(logger, id)).eligible, true);
});

test('fallback includes stable execution time and sequence, never just the order ID', t => {
    const { logger } = setup(t);
    const id = entry(logger);
    const { fillId: _sourceId, ...f } = fill('buy', 1, 95);
    const fallback = { ...f, executionAt: 1790000000000, executionSequence: 0 };
    const a = add(logger, id, fallback);
    assert.equal(a.action, 'applied');
    const replay = add(logger, id, { ...fallback });
    assert.equal(replay.action, 'duplicate_ignored');
    assert.equal(a.fillId, replay.fillId);
    assert.equal(add(logger, id, { ...fallback, executionSequence: 1 }).action, 'applied');
    const before = row(logger, id).entry_fee;
    assert.equal(add(logger, id, f), false);
    assert.equal(row(logger, id).entry_fee, before);
    close(logger, id);
    assert.ok(classifyPaperTrade(row(logger, id)).reasons.includes('fee_receipt_missing'));
});

test('an unknown conversion cannot add a fee, and missing exit evidence fails eligibility', t => {
    const { logger } = setup(t);
    const id = entry(logger);
    const f = fill('buy', 1, 95);
    assert.equal(add(logger, id, { ...f, feeCurrency: 'EUR', feeToUsdRate: null }), false);
    const exit = fill('sell', 1, 98);
    assert.equal(close(logger, id, { ...exit, feeCurrency: undefined }), true);
    const closed = row(logger, id);
    assert.equal(closed.exit_fee, 0);
    assert.ok(Number.isFinite(closed.pnl));
    assert.ok(classifyPaperTrade(closed).reasons.includes('exit_fill_receipt_missing'));
    assert.equal(count(logger, 'paper_fill_fees'), 1);
});

test('a missing stored fee invalidates a previously eligible close even if the embedded receipt remains', t => {
    const { logger } = setup(t);
    const id = entry(logger);
    const exit = close(logger, id, undefined, { returnFillReceipt: true });
    assert.equal(classifyPaperTrade(logger.getClosedTrades()[0]).eligible, true);
    logger.db.prepare('DELETE FROM paper_fill_fees WHERE receipt_id = ?').run(exit.feeReceiptId);
    const closed = logger.getClosedTrades()[0];
    assert.ok(classifyPaperTrade(closed).reasons.includes('fee_receipt_storage_mismatch'));
    assert.ok(Number.isFinite(closed.pnl));
});

test('a changed exit receipt quarantines an already closed trade without altering accounted P&L', t => {
    const { logger } = setup(t);
    const id = entry(logger);
    const f = fill('sell', 1, 98);
    close(logger, id, f);
    const before = row(logger, id);
    const conflict = close(logger, id, { ...f, fee: f.fee + 1 }, { returnFillReceipt: true });
    assert.equal(conflict.action, 'conflict_quarantined');
    assert.equal(conflict.cumulativeExitFeesAfter, before.exit_fee);
    const after = logger.getClosedTrades()[0];
    assert.equal(after.pnl, before.pnl);
    assert.equal(after.exit_fee, before.exit_fee);
    assert.ok(classifyPaperTrade(after).reasons.includes('conflicting_fill_receipt'));
});

test('the database rejects duplicate fill identity and duplicate fee per fill', t => {
    const { logger } = setup(t);
    entry(logger);
    assert.throws(() => logger.db.exec('INSERT INTO paper_fills SELECT * FROM paper_fills'), /UNIQUE constraint/);
    assert.throws(() => logger.db.exec("INSERT INTO paper_fill_fees SELECT 'other-receipt-id', fill_id, amount_usd, currency, to_usd_rate FROM paper_fill_fees"),
        /UNIQUE constraint/);
    assert.equal(count(logger, 'paper_fill_fees'), 1);
});

test('rollback removes fill, fee and action when the position update aborts', t => {
    const { logger } = setup(t);
    const id = entry(logger);
    const before = row(logger, id);
    logger.db.exec("CREATE TEMP TRIGGER fail_dca BEFORE UPDATE OF entry_fee ON trades BEGIN SELECT RAISE(ABORT, 'fixture abort'); END");
    const f = fill('buy', 1, 95);
    assert.throws(() => add(logger, id, f), /fixture abort/);
    assert.deepEqual(row(logger, id), before);
    for (const table of ['paper_fills', 'paper_fill_fees', 'paper_fill_actions']) assert.equal(count(logger, table), 1);
    logger.db.exec('DROP TRIGGER fail_dca');
    const result = add(logger, id, f, { entryFee: 0 });
    assert.equal(result.action, 'applied');
    assert.equal(result.cumulativeEntryFeesAfter, before.entry_fee + scheduledFee(f));
    assert.equal(result.cumulativeExitFeesAfter, before.exit_fee);
});

test('two independent writer connections racing one fill apply it exactly once', async t => {
    const { logger, dbPath } = setup(t);
    const id = entry(logger);
    const f = fill('buy', 1, 95);
    const barrier = new SharedArrayBuffer(4);
    const moduleUrl = new URL('../server/finance/TradeLogger.js', import.meta.url).href;
    const results = Array.from({ length: 2 }, () => new Promise((resolve, reject) => {
        const worker = new Worker(`
            const { workerData: d, parentPort } = require('node:worker_threads');
            import(d.moduleUrl).then(({ TradeLogger }) => {
                const logger = new TradeLogger(d.dbPath, { recordEvidence: false });
                logger.initialize();
                const gate = new Int32Array(d.barrier);
                Atomics.add(gate, 0, 1);
                Atomics.notify(gate, 0);
                while (Atomics.load(gate, 0) < 2) {
                    if (Atomics.wait(gate, 0, 1, 5000) === 'timed-out') throw Error('writer barrier timed out');
                }
                let receipt;
                try { receipt = logger.updateTradeDcaFill(d.id, { paperFill: d.f }); }
                finally { logger.close(); }
                parentPort.postMessage({ receipt });
            }).catch(error => parentPort.postMessage({ error: error.message }));
        `, { eval: true, workerData: { moduleUrl, dbPath, id, f, barrier } });
        worker.once('error', reject);
        let action;
        worker.once('exit', code => {
            if (code !== 0 || !action) reject(new Error(`writer exited without a receipt: ${code}`));
            else resolve(action);
        });
        worker.once('message', ({ error, receipt }) => {
            if (error) reject(new Error(error));
            else action = receipt.action;
        });
    }));
    assert.deepEqual((await Promise.all(results)).sort(), ['applied', 'duplicate_ignored']);
    assert.equal(row(logger, id).qty, 2);
    assert.equal(count(logger, 'paper_fill_fees'), 2);
    assert.equal(readObject(row(logger, id).paper_integrity_json).stages.filter(e => e.stage === 'add_fill').length, 1);
});

test('governed paper entries reject unreceipted fills and leave no position or fee row', t=>{
    const {logger,connect}=setup(t);
    const invalid={...fill('buy',1,100),fee:0};
    assert.throws(()=>entry(logger,invalid,{requirePaperReceipt:true}),/valid simulated fill/);
    const reopened=connect();
    assert.equal(count(reopened,'trades'),0);
    const id=entry(reopened,fill('buy',1,100),{requirePaperReceipt:true});
    assert.ok(id>0);
    assert.equal(count(reopened,'trades'),1);
    assert.ok(row(reopened,id).entry_fee>0);
});
