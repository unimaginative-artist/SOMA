import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import exchangeCredentials from './ExchangeCredentialsService.js';

const DEFAULT_LEDGER = path.join(process.cwd(), 'data', 'trading', 'microstructure-snapshots.jsonl');

function normalizeSymbol(value = '') {
    return String(value).toUpperCase().replace('-', '/');
}

function timestamp(value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function depth(levels = [], count = 5) {
    return levels.slice(0, count).reduce((sum, level) => sum + Number(level?.p || 0) * Number(level?.s || 0), 0);
}

export function summarizeMicrostructure({ symbol, quote, trade, orderbook, sampledAt = Date.now() } = {}) {
    const bid = Number(quote?.bp ?? quote?.bid_price ?? orderbook?.b?.[0]?.p);
    const ask = Number(quote?.ap ?? quote?.ask_price ?? orderbook?.a?.[0]?.p);
    const mid = bid > 0 && ask >= bid ? (bid + ask) / 2 : Number(trade?.p || 0);
    const bidDepth5Usd = depth(orderbook?.b || []);
    const askDepth5Usd = depth(orderbook?.a || []);
    const totalDepth = bidDepth5Usd + askDepth5Usd;
    return {
        schemaVersion: 1,
        symbol: String(symbol).replace('/', '-'),
        sampledAt,
        source: 'alpaca_crypto_us_latest',
        bid: Number.isFinite(bid) ? bid : null,
        ask: Number.isFinite(ask) ? ask : null,
        mid: Number.isFinite(mid) ? mid : null,
        spreadBps: mid > 0 && ask >= bid ? ((ask - bid) / mid) * 10000 : null,
        bidDepth5Usd,
        askDepth5Usd,
        orderBookImbalance: totalDepth > 0 ? (bidDepth5Usd - askDepth5Usd) / totalDepth : 0,
        lastTradePrice: Number(trade?.p || trade?.price || 0) || null,
        lastTradeSize: Number(trade?.s || trade?.size || 0) || null,
        quoteTimestamp: timestamp(quote?.t || quote?.timestamp) || null,
        tradeTimestamp: timestamp(trade?.t || trade?.timestamp) || null,
        orderbookTimestamp: timestamp(orderbook?.t || orderbook?.timestamp) || null
    };
}

export class TradingMicrostructurePipeline {
    constructor({ ledgerPath = DEFAULT_LEDGER, fetchImpl = globalThis.fetch, credentialsProvider = null, ringSize = 250 } = {}) {
        this.ledgerPath = ledgerPath;
        this.fetchImpl = fetchImpl;
        this.ringSize = ringSize;
        this._latestBySymbol = new Map();
        this._ringBufferBySymbol = new Map();
        this._hydratedTail = false;
        this.credentialsProvider = credentialsProvider || (() => exchangeCredentials.loadCredentials('alpaca_paper')
            || exchangeCredentials.loadCredentials('alpaca_live') || exchangeCredentials.loadCredentials('alpaca'));
    }

    _canonSymbol(symbol = '') {
        return String(symbol).toUpperCase().replace('/', '-');
    }

    _ingestRows(rows = []) {
        for (const row of rows) {
            if (!row?.symbol) continue;
            const sym = this._canonSymbol(row.symbol);
            const prev = this._latestBySymbol.get(sym);
            if (!prev || Number(row.sampledAt || 0) >= Number(prev.sampledAt || 0)) {
                this._latestBySymbol.set(sym, row);
            }
            let ring = this._ringBufferBySymbol.get(sym);
            if (!ring) {
                ring = [];
                this._ringBufferBySymbol.set(sym, ring);
            }
            ring.push(row);
            if (ring.length > this.ringSize) {
                ring.splice(0, ring.length - this.ringSize);
            }
        }
    }

    _hydrateTailSyncIfNeeded() {
        if (this._hydratedTail) return;
        this._hydratedTail = true;
        try {
            if (!fsSync.existsSync(this.ledgerPath)) return;
            const stat = fsSync.statSync(this.ledgerPath);
            if (stat.size <= 0) return;
            const readBytes = Math.min(stat.size, 256 * 1024); // Read only last 256KB tail
            const fd = fsSync.openSync(this.ledgerPath, 'r');
            try {
                const buf = Buffer.alloc(readBytes);
                fsSync.readSync(fd, buf, 0, readBytes, Math.max(0, stat.size - readBytes));
                const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
                // Skip first line if we started mid-file (may be truncated JSON)
                const startIdx = stat.size > readBytes ? 1 : 0;
                const parsed = [];
                for (let i = startIdx; i < lines.length; i++) {
                    try { parsed.push(JSON.parse(lines[i])); } catch {}
                }
                this._ingestRows(parsed);
            } finally {
                fsSync.closeSync(fd);
            }
        } catch {
            // Non-fatal tail hydration
        }
    }

    /**
     * Fast 0ms in-memory lookup of the freshest L2 microstructure snapshot for a symbol.
     */
    getLatestSnapshot(symbol, { maxAgeMs = 20 * 60_000 } = {}) {
        if (!symbol) return null;
        this._hydrateTailSyncIfNeeded();
        const sym = this._canonSymbol(symbol);
        const snap = this._latestBySymbol.get(sym);
        if (!snap) return null;
        const ageMs = Date.now() - Number(snap.sampledAt || 0);
        if (maxAgeMs > 0 && (!Number.isFinite(ageMs) || ageMs > maxAgeMs)) return null;
        return snap;
    }

    getRecentSnapshots(symbol, limit = 50) {
        if (!symbol) return [];
        this._hydrateTailSyncIfNeeded();
        const sym = this._canonSymbol(symbol);
        const ring = this._ringBufferBySymbol.get(sym) || [];
        return ring.slice(-Math.max(1, limit));
    }

    async _get(endpoint, symbols) {
        const credentials = this.credentialsProvider?.();
        if (!credentials?.apiKey || !credentials?.secretKey) throw new Error('Alpaca credentials unavailable');
        const query = new URLSearchParams({ symbols: symbols.map(normalizeSymbol).join(',') });
        const response = await this.fetchImpl(`https://data.alpaca.markets/v1beta3/crypto/us/latest/${endpoint}?${query}`, {
            headers: { 'APCA-API-KEY-ID': credentials.apiKey, 'APCA-API-SECRET-KEY': credentials.secretKey },
            signal: AbortSignal.timeout(10_000)
        });
        if (!response.ok) throw new Error(`Alpaca ${endpoint} HTTP ${response.status}`);
        return response.json();
    }

    async sample(symbols = []) {
        const unique = [...new Set(symbols.map(value => String(value).toUpperCase()))];
        if (!unique.length) return { sampled: 0, rows: [] };
        const [quotes, trades, books] = await Promise.all([
            this._get('quotes', unique), this._get('trades', unique), this._get('orderbooks', unique)
        ]);
        const sampledAt = Date.now();
        const rows = unique.map(symbol => {
            const key = normalizeSymbol(symbol);
            return summarizeMicrostructure({
                symbol,
                quote: quotes?.quotes?.[key],
                trade: trades?.trades?.[key],
                orderbook: books?.orderbooks?.[key],
                sampledAt
            });
        });
        this._ingestRows(rows);
        await fs.mkdir(path.dirname(this.ledgerPath), { recursive: true });
        await fs.appendFile(this.ledgerPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
        this._sampleCount = (this._sampleCount || 0) + rows.length;
        if (this._sampleCount >= 2500) {
            this._sampleCount = 0;
            this.compact().catch(() => {});
        }
        return { sampled: rows.length, rows };
    }

    /**
     * Compacts the active microstructure ledger:
     * - Keeps the most recent records within `retentionDays` (default 30) or at least `keepMinRows` (default 20,000).
     * - Archives older records into append-friendly monthly gzipped JSONL files:
     *   `data/trading/archive/microstructure-YYYY-MM.jsonl.gz`.
     * - Performs atomic swap via temp file + rename to prevent data corruption.
     */
    async compact({ retentionDays = 30, keepMinRows = 20_000, archiveDir = null } = {}) {
        if (!fsSync.existsSync(this.ledgerPath)) {
            return { compacted: false, reason: 'file_not_found', kept: 0, archived: 0 };
        }

        const stats = await fs.stat(this.ledgerPath);
        if (stats.size < 1024 * 1024) {
            return { compacted: false, reason: 'file_small', sizeBytes: stats.size };
        }

        const targetArchiveDir = archiveDir || path.join(path.dirname(this.ledgerPath), 'archive');
        await fs.mkdir(targetArchiveDir, { recursive: true });

        const cutoffTime = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
        const tempLedgerPath = path.join(path.dirname(this.ledgerPath), `microstructure-snapshots.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);

        const fileStream = fsSync.createReadStream(this.ledgerPath, { encoding: 'utf8' });
        const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

        const keptLines = [];
        const archiveBatches = new Map();
        let totalCount = 0;

        for await (const line of rl) {
            if (!line.trim()) continue;
            totalCount++;
            let sampledAt = 0;
            try {
                const match = line.match(/"sampledAt":\s*(\d+)/);
                sampledAt = match ? Number(match[1]) : 0;
            } catch {
                sampledAt = 0;
            }

            if (sampledAt >= cutoffTime) {
                keptLines.push(line);
            } else {
                const d = new Date(sampledAt || Date.now());
                const monthKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
                if (!archiveBatches.has(monthKey)) archiveBatches.set(monthKey, []);
                archiveBatches.get(monthKey).push(line);
            }
        }

        // If cutoff kept fewer than keepMinRows, reclaim the tail of the older rows
        if (keptLines.length < keepMinRows && totalCount > keepMinRows) {
            const needed = keepMinRows - keptLines.length;
            const sortedMonths = [...archiveBatches.keys()].sort();
            while (needed > 0 && sortedMonths.length > 0) {
                const latestMonth = sortedMonths[sortedMonths.length - 1];
                const monthLines = archiveBatches.get(latestMonth) || [];
                const moveCount = Math.min(needed, monthLines.length);
                const moved = monthLines.splice(monthLines.length - moveCount, moveCount);
                keptLines.unshift(...moved);
                if (monthLines.length === 0) archiveBatches.delete(latestMonth);
                break;
            }
        }

        let archivedCount = 0;
        for (const [monthKey, lines] of archiveBatches.entries()) {
            if (!lines.length) continue;
            const archiveFilePath = path.join(targetArchiveDir, `microstructure-${monthKey}.jsonl.gz`);
            const gzPayload = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'));
            await fs.appendFile(archiveFilePath, gzPayload);
            archivedCount += lines.length;
        }

        const tempWriteStream = fsSync.createWriteStream(tempLedgerPath, { encoding: 'utf8' });
        for (const line of keptLines) {
            tempWriteStream.write(line + '\n');
        }
        await new Promise((resolve, reject) => {
            tempWriteStream.end(resolve);
            tempWriteStream.on('error', reject);
        });

        await fs.rename(tempLedgerPath, this.ledgerPath);
        const newStats = await fs.stat(this.ledgerPath);

        return {
            compacted: true,
            totalRowsBefore: totalCount,
            keptRows: keptLines.length,
            archivedRows: archivedCount,
            originalSizeBytes: stats.size,
            newSizeBytes: newStats.size,
            archiveDir: targetArchiveDir
        };
    }

    async read({ symbol = null, limit = 20_000 } = {}) {
        try {
            const rows = (await fs.readFile(this.ledgerPath, 'utf8')).split(/\r?\n/).filter(Boolean)
                .slice(-Math.max(1, limit)).map(line => JSON.parse(line));
            return symbol ? rows.filter(row => row.symbol === String(symbol).toUpperCase()) : rows;
        } catch { return []; }
    }

    async readArchive({ monthKey = null, symbol = null, archiveDir = null } = {}) {
        try {
            const targetArchiveDir = archiveDir || path.join(path.dirname(this.ledgerPath), 'archive');
            let files = [];
            if (monthKey) {
                const target = path.join(targetArchiveDir, `microstructure-${monthKey}.jsonl.gz`);
                if (fsSync.existsSync(target)) files.push(target);
            } else if (fsSync.existsSync(targetArchiveDir)) {
                files = (await fs.readdir(targetArchiveDir))
                    .filter(f => f.startsWith('microstructure-') && f.endsWith('.jsonl.gz'))
                    .sort()
                    .map(f => path.join(targetArchiveDir, f));
            }
            const allRows = [];
            for (const file of files) {
                const buffer = await fs.readFile(file);
                const decompressed = zlib.gunzipSync(buffer).toString('utf8');
                const rows = decompressed.split(/\r?\n/).filter(Boolean).map(line => {
                    try { return JSON.parse(line); } catch { return null; }
                }).filter(Boolean);
                if (symbol) {
                    const normSym = String(symbol).toUpperCase();
                    allRows.push(...rows.filter(r => r.symbol === normSym));
                } else {
                    allRows.push(...rows);
                }
            }
            return allRows;
        } catch { return []; }
    }

    async enrichBars({ symbol, bars = [], timeframeMs = 3_600_000 } = {}) {
        const snapshots = await this.read({ symbol });
        if (!snapshots.length) return bars;
        let cursor = 0;
        return bars.map(bar => {
            const barTime = timestamp(bar.timestamp ?? bar.time);
            while (cursor + 1 < snapshots.length && snapshots[cursor + 1].sampledAt <= barTime) cursor++;
            const snapshot = snapshots[cursor];
            if (!snapshot || snapshot.sampledAt > barTime || barTime - snapshot.sampledAt > timeframeMs * 2) return bar;
            return {
                ...bar,
                bid: snapshot.bid,
                ask: snapshot.ask,
                spreadBps: snapshot.spreadBps,
                orderBookImbalance: snapshot.orderBookImbalance,
                microstructureSource: snapshot.source
            };
        });
    }
}

export default new TradingMicrostructurePipeline();
