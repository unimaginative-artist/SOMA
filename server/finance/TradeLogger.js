/**
 * TradeLogger - SQLite-backed trade persistence
 *
 * Records every trade entry/exit with:
 * - Fill prices and slippage
 * - P&L (realized)
 * - Strategy that generated the trade
 * - Market regime at time of trade
 * - Daily equity snapshots for equity curve
 *
 * Uses better-sqlite3 for synchronous, high-performance writes.
 */

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import zlib from 'zlib';
import marketEvidenceStore from './MarketEvidenceStore.js';
import { appendPaperStage, checkPaperChain, completeIdentity, describePaperFill, PAPER_PRODUCERS, readObject, reconcilePaperPnl, validPaperFee, validPaperFill } from './PaperTradeIntegrity.js';
import { auditStoredPaperFees, PaperFillReceipts } from './PaperFillReceipts.js';
import { auditPaperTrades, classifyPaperTrade } from './TradeEvidenceScope.js';

class TradeLogger {
    constructor(dbPath = null, options = {}) {
        const resolvedEnvPath = process.env.SOMA_TRADES_DB_PATH ? path.resolve(process.env.SOMA_TRADES_DB_PATH) : null;
        const dataDir = path.join(process.cwd(), 'data', 'trading');
        if (!dbPath && !resolvedEnvPath && !fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        this.dbPath = dbPath || resolvedEnvPath || path.join(dataDir, 'trades.db');
        this.recordEvidence = options.recordEvidence !== undefined
            ? options.recordEvidence !== false
            : !resolvedEnvPath;
        const tolerance = Number(options.paperPnlTolerance ?? process.env.SOMA_PAPER_PNL_TOLERANCE ?? 0.0001);
        this.paperPnlTolerance = Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 0.01 ? tolerance : 0.0001;
        this.db = null;
        this._stmts = {};
        this.telemetryRetention = {
            lifecycleRows: Math.max(1000, Number(options.lifecycleRetentionRows || process.env.SOMA_TRADING_LIFECYCLE_ROWS || 25000)),
            learningRows: Math.max(1000, Number(options.learningRetentionRows || process.env.SOMA_TRADING_LEARNING_ROWS || 10000))
        };
        this.telemetryDedupeWindowMs = Math.max(0, Number(options.telemetryDedupeWindowMs ?? 60000));
        this._telemetryFingerprints = new Map();
        this._telemetryWrites = 0;
    }

    /**
     * Redirect this TradeLogger instance to an isolated SQLite database (used by tests).
     */
    useDatabasePath(nextDbPath, options = {}) {
        const resolved = path.resolve(nextDbPath);
        if (this.db && this.dbPath !== resolved) {
            this.close();
        }
        const dir = path.dirname(resolved);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        this.dbPath = resolved;
        if (options.recordEvidence !== undefined) {
            this.recordEvidence = options.recordEvidence !== false;
        } else {
            this.recordEvidence = false;
        }
        this._stmts = {};
        this.initialize();
        return this;
    }

    /**
     * Initialize database and create tables
     */
    initialize() {
        const dbDir = path.dirname(this.dbPath);
        if (!fs.existsSync(dbDir)) {
            fs.mkdirSync(dbDir, { recursive: true });
        }
        this.db = new Database(this.dbPath);
        this.db.pragma('journal_mode = WAL'); // Better concurrent read performance
        this.db.pragma('synchronous = NORMAL');

        // Create trades table
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS trades (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_id TEXT,
                symbol TEXT NOT NULL,
                side TEXT NOT NULL,
                qty REAL NOT NULL,
                entry_price REAL,
                exit_price REAL,
                filled_price REAL,
                expected_price REAL,
                slippage_pct REAL,
                pnl REAL,
                pnl_pct REAL,
                strategy TEXT DEFAULT 'manual',
                strategy_version TEXT,
                candidate_key TEXT,
                attribution_json TEXT,
                regime TEXT,
                status TEXT DEFAULT 'open',
                entry_time TEXT,
                exit_time TEXT,
                exit_reason TEXT,
                signal_scores_json TEXT,
                entry_fee REAL DEFAULT 0,
                exit_fee REAL DEFAULT 0,
                modeled_execution_cost REAL DEFAULT 0,
                modeled_funding_reserve REAL DEFAULT 0,
                stop_loss REAL,
                take_profit REAL,
                trailing_stop_pct REAL,
                max_hold_ms INTEGER,
                mode TEXT,
                broker TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )
        `);

        // Migration: add signal_scores_json and protective exit metadata to existing DBs
        try {
            this.db.exec(`ALTER TABLE trades ADD COLUMN signal_scores_json TEXT`);
        } catch { /* column already exists */ }
        try {
            this.db.exec(`ALTER TABLE trades ADD COLUMN entry_fee REAL DEFAULT 0`);
        } catch { /* column already exists */ }
        try {
            this.db.exec(`ALTER TABLE trades ADD COLUMN exit_fee REAL DEFAULT 0`);
        } catch { /* column already exists */ }
        for (const column of ['modeled_execution_cost', 'modeled_funding_reserve']) {
            try { this.db.exec(`ALTER TABLE trades ADD COLUMN ${column} REAL DEFAULT 0`); }
            catch { /* column already exists */ }
        }
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN strategy_version TEXT`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN candidate_key TEXT`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN attribution_json TEXT`); } catch {}
        if (!this.db.prepare('PRAGMA table_info(trades)').all().some(column => column.name === 'paper_integrity_json')) {
            this.db.exec('ALTER TABLE trades ADD COLUMN paper_integrity_json TEXT');
        }
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN stop_loss REAL`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN take_profit REAL`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN trailing_stop_pct REAL`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN max_hold_ms INTEGER`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN mode TEXT`); } catch {}
        try { this.db.exec(`ALTER TABLE trades ADD COLUMN broker TEXT`); } catch {}
        this.paperFills = new PaperFillReceipts(this.db);

        // Create daily snapshots table
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS daily_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date TEXT UNIQUE NOT NULL,
                equity REAL NOT NULL,
                cash REAL,
                positions_count INTEGER,
                daily_pnl REAL,
                daily_trades INTEGER,
                cumulative_pnl REAL,
                max_drawdown_pct REAL,
                win_rate REAL,
                created_at TEXT DEFAULT (datetime('now'))
            )
        `);

        // Create cumulative trade totals table for permanent metric retention
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS cumulative_trade_totals (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                archived_trades_count INTEGER DEFAULT 0,
                archived_wins INTEGER DEFAULT 0,
                archived_losses INTEGER DEFAULT 0,
                archived_pnl REAL DEFAULT 0,
                archived_profit REAL DEFAULT 0,
                archived_loss REAL DEFAULT 0,
                updated_at TEXT DEFAULT (datetime('now'))
            );
            INSERT OR IGNORE INTO cumulative_trade_totals (id, archived_trades_count, archived_wins, archived_losses, archived_pnl, archived_profit, archived_loss)
            VALUES (1, 0, 0, 0, 0, 0, 0);
        `);

        // Create indexes
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);
            CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
            CREATE INDEX IF NOT EXISTS idx_trades_strategy ON trades(strategy);
            CREATE INDEX IF NOT EXISTS idx_trades_entry_time ON trades(entry_time);
            CREATE INDEX IF NOT EXISTS idx_snapshots_date ON daily_snapshots(date);
        `);

        // Create learning events table
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS learning_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type TEXT NOT NULL,
                description TEXT,
                strategy TEXT,
                metric_name TEXT,
                old_value REAL,
                new_value REAL,
                trigger_reason TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )
        `);

        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_learning_events_type ON learning_events(event_type);
            CREATE INDEX IF NOT EXISTS idx_learning_events_created ON learning_events(created_at);
        `);

        // Create lifecycle journal table for replayable autonomous decisions
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS trade_lifecycle_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lifecycle_id TEXT,
                trade_id INTEGER,
                order_id TEXT,
                symbol TEXT,
                stage TEXT NOT NULL,
                actor TEXT DEFAULT 'SOMA',
                status TEXT DEFAULT 'info',
                payload TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )
        `);

        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_lifecycle_id ON trade_lifecycle_events(lifecycle_id);
            CREATE INDEX IF NOT EXISTS idx_lifecycle_symbol ON trade_lifecycle_events(symbol);
            CREATE INDEX IF NOT EXISTS idx_lifecycle_stage ON trade_lifecycle_events(stage);
            CREATE INDEX IF NOT EXISTS idx_lifecycle_created ON trade_lifecycle_events(created_at);
            CREATE INDEX IF NOT EXISTS idx_lifecycle_stage_created ON trade_lifecycle_events(stage, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_learning_type_created ON learning_events(event_type, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_trades_status_exit ON trades(status, exit_time DESC);
            CREATE INDEX IF NOT EXISTS idx_trades_strategy_symbol_status_exit ON trades(strategy, symbol, status, exit_time DESC);
            CREATE INDEX IF NOT EXISTS idx_trades_identity_status_exit ON trades(symbol, strategy, strategy_version, status, exit_time DESC);
        `);

        // Prepare statements for performance
        this._stmts.insertTrade = this.db.prepare(`
            INSERT INTO trades (order_id, symbol, side, qty, entry_price, filled_price, expected_price, slippage_pct, strategy, strategy_version, candidate_key, attribution_json, regime, status, entry_time, signal_scores_json, entry_fee, stop_loss, take_profit, trailing_stop_pct, max_hold_ms, mode, broker)
            VALUES (@order_id, @symbol, @side, @qty, @entry_price, @filled_price, @expected_price, @slippage_pct, @strategy, @strategy_version, @candidate_key, @attribution_json, @regime, 'open', @entry_time, @signal_scores_json, @entry_fee, @stop_loss, @take_profit, @trailing_stop_pct, @max_hold_ms, @mode, @broker)
        `);

        this._stmts.updateSignalScores = this.db.prepare(`
            UPDATE trades SET signal_scores_json = @signal_scores_json WHERE id = @id AND signal_scores_json IS NULL
        `);

        this._stmts.updateTradeDca = this.db.prepare(`
            UPDATE trades SET
                qty = @qty,
                entry_price = @entry_price,
                filled_price = @filled_price,
                entry_fee = @entry_fee,
                attribution_json = COALESCE(@attribution_json, attribution_json)
            WHERE id = @id AND status = 'open'
        `);

        this._stmts.closeTrade = this.db.prepare(`
            UPDATE trades SET
                exit_price = @exit_price,
                pnl = @pnl,
                pnl_pct = @pnl_pct,
                status = 'closed',
                exit_time = @exit_time,
                exit_reason = @exit_reason,
                exit_fee = @exit_fee,
                modeled_execution_cost = @modeled_execution_cost,
                modeled_funding_reserve = @modeled_funding_reserve
            WHERE id = @id AND status = 'open'
        `);

        this._stmts.reconcileStaleTrade = this.db.prepare(`
            UPDATE trades SET status = 'reconciled', exit_time = @exit_time,
                exit_reason = @exit_reason
            WHERE id = @id AND status = 'open'
        `);

        this._stmts.insertSnapshot = this.db.prepare(`
            INSERT OR REPLACE INTO daily_snapshots (date, equity, cash, positions_count, daily_pnl, daily_trades, cumulative_pnl, max_drawdown_pct, win_rate)
            VALUES (@date, @equity, @cash, @positions_count, @daily_pnl, @daily_trades, @cumulative_pnl, @max_drawdown_pct, @win_rate)
        `);

        this._stmts.insertLifecycleEvent = this.db.prepare(`
            INSERT INTO trade_lifecycle_events (lifecycle_id, trade_id, order_id, symbol, stage, actor, status, payload)
            VALUES (@lifecycle_id, @trade_id, @order_id, @symbol, @stage, @actor, @status, @payload)
        `);
        this._stmts.insertLearningEvent = this.db.prepare(`
            INSERT INTO learning_events (event_type, description, strategy, metric_name, old_value, new_value, trigger_reason)
            VALUES (@event_type, @description, @strategy, @metric_name, @old_value, @new_value, @trigger_reason)
        `);

        console.log('[TradeLogger] SQLite initialized at', this.dbPath);
    }

    /**
     * Log a trade entry
     */
    logTradeEntry(trade, { returnFillReceipt = false, requirePaperReceipt = false } = {}) {
        if (!this.db) return null;

        const stopLoss = Number(trade.stopLoss ?? trade.stop_loss);
        const takeProfit = Number(trade.takeProfit ?? trade.take_profit);
        const trailingStopPct = Number(trade.trailingStopPct ?? trade.trailing_stop_pct);
        const maxHoldMs = Number(trade.maxHoldMs ?? trade.maxPositionAgeMs ?? trade.max_hold_ms);

        const observedEntry = Date.parse(trade.paperExecutionAt);
        const entry = {
            order_id: trade.orderId || null,
            symbol: trade.symbol,
            side: trade.side,
            qty: trade.qty,
            entry_price: trade.entryPrice || trade.filledPrice || 0,
            filled_price: trade.filledPrice || null,
            expected_price: trade.expectedPrice || null,
            slippage_pct: trade.slippagePct || null,
            strategy: trade.strategy || 'manual',
            strategy_version: trade.attribution?.strategyVersion || trade.strategyVersion || null,
            candidate_key: trade.attribution?.candidateKey || trade.candidateKey || null,
            attribution_json: trade.attribution ? JSON.stringify(trade.attribution) : null,
            regime: trade.regime || null,
            entry_time: trade.mode === 'paper' && Number.isFinite(observedEntry) && observedEntry <= Date.now()
                ? new Date(observedEntry).toISOString() : new Date().toISOString(),
            signal_scores_json: trade.signalScores ? JSON.stringify(trade.signalScores) : null,
            entry_fee: Number(trade.entryFee ?? trade.fee ?? 0) || 0,
            stop_loss: Number.isFinite(stopLoss) && stopLoss > 0 ? stopLoss : null,
            take_profit: Number.isFinite(takeProfit) && takeProfit > 0 ? takeProfit : null,
            trailing_stop_pct: Number.isFinite(trailingStopPct) && trailingStopPct > 0 ? trailingStopPct : null,
            max_hold_ms: Number.isFinite(maxHoldMs) && maxHoldMs > 0 ? Math.round(maxHoldMs) : null,
            mode: trade.mode || null,
            broker: trade.broker || null
        };
        const identity = trade.mode === 'paper' ? describePaperFill(entry.broker, trade.paperFill, 'entry') : null;
        const outcome = this.db.transaction(() => {
            const replay = identity && this.paperFills.repeat(identity);
            if (replay) return { receipt: replay };
            if (trade.mode === 'paper' && trade.paperFill && entry.order_id
                && this.db.prepare('SELECT 1 FROM trades WHERE lower(trim(order_id)) = lower(trim(?)) LIMIT 1').get(entry.order_id)) return null;
            const receipted = identity && validPaperFee(trade.paperFill) && validPaperFill(trade.paperFill, {
                symbol: entry.symbol, side: entry.side, qty: entry.qty, price: entry.filled_price, fee: entry.entry_fee, orderId: entry.order_id
            });
            if (requirePaperReceipt && !receipted) throw new Error('Mission entry has no valid simulated fill');
            if (trade.mode === 'paper' && Object.hasOwn(PAPER_PRODUCERS, entry.broker)) {
                entry.entry_fee = receipted ? trade.paperFill.fee : 0;
            }
            const result = this._stmts.insertTrade.run(entry);
            let receipt = null;
            if (trade.mode === 'paper' && trade.paperFill) {
                const row = { ...entry, id: Number(result.lastInsertRowid), status: 'open' };
                const stages = [];
                const producer = Object.hasOwn(PAPER_PRODUCERS, row.broker) ? PAPER_PRODUCERS[row.broker] : null;
                if (receipted) receipt = this.paperFills.apply(identity, { ...row, entry_fee: 0, exit_fee: 0 });
                if (receipt && completeIdentity(row) && trade.paperAdmission?.source === producer.admission && trade.paperAdmission?.admitted === true) {
                    const add = (stage, status, provenance) => appendPaperStage(stages, row, stage, status, row.entry_time, provenance);
                    add('proposal', 'proposed', { source: row.broker, signalSource: trade.attribution.signalSource, signal: trade.paperAdmission.signal, sourceProposalId: trade.paperAdmission.sourceProposalId });
                    add('approval', 'policy_not_human_approval', { source: producer.admission, decision: 'passed', checkedAt: trade.paperAdmission.checkedAt });
                    add('admission', 'admitted', trade.paperAdmission);
                    add('order', 'submitted_to_simulator', { orderId: trade.paperFill.orderId, requestedQty: trade.paperFill.requestedQty });
                    add('fill', trade.paperFill.status, { fill: trade.paperFill, feeReceipt: receipt });
                    add('position', 'opened', { qty: row.qty, entryPrice: row.filled_price });
                }
                if (requirePaperReceipt && (!receipt || !stages.length)) throw new Error('Mission entry has incomplete fill provenance');
                this._storePaperIntegrity(result.lastInsertRowid, { version: 1, feeReceiptVersion: 1, mode: 'paper', source: 'internal_paper_simulator',
                    incompleteReasons: [...(stages.length ? [] : ['entry_fill_admission_or_identity_missing']), ...(receipt ? [] : ['fee_receipt_missing'])],
                    costTreatment: producer?.costs, pnlTolerance: this.paperPnlTolerance, stages });
            }
            return { result, receipt };
        }).immediate();
        if (!outcome) return null;
        const { result, receipt } = outcome;
        if (!result) return returnFillReceipt ? receipt : null;
        const answer = returnFillReceipt ? receipt : result.lastInsertRowid;

        try {
            if (!this.recordEvidence) return answer;
            const evidenceType = trade.evidenceType || (trade.mode === 'paper' ? 'paper_trade' : 'manual_broker_order');
            marketEvidenceStore.append(evidenceType, {
                tradeId: result.lastInsertRowid,
                orderId: trade.orderId || null,
                symbol: trade.symbol,
                side: trade.side,
                qty: trade.qty,
                entryPrice: trade.entryPrice || trade.filledPrice || 0,
                filledPrice: trade.filledPrice || null,
                expectedPrice: trade.expectedPrice || null,
                slippagePct: trade.slippagePct || null,
                entryFee: Number(trade.entryFee ?? trade.fee ?? 0) || 0,
                strategy: trade.strategy || 'manual',
                attribution: trade.attribution || null,
                regime: trade.regime || null,
                mode: trade.mode || null,
                broker: trade.broker || null,
                status: 'open'
            }, {
                source: 'TradeLogger',
                symbol: trade.symbol,
                strategyId: trade.attribution?.strategyId || trade.strategy || 'manual',
                parentEvidenceIds: trade.attribution?.candidateId ? [trade.attribution.candidateId] : []
            });
        } catch {
            // Evidence logging is auxiliary; trade persistence remains authoritative.
        }

        return answer;
    }

    /**
     * Synchronize open trade row when a Smart DCA safety order (SO1/SO2) fills,
     * keeping SQLite qty, blended VWAP entry_price, and cumulative entry_fee accurate.
     */
    updateTradeDcaFill(tradeIdOrSymbol, dcaUpdate = {}) {
        if (!this.db || !this._stmts.updateTradeDca) return false;

        const outcome = this.db.transaction(() => {
            const bySymbol = typeof tradeIdOrSymbol === 'string' && isNaN(tradeIdOrSymbol);
            const openTrade = bySymbol
                ? this.db.prepare("SELECT * FROM trades WHERE symbol = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(tradeIdOrSymbol)
                : tradeIdOrSymbol == null ? null : this.paperFills.findTrade.get(tradeIdOrSymbol);
            if (!openTrade) return null;
            const integrity = readObject(openTrade.paper_integrity_json);
            const modern = openTrade.mode === 'paper' && (integrity.version === 1
                || dcaUpdate.paperFill || Object.hasOwn(PAPER_PRODUCERS, openTrade.broker));
            const f = dcaUpdate.paperFill;
            const identity = modern && describePaperFill(openTrade.broker, f, 'add');
            const replay = identity && this.paperFills.repeat(identity, openTrade);
            if (replay) return { receipt: replay };
            if (openTrade.status !== 'open') return null;
            if (modern && (bySymbol || !identity || integrity.feeReceiptVersion !== 1 || !integrity.stages?.length
                || !this.paperFills.covers(openTrade.id, integrity.stages)
                || !validPaperFee(f) || !validPaperFill(f, {
                    symbol: openTrade.symbol, side: openTrade.side, qty: f.filledQty, price: f.filledPrice, fee: f.fee
                }))) {
                this._storePaperIntegrity(openTrade.id, { ...integrity, incompleteReasons: [...new Set([
                    ...(integrity.incompleteReasons ?? []), 'fee_receipt_missing'
                ])] });
                return null;
            }
            const receipt = modern ? this.paperFills.apply(identity, openTrade) : null;
            const nextQty = modern ? openTrade.qty + f.filledQty : Number(dcaUpdate.qty ?? openTrade.qty);
            const nextEntryPrice = modern ? (openTrade.filled_price * openTrade.qty + f.filledPrice * f.filledQty) / nextQty
                : Number(dcaUpdate.entryPrice ?? openTrade.entry_price);
            const nextFilledPrice = modern ? nextEntryPrice : Number(dcaUpdate.filledPrice ?? nextEntryPrice);
            const nextEntryFee = receipt?.cumulativeEntryFeesAfter ?? (dcaUpdate.entryFee != null
                ? Number(dcaUpdate.entryFee) : Number(openTrade.entry_fee || 0) + Number(dcaUpdate.addedFee || 0));
            if (![nextQty, nextEntryPrice, nextEntryFee].every(Number.isFinite) || nextQty <= 0
                || nextEntryFee < (openTrade.entry_fee ?? 0)) throw new Error('Invalid DCA fee or position update');
            const attribution = readObject(openTrade.attribution_json);
            const nextAttributionJson = modern ? JSON.stringify({
                ...attribution, dcaSafetyOrdersFilled: integrity.stages.filter(stage => stage.stage === 'add_fill').length + 1
            }) : dcaUpdate.attribution ? JSON.stringify(dcaUpdate.attribution) : openTrade.attribution_json ? JSON.stringify({
                ...attribution, dcaSafetyOrdersFilled: dcaUpdate.safetyOrdersFilled ?? attribution.dcaSafetyOrdersFilled ?? 1
            }) : null;
            const update = this._stmts.updateTradeDca.run({
                id: openTrade.id,
                qty: nextQty,
                entry_price: nextEntryPrice,
                filled_price: nextFilledPrice,
                entry_fee: nextEntryFee,
                attribution_json: nextAttributionJson
            });
            if (update.changes !== 1) throw new Error('DCA update did not affect exactly one open trade');
            if (receipt) {
                const at = new Date().toISOString();
                appendPaperStage(integrity.stages, openTrade, 'add_order', 'submitted_to_simulator', at, { orderId: f.orderId, requestedQty: f.requestedQty });
                appendPaperStage(integrity.stages, openTrade, 'add_fill', f.status, at, { fill: f, feeReceipt: receipt });
                appendPaperStage(integrity.stages, openTrade, 'position_update', 'averaged', at, { qty: nextQty, entryPrice: nextEntryPrice });
                this._storePaperIntegrity(openTrade.id, integrity);
            }
            return { receipt, openTrade, nextQty, nextEntryPrice, nextEntryFee };
        }).immediate();
        if (!outcome) return false;
        const { receipt, openTrade, nextQty, nextEntryPrice, nextEntryFee } = outcome;
        if (!openTrade) return receipt;

        try {
            this.logLifecycleEvent({
                lifecycleId: dcaUpdate.lifecycleId || null,
                tradeId: openTrade.id,
                orderId: openTrade.order_id || null,
                symbol: openTrade.symbol,
                stage: 'dca_safety_fill',
                status: 'filled',
                payload: {
                    step: dcaUpdate.step || `SO${dcaUpdate.safetyOrdersFilled || 1}`,
                    addedQty: dcaUpdate.addedQty ?? null,
                    fillPrice: dcaUpdate.fillPrice ?? null,
                    blendedEntryPrice: nextEntryPrice,
                    totalQty: nextQty,
                    cumulativeEntryFee: nextEntryFee
                }
            });
        } catch {
            // Auxiliary lifecycle log
        }

        return receipt ? { ...receipt, positionQty: nextQty, positionEntryPrice: nextEntryPrice } : true;
    }

    /**
     * Log a trade exit (close an open trade)
     */
    logTradeExit(tradeIdOrSymbol, exitData, { returnFillReceipt = false } = {}) {
        if (!this.db) return false;
        const { changed, alreadyClosed, receipt, params } = this.db.transaction(
            () => this._closeTradeInTransaction(tradeIdOrSymbol, exitData)
        ).immediate();
        if (returnFillReceipt && !changed) return receipt ?? null;
        if (!changed) return alreadyClosed === true;

        try {
            if (this.recordEvidence) {
                const closedTrade = this.paperFills.findTrade.get(params.id);
                marketEvidenceStore.append('performance', {
                    tradeId: params.id, orderId: closedTrade.order_id, symbol: closedTrade.symbol,
                    strategy: closedTrade.strategy, exitPrice: params.exit_price, pnl: params.pnl,
                    pnlPct: params.pnl_pct, exitFee: params.exit_fee, exitReason: params.exit_reason,
                    status: 'closed', closedAt: params.exit_time
                }, { source: 'TradeLogger', symbol: closedTrade.symbol, strategyId: closedTrade.strategy });
            }
        } catch {
            // Non-blocking evidence mirror.
        }
        return returnFillReceipt ? receipt : true;
    }

    _closeTradeInTransaction(tradeIdOrSymbol, exitData) {
        const openTrade = typeof tradeIdOrSymbol === 'string' && isNaN(tradeIdOrSymbol)
            ? this.db.prepare("SELECT * FROM trades WHERE order_id = ? ORDER BY (status = 'open') DESC, id DESC LIMIT 1").get(tradeIdOrSymbol)
                ?? this.db.prepare("SELECT * FROM trades WHERE symbol = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(tradeIdOrSymbol)
            : tradeIdOrSymbol == null ? null : this.paperFills.findTrade.get(tradeIdOrSymbol);
        if (!openTrade) return {};
        const tradeId = openTrade.id;
        const paper = openTrade.mode === 'paper';
        const fill = exitData.paperFill;
        const identity = paper ? describePaperFill(openTrade.broker, fill, 'exit') : null;
        const replay = identity && this.paperFills.repeat(identity, openTrade);
        if (replay) return { receipt: replay, alreadyClosed: replay.action === 'duplicate_ignored' && openTrade.status === 'closed' };
        if (openTrade.status !== 'open') return { alreadyClosed: openTrade.status === 'closed' && !fill };

        const observedExit = Date.parse(exitData.paperExecutionAt);
        const closedAt = paper && Number.isFinite(observedExit) && observedExit >= Date.parse(openTrade.entry_time)
            && observedExit <= Date.now() ? new Date(observedExit).toISOString() : new Date().toISOString();
        const reportedPnl = exitData.pnl ?? null;
        const params = {
            id: tradeId,
            exit_price: exitData.exitPrice || 0,
            pnl: reportedPnl || 0,
            pnl_pct: exitData.pnlPct || 0,
            exit_time: closedAt,
            exit_reason: exitData.reason || 'manual',
            exit_fee: Number(exitData.exitFee ?? exitData.fee ?? 0) || 0,
            modeled_execution_cost: Number(exitData.modeledExecutionCost ?? 0) || 0,
            modeled_funding_reserve: Number(exitData.modeledFundingReserve ?? 0) || 0
        };
        const integrity = readObject(openTrade.paper_integrity_json);
        const modern = paper && integrity.version === 1;
        let receipt = null;
        if (paper && (modern || Object.hasOwn(PAPER_PRODUCERS, openTrade.broker))) {
            if (identity && validPaperFee(fill) && validPaperFill(fill, {
                symbol: openTrade.symbol, side: openTrade.side === 'buy' ? 'sell' : 'buy',
                qty: openTrade.qty, price: params.exit_price, fee: params.exit_fee
            })) receipt = this.paperFills.apply(identity, openTrade);
            params.exit_fee = receipt?.cumulativeExitFeesAfter ?? openTrade.exit_fee;
        }
        if (paper && (!Number.isFinite(params.exit_fee) || params.exit_fee < (openTrade.exit_fee ?? 0))) {
            throw new Error('Non-monotonic exit fee');
        }
        if (exitData.exitPrice && reportedPnl === null) {
            const direction = openTrade.side === 'buy' ? 1 : -1;
            params.pnl = (params.exit_price - openTrade.entry_price) * openTrade.qty * direction
                - Number(openTrade.entry_fee || 0) - params.exit_fee;
            params.pnl_pct = params.pnl / (openTrade.entry_price * openTrade.qty);
        }

        if (!paper) return { changed: this._stmts.closeTrade.run(params).changes === 1, params };
        const row = { ...openTrade, ...params, status: 'closed' };
        const accounting = reconcilePaperPnl(modern ? { ...row, paper_integrity_json: { ...integrity, reportedPnl } }
            : { ...row, pnl: reportedPnl });
        if (modern && Number.isFinite(accounting.calculatedPnl)) {
            params.pnl = row.pnl = accounting.calculatedPnl;
            params.pnl_pct = accounting.calculatedPnl / (row.filled_price * row.qty);
        }
        const saved = { ...integrity, ...accounting };
        const duplicate = !!row.order_id && this.db.prepare(
            'SELECT count(*) AS n FROM trades WHERE lower(trim(order_id)) = lower(trim(?))'
        ).get(row.order_id).n > 1;
        if (modern && saved.stages?.length && receipt) {
            const add = (stage, status, provenance) => appendPaperStage(saved.stages, row, stage, status, closedAt, provenance);
            add('exit_order', 'submitted_to_simulator', { orderId: fill.orderId, requestedQty: fill.requestedQty });
            add('exit_fill', fill.status, { fill, feeReceipt: receipt });
            add('close', 'closed', { reason: params.exit_reason });
            add('pnl_calculation', accounting.pnlReconciliationStatus, accounting);
            if (this.paperFills.covers(tradeId, saved.stages)
                && checkPaperChain({ ...row, paper_integrity_json: saved }, saved.stages, { beforeInclusion: true })) {
                const candidate = structuredClone(saved);
                appendPaperStage(candidate.stages, row, 'ledger_inclusion', 'included', closedAt, { source: 'paper_evidence_policy' });
                if (classifyPaperTrade({ ...row, paper_integrity_json: candidate }, { duplicate }).eligible) {
                    saved.stages = candidate.stages;
                }
            }
            if (saved.stages.at(-1).stage !== 'ledger_inclusion') add('ledger_inclusion', 'quarantined', { source: 'paper_evidence_policy' });
        }
        if (modern && !receipt) {
            saved.incompleteReasons = [...(saved.incompleteReasons || []), 'exit_fill_receipt_missing'];
        }
        const result = this._stmts.closeTrade.run(params);
        if (result.changes !== 1) throw new Error('Paper close did not affect exactly one open trade');
        const decision = classifyPaperTrade({ ...row, paper_integrity_json: saved }, { duplicate });
        saved.ledgerEligibility = decision.eligible ? 'included' : 'quarantined';
        saved.rejectionReasons = decision.reasons;
        this._storePaperIntegrity(tradeId, saved);
        return { changed: true, receipt, params };
    }

    closeTrade(tradeIdOrSymbol, exitData = {}) {
        return this.logTradeExit(tradeIdOrSymbol, exitData);
    }

    _storePaperIntegrity(id, evidence) {
        this.db.prepare('UPDATE trades SET paper_integrity_json = ? WHERE id = ?').run(JSON.stringify(evidence), id);
    }

    /**
     * Save daily equity snapshot
     */
    saveDailySnapshot(snapshot) {
        if (!this.db) return;

        const today = new Date().toISOString().split('T')[0];
        const stats = this.getStats();
        // daily_trades means trades closed TODAY — it was storing the all-time
        // count, which made the snapshot table's per-day columns meaningless.
        const todayTrades = this.getClosedTrades(1).length;

        this._stmts.insertSnapshot.run({
            date: snapshot.date || today,
            equity: snapshot.equity || 0,
            cash: snapshot.cash || 0,
            positions_count: snapshot.positionsCount || 0,
            daily_pnl: snapshot.dailyPnl || 0,
            daily_trades: todayTrades,
            cumulative_pnl: stats.totalPnl || 0,
            max_drawdown_pct: snapshot.maxDrawdownPct || 0,
            win_rate: stats.winRate || 0
        });
    }

    /**
     * Get all closed trades (for performance calculation)
     */
    getClosedTrades(days = null, { since = null } = {}) {
        if (!this.db) return [];

        let query = `SELECT * FROM trades WHERE status = 'closed'`;
        const params = [];

        if (days) {
            query += ` AND exit_time >= datetime('now', ?)`;
            params.push(`-${days} days`);
        }

        // Era cutoff: exclude trades earned under known-bad conditions (e.g. the
        // pre-2026-07-03 poisoned regime data) from stats used for promotion.
        if (since) {
            query += ` AND exit_time >= ?`;
            params.push(since);
        }

        query += ` ORDER BY exit_time ASC`;
        return auditStoredPaperFees(this.db.prepare(query).all(...params), this.paperFills.covers);
    }

    /**
     * Get open trades
     */
    getOpenTrades() {
        if (!this.db) return [];
        return this.db.prepare(`SELECT * FROM trades WHERE status = 'open' ORDER BY entry_time DESC`).all();
    }

    /**
     * Mark orphaned database rows without inventing an exit price or P&L. These
     * rows remain auditable but are excluded from closed-trade performance.
     */
    reconcileStaleOpenTrades({ activeOrderIds = [], maxAgeMs = 12 * 60 * 60 * 1000, now = Date.now() } = {}) {
        if (!this.db) return { reconciled: [], retained: [] };
        const guardianIds = typeof global.SOMA_PAPER_GUARDIAN?.getActiveOrderIds === 'function'
            ? global.SOMA_PAPER_GUARDIAN.getActiveOrderIds()
            : [];
        const active = new Set([...activeOrderIds, ...guardianIds].map(String));
        const reconciled = [];
        const retained = [];
        for (const trade of this.getOpenTrades()) {
            const hasGuardianTargets = (Number(trade.stop_loss) > 0 || Number(trade.take_profit) > 0)
                && (trade.mode || 'paper') === 'paper'
                && Boolean(global.SOMA_PAPER_GUARDIAN?.isRunning);
            const ageMs = now - new Date(trade.entry_time || trade.created_at || 0).getTime();
            if (active.has(String(trade.order_id || '')) || hasGuardianTargets || !Number.isFinite(ageMs) || ageMs < maxAgeMs) {
                retained.push(trade.id);
                continue;
            }
            this._stmts.reconcileStaleTrade.run({
                id: trade.id,
                exit_time: new Date(now).toISOString(),
                exit_reason: 'RUNTIME_POSITION_MISSING'
            });
            reconciled.push(trade.id);
        }
        return { reconciled, retained };
    }

    /**
     * Atomically move synthetic unit-test / smoke-test fixture rows out of the
     * authoritative `trades` ledger into `quarantined_test_trades` for audit preservation.
     */
    quarantineSyntheticTrades({ dryRun = false, reason = 'unit_test_ledger_pollution_oct2026' } = {}) {
        if (!this.db) this.initialize();
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS quarantined_test_trades (
                quarantined_at TEXT NOT NULL,
                quarantine_reason TEXT NOT NULL,
                original_id INTEGER PRIMARY KEY,
                row_json TEXT NOT NULL
            )
        `);

        const candidates = this.db.prepare(`
            SELECT * FROM trades
            WHERE exit_reason IN ('TEST_RESET', 'TEST_CLEANUP')
               OR LOWER(COALESCE(strategy, '')) = 'test'
               OR order_id LIKE 'partial_test_%'
               OR order_id LIKE 'loss_trade_%'
               OR order_id LIKE 'port_%'
               OR order_id LIKE 'held_%'
               OR order_id LIKE 'test_entry_%'
               OR order_id LIKE 'test_exit_%'
               OR (order_id LIKE 'mb_order_%' AND entry_time >= '2026-10-27' AND entry_time < '2026-10-29')
               OR (order_id LIKE 'pos_%' AND broker IS NULL AND COALESCE(entry_fee, 0) = 0 AND COALESCE(exit_fee, 0) = 0)
               OR (symbol = 'BTC-USD' AND entry_price < 1000 AND broker = 'autonomous_paper')
            ORDER BY id ASC
        `).all();

        const closedPnl = candidates
            .filter(r => r.status === 'closed')
            .reduce((sum, r) => sum + Number(r.pnl || 0), 0);

        if (dryRun || candidates.length === 0) {
            return {
                dryRun: Boolean(dryRun),
                quarantinedCount: candidates.length,
                quarantinedClosedPnl: Number(closedPnl.toFixed(4)),
                ids: candidates.map(r => r.id)
            };
        }

        const nowIso = new Date().toISOString();
        const insertQuarantine = this.db.prepare(`
            INSERT OR REPLACE INTO quarantined_test_trades (quarantined_at, quarantine_reason, original_id, row_json)
            VALUES (@quarantined_at, @quarantine_reason, @original_id, @row_json)
        `);
        const hasPaperFills = this.db.prepare(
            "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('paper_fills', 'paper_fill_fees', 'paper_fill_actions')"
        ).get().n === 3;
        const selectFills = hasPaperFills ? this.db.prepare('SELECT * FROM paper_fills WHERE trade_id = ?') : null;
        const deleteFillActions = hasPaperFills ? this.db.prepare('DELETE FROM paper_fill_actions WHERE fill_id IN (SELECT fill_id FROM paper_fills WHERE trade_id = ?)') : null;
        const deleteFillFees = hasPaperFills ? this.db.prepare('DELETE FROM paper_fill_fees WHERE fill_id IN (SELECT fill_id FROM paper_fills WHERE trade_id = ?)') : null;
        const deleteFills = hasPaperFills ? this.db.prepare('DELETE FROM paper_fills WHERE trade_id = ?') : null;
        const deleteTrade = this.db.prepare(`DELETE FROM trades WHERE id = ?`);

        const runQuarantine = this.db.transaction((rows) => {
            for (const row of rows) {
                const fills = selectFills ? selectFills.all(row.id) : [];
                insertQuarantine.run({
                    quarantined_at: nowIso,
                    quarantine_reason: reason,
                    original_id: row.id,
                    row_json: JSON.stringify(fills.length ? { ...row, _paperFills: fills } : row)
                });
                if (hasPaperFills) {
                    deleteFillActions.run(row.id);
                    deleteFillFees.run(row.id);
                    deleteFills.run(row.id);
                }
                deleteTrade.run(row.id);
            }
        });

        runQuarantine(candidates);
        return {
            dryRun: false,
            quarantinedCount: candidates.length,
            quarantinedClosedPnl: Number(closedPnl.toFixed(4)),
            ids: candidates.map(r => r.id)
        };
    }

    /**
     * Get aggregate stats
     */
    getStats(days = null, { since = null } = {}) {
        if (!this.db) return this._emptyStats();

        let archived = { archived_trades_count: 0, archived_wins: 0, archived_losses: 0, archived_pnl: 0, archived_profit: 0, archived_loss: 0 };
        try {
            if (days === null && since === null) {
                archived = this.db.prepare('SELECT * FROM cumulative_trade_totals WHERE id = 1').get() || archived;
            }
        } catch {}

        const trades = this.getClosedTrades(days, { since });
        if (trades.length === 0 && (archived.archived_trades_count || 0) === 0) return this._emptyStats();

        const wins = trades.filter(t => t.pnl > 0);
        const losses = trades.filter(t => t.pnl <= 0);
        const totalPnl = trades.reduce((sum, t) => sum + (t.pnl || 0), 0);
        const totalProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
        const totalLoss = losses.reduce((sum, t) => sum + Math.abs(t.pnl), 0);

        const totalTradesCount = trades.length + (archived.archived_trades_count || 0);
        const totalWinsCount = wins.length + (archived.archived_wins || 0);
        const totalLossesCount = losses.length + (archived.archived_losses || 0);
        const combinedPnl = totalPnl + (archived.archived_pnl || 0);
        const combinedProfit = totalProfit + (archived.archived_profit || 0);
        const combinedLoss = totalLoss + (archived.archived_loss || 0);

        return {
            totalTrades: totalTradesCount,
            wins: totalWinsCount,
            losses: totalLossesCount,
            winRate: totalTradesCount > 0 ? (totalWinsCount / totalTradesCount * 100) : 0,
            totalPnl: combinedPnl,
            totalProfit: combinedProfit,
            totalLoss: combinedLoss,
            avgWin: totalWinsCount > 0 ? combinedProfit / totalWinsCount : 0,
            avgLoss: totalLossesCount > 0 ? combinedLoss / totalLossesCount : 0,
            profitFactor: combinedLoss > 0 ? combinedProfit / combinedLoss : combinedProfit > 0 ? Infinity : 0,
            largestWin: wins.length > 0 ? Math.max(...wins.map(t => t.pnl)) : 0,
            largestLoss: losses.length > 0 ? Math.min(...losses.map(t => t.pnl)) : 0,
            avgSlippage: trades.filter(t => t.slippage_pct != null).length > 0
                ? trades.filter(t => t.slippage_pct != null).reduce((sum, t) => sum + t.slippage_pct, 0) / trades.filter(t => t.slippage_pct != null).length
                : 0
        };
    }

    /**
     * Get stats by strategy
     */
    getStatsByStrategy({ auditedOnly = false } = {}) {
        if (!this.db) return [];
        if (auditedOnly) {
            const included = auditPaperTrades(this.getClosedTrades(null)).included;
            const grouped = new Map();
            for (const row of included) {
                const key = row.strategy || 'unknown';
                let agg = grouped.get(key);
                if (!agg) {
                    agg = { strategy: key, total_trades: 0, wins: 0, losses: 0, sumPnl: 0, sumWin: 0, sumLoss: 0 };
                    grouped.set(key, agg);
                }
                const pnl = Number(row.pnl || 0);
                agg.total_trades += 1;
                agg.sumPnl += pnl;
                if (pnl > 0) {
                    agg.wins += 1;
                    agg.sumWin += pnl;
                } else {
                    agg.losses += 1;
                    agg.sumLoss += pnl;
                }
            }
            return Array.from(grouped.values()).map(g => ({
                strategy: g.strategy,
                total_trades: g.total_trades,
                wins: g.wins,
                losses: g.losses,
                total_pnl: Number(g.sumPnl.toFixed(2)),
                avg_pnl: Number((g.sumPnl / g.total_trades).toFixed(2)),
                avg_win: g.wins > 0 ? Number((g.sumWin / g.wins).toFixed(2)) : null,
                avg_loss: g.losses > 0 ? Number((g.sumLoss / g.losses).toFixed(2)) : null
            })).sort((a, b) => b.total_pnl - a.total_pnl);
        }

        return this.db.prepare(`
            SELECT
                strategy,
                COUNT(*) as total_trades,
                SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END) as wins,
                SUM(CASE WHEN pnl <= 0 THEN 1 ELSE 0 END) as losses,
                ROUND(SUM(pnl), 2) as total_pnl,
                ROUND(AVG(pnl), 2) as avg_pnl,
                ROUND(AVG(CASE WHEN pnl > 0 THEN pnl END), 2) as avg_win,
                ROUND(AVG(CASE WHEN pnl <= 0 THEN pnl END), 2) as avg_loss
            FROM trades
            WHERE status = 'closed'
            GROUP BY strategy
            ORDER BY total_pnl DESC
        `).all();
    }

    /**
     * Get daily equity curve
     */
    getEquityCurve(days = 30) {
        if (!this.db) return [];

        return this.db.prepare(`
            SELECT * FROM daily_snapshots
            WHERE date >= date('now', ?)
            ORDER BY date ASC
        `).all(`-${days} days`);
    }

    /**
     * Update signal scores on an already-logged trade (use when scores not available at entry time)
     */
    updateTradeSignalScores(tradeId, signalScores) {
        if (!this.db || !tradeId || !signalScores) return;
        this._stmts.updateSignalScores.run({
            id: tradeId,
            signal_scores_json: JSON.stringify(signalScores)
        });
    }

    /**
     * Get closed trades that have signal scores, with id > afterId, for bulk weight updates
     */
    getClosedTradesWithSignalScores(afterId = 0) {
        if (!this.db) return [];
        return this.db.prepare(`
            SELECT id, side, pnl, entry_price, qty, pnl_pct, signal_scores_json FROM trades
            WHERE status = 'closed' AND signal_scores_json IS NOT NULL AND id > ?
            ORDER BY exit_time ASC, id ASC
        `).all(afterId).map(row => ({
            id: row.id,
            side: row.side,
            // Historic callers mixed percent and fractional pnl_pct units.
            // Dollar P&L and entry notional are the authoritative net return.
            netReturn: row.entry_price > 0 && row.qty > 0 && Number.isFinite(row.pnl)
                ? row.pnl / (row.entry_price * row.qty) : null,
            pnl_pct: row.pnl_pct,
            signalScores: (() => { try { return JSON.parse(row.signal_scores_json); } catch { return null; } })()
        }));
    }

    /**
     * Get recent trades
     */
    getRecentTrades(limit = 20) {
        if (!this.db) return [];

        return this.db.prepare(`
            SELECT * FROM trades
            ORDER BY COALESCE(exit_time, entry_time) DESC
            LIMIT ?
        `).all(limit);
    }

    // ═══════════════════════════════════════════════════════════
    // LEARNING EVENTS
    // ═══════════════════════════════════════════════════════════

    /**
     * Log a learning event (strategy adjustment, parameter change, etc.)
     */
    logLearningEvent({ eventType, description, strategy = null, metricName = null, oldValue = null, newValue = null, triggerReason = null }) {
        if (!this.db) return null;

        try {
            const fingerprint = this._telemetryFingerprint('learning', { eventType, description, strategy, metricName, oldValue, newValue, triggerReason });
            if (this._isDuplicateTelemetry(fingerprint)) return null;
            const result = this._stmts.insertLearningEvent.run({
                event_type: eventType,
                description,
                strategy,
                metric_name: metricName,
                old_value: oldValue,
                new_value: newValue,
                trigger_reason: triggerReason
            });
            this._afterTelemetryWrite();
            return result.lastInsertRowid;
        } catch (err) {
            console.warn('[TradeLogger] Failed to log learning event:', err.message);
            return null;
        }
    }

    /**
     * Get recent learning events
     */
    getLearningEvents(limit = 10) {
        if (!this.db) return [];
        return this.db.prepare(`
            SELECT * FROM learning_events ORDER BY created_at DESC LIMIT ?
        `).all(limit);
    }

    /**
     * Get learning events by type
     */
    getLearningEventsByType(eventType, limit = 20) {
        if (!this.db) return [];
        return this.db.prepare(`
            SELECT * FROM learning_events WHERE event_type = ? ORDER BY created_at DESC LIMIT ?
        `).all(eventType, limit);
    }

    /**
     * Log a lifecycle event for audit replay: data, signal, guardrail, order, fill, close.
     */
    logLifecycleEvent({ lifecycleId = null, tradeId = null, orderId = null, symbol = null, stage, actor = 'SOMA', status = 'info', payload = {} }) {
        if (!this.db || !stage) return null;

        try {
            const durableStages = new Set(['order', 'order_submit', 'fill', 'entry', 'close', 'exit', 'reconcile', 'auto_promotion']);
            const fingerprint = this._telemetryFingerprint('lifecycle', { lifecycleId, tradeId, orderId, symbol, stage, actor, status, payload });
            if (!durableStages.has(String(stage).toLowerCase()) && this._isDuplicateTelemetry(fingerprint)) return null;
            const result = this._stmts.insertLifecycleEvent.run({
                lifecycle_id: lifecycleId,
                trade_id: tradeId,
                order_id: orderId,
                symbol,
                stage,
                actor,
                status,
                payload: JSON.stringify(payload || {})
            });
            this._afterTelemetryWrite();
            return result.lastInsertRowid;
        } catch (err) {
            console.warn('[TradeLogger] Failed to log lifecycle event:', err.message);
            return null;
        }
    }

    _telemetryFingerprint(kind, value) {
        return crypto.createHash('sha1').update(`${kind}:${JSON.stringify(value)}`).digest('hex');
    }

    _isDuplicateTelemetry(fingerprint, now = Date.now()) {
        if (!this.telemetryDedupeWindowMs) return false;
        const previous = this._telemetryFingerprints.get(fingerprint) || 0;
        this._telemetryFingerprints.set(fingerprint, now);
        if (this._telemetryFingerprints.size > 5000) {
            const cutoff = now - this.telemetryDedupeWindowMs;
            for (const [key, seenAt] of this._telemetryFingerprints) {
                if (seenAt < cutoff) this._telemetryFingerprints.delete(key);
            }
        }
        return now - previous < this.telemetryDedupeWindowMs;
    }

    _afterTelemetryWrite() {
        this._telemetryWrites++;
        if (this._telemetryWrites % 500 === 0) this.maintainTelemetry();
    }

    /** Keep the audit ledger replayable without allowing heartbeat noise to grow forever. */
    maintainTelemetry({ force = false, vacuum = false } = {}) {
        if (!this.db) return { lifecycleDeleted: 0, learningDeleted: 0 };
        const archiveDir = path.join(path.dirname(this.dbPath), 'archive');

        // Pre-prune archival: save lifecycle events into gzipped monthly files before deletion
        try {
            const cutoffRow = this.db.prepare(
                `SELECT id, created_at FROM trade_lifecycle_events ORDER BY id DESC LIMIT 1 OFFSET ?`
            ).get(this.telemetryRetention.lifecycleRows - 1);
            if (cutoffRow && cutoffRow.id > 0) {
                const oldRows = this.db.prepare(
                    `SELECT * FROM trade_lifecycle_events WHERE id < ? ORDER BY id ASC LIMIT 25000`
                ).all(cutoffRow.id);
                if (oldRows.length > 0) {
                    if (!fs.existsSync(archiveDir)) fs.mkdirSync(archiveDir, { recursive: true });
                    const monthMap = new Map();
                    for (const r of oldRows) {
                        const m = (r.created_at || '').slice(0, 7) || 'legacy';
                        if (!monthMap.has(m)) monthMap.set(m, []);
                        monthMap.get(m).push(JSON.stringify(r));
                    }
                    for (const [m, lines] of monthMap.entries()) {
                        const gz = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'));
                        fs.appendFileSync(path.join(archiveDir, `lifecycle-${m}.jsonl.gz`), gz);
                    }
                }
            }
        } catch (e) {
            console.warn('[TradeLogger] Telemetry archival notice:', e.message);
        }

        const prune = this.db.transaction(() => {
            const beforeLifecycle = this.db.prepare('SELECT COUNT(*) AS count FROM trade_lifecycle_events').get().count;
            const beforeLearning = this.db.prepare('SELECT COUNT(*) AS count FROM learning_events').get().count;
            this.db.prepare(`DELETE FROM trade_lifecycle_events WHERE id < COALESCE((SELECT id FROM trade_lifecycle_events ORDER BY id DESC LIMIT 1 OFFSET ?), 0)`)
                .run(this.telemetryRetention.lifecycleRows - 1);
            this.db.prepare(`DELETE FROM learning_events WHERE id < COALESCE((SELECT id FROM learning_events ORDER BY id DESC LIMIT 1 OFFSET ?), 0)`)
                .run(this.telemetryRetention.learningRows - 1);
            const afterLifecycle = this.db.prepare('SELECT COUNT(*) AS count FROM trade_lifecycle_events').get().count;
            const afterLearning = this.db.prepare('SELECT COUNT(*) AS count FROM learning_events').get().count;
            return { lifecycleDeleted: beforeLifecycle - afterLifecycle, learningDeleted: beforeLearning - afterLearning };
        });
        const result = prune();
        this.db.pragma('optimize');
        if (force) this.db.pragma('wal_checkpoint(TRUNCATE)');
        if (vacuum) {
            try { this.db.exec('VACUUM'); } catch {}
        }
        return result;
    }

    /**
     * Get recent lifecycle events for Mission Control audit and replay.
     */
    getLifecycleEvents({ limit = 100, lifecycleId = null } = {}) {
        if (!this.db) return [];
        const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
        const rows = lifecycleId
            ? this.db.prepare(`
                SELECT * FROM trade_lifecycle_events
                WHERE lifecycle_id = ?
                ORDER BY created_at DESC, id DESC
                LIMIT ?
            `).all(lifecycleId, safeLimit)
            : this.db.prepare(`
                SELECT * FROM trade_lifecycle_events
                ORDER BY created_at DESC, id DESC
                LIMIT ?
            `).all(safeLimit);

        return rows.map(row => {
            let payload = {};
            try { payload = row.payload ? JSON.parse(row.payload) : {}; } catch {}
            return { ...row, payload };
        });
    }

    _emptyStats() {
        return {
            totalTrades: 0, wins: 0, losses: 0, winRate: 0,
            totalPnl: 0, totalProfit: 0, totalLoss: 0,
            avgWin: 0, avgLoss: 0, profitFactor: 0,
            largestWin: 0, largestLoss: 0, avgSlippage: 0
        };
    }

    /**
     * Close database connection
     */
    close() {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }
}

// Singleton
const tradeLogger = new TradeLogger();
export { TradeLogger };
export default tradeLogger;
