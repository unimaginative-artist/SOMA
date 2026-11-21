import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-evidence-integrity-'));
process.env.SOMA_HOLLY_PLAYBOOK_PATH = path.join(sandbox, 'singleton-playbook.json');
const { HollyPlaybookEngine, CANONICAL_FLEET_CANDIDATES } = await import('../server/finance/HollyPlaybookEngine.js');
const { backtestBars } = await import('../server/finance/CompiledStrategyBacktester.js');
const { runSentinelCycle } = await import('../scripts/start_quant_sentinel.mjs');
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const entries = playbook => Object.values(playbook.playbook).flat();
const engine = name => new HollyPlaybookEngine({ playbookPath: path.join(sandbox, `${name}.json`) });
const winner = () => ({ ...structuredClone(CANONICAL_FLEET_CANDIDATES[0]),
    metrics: { winRate: 0.65, profitFactor: 2, maxDrawdownPct: 0.01, trades: 30 } });

test('seed recipes and missing sample sizes cannot become gate-passing evidence', () => {
    const holly = engine('seeds');
    assert.equal(entries(holly.currentPlaybook).length, 0);
    assert.equal(entries(holly.generateDailyPlaybook({ candidates: CANONICAL_FLEET_CANDIDATES })).length, 0);
    assert.equal(holly.scoreCandidate({ winRate: 0.8, profitFactor: 3, maxDrawdownPct: 0.01 }).passedAllGates, false);
    assert.equal(holly.scoreCandidate({ winRate: 0.8, profitFactor: 3, trades: 50 }).passedAllGates, false);
    assert.equal(holly.scoreCandidate({ ...winner().metrics, trades: 5.5 }).passedAllGates, false);
});

test('explicit evaluations are frozen without adding other canonical winners', () => {
    const holly = engine('explicit');
    const result = holly.generateDailyPlaybook({ candidates: [winner()] });
    assert.equal(entries(result).length, 1);
    assert.equal(entries(result)[0].symbol, 'ETH-USD');
    assert.equal(entries(result)[0].metricsSource, 'supplied_evaluation');
});

test('fresh zero-trade results replace an earlier winning playbook', async () => {
    const holly = engine('no-pass');
    holly.generateDailyPlaybook({ candidates: [winner()] });
    const bars = Array.from({ length: 300 }, (_, i) => ({
        timestamp: 1700000000000 + i * 3600000, open: 100, high: 101, low: 99, close: 100, volume: 1000
    }));
    const result = await holly.refreshFromLiveMarketData({ marketData: { getAlpacaCryptoBars: async () => bars } });
    assert.equal(entries(result).length, 0);
    assert.equal(holly.getTopStrategies().length, 0);
    assert.equal(entries(JSON.parse(fs.readFileSync(holly.playbookPath))).length, 0);
});

test('missing data and provider errors cannot retain prior winners', async () => {
    for (const [name, provider] of [['empty', async () => []], ['error', async () => { throw new Error('offline'); }]]) {
        const holly = engine(name);
        holly.generateDailyPlaybook({ candidates: [winner()] });
        const result = await holly.refreshFromLiveMarketData({ marketData: { getAlpacaCryptoBars: provider } });
        assert.equal(entries(result).length, 0);
    }
});

test('measured winners carry actual backtest metrics and historical evidence', async () => {
    const holly = engine('measured');
    const candidate = winner();
    candidate.compiledCandidate.compiledStrategy.dsl.entry = {
        mode: 'trend', direction: 'long_only', fastWindow: 4, slowWindow: 8, minMomentum: 0.001
    };
    const bars = Array.from({ length: 400 }, (_, i) => {
        const close = 100 * 1.005 ** i;
        return { timestamp: 1700000000000 + i * 3600000,
            open: close, high: close * 1.001, low: close * 0.999, close, volume: 1000 };
    });
    const expected = backtestBars({ bars, candidate: candidate.compiledCandidate, tradeStartIndex: 200 });
    assert.ok(expected.totalPnl > 0 && expected.trades >= 5);
    // A dramatic still-forming candle must not change the measured result.
    const incomplete = { ...bars.at(-1), timestamp: Date.now(), close: 1 };
    const result = await holly.refreshFromLiveMarketData({ candidates: [candidate],
        marketData: { getAlpacaCryptoBars: async () => [...bars, incomplete] } });
    const [entry] = entries(result);
    assert.ok(entry, 'measured positive candidate should pass');
    assert.equal(entries(result).length, 1);
    assert.equal(entry.metrics.trades, expected.trades);
    assert.equal(entry.evidence.netPnl, expected.totalPnl);
    assert.equal(entry.evidence.kind, 'historical_split_not_prospective');
    assert.equal(entry.evidence.splitBar, bars[200].timestamp);
});

test('legacy seed playbooks and invalid expiration timestamps are rejected', () => {
    const holly = engine('legacy');
    const result = holly.generateDailyPlaybook({ candidates: [winner()] });
    fs.writeFileSync(holly.playbookPath, JSON.stringify({ ...result, version: '2.1.0' }));
    assert.equal(holly.loadLatestPlaybook(), null);
    fs.writeFileSync(holly.playbookPath, JSON.stringify({ ...result, expiresAt: 'not-a-date' }));
    assert.equal(holly.loadLatestPlaybook(), null);
});

test('audit agrees with dashboard provenance exclusions and exposes omitted rows', () => {
    const dbPath = path.join(sandbox, 'audit.db');
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE trades (id INTEGER PRIMARY KEY, symbol TEXT, strategy TEXT, strategy_version TEXT,
        side TEXT, qty REAL, entry_price REAL, entry_time TEXT, exit_time TEXT, status TEXT, pnl REAL,
        entry_fee REAL, exit_fee REAL, exit_reason TEXT, attribution_json TEXT);
        CREATE TABLE trade_lifecycle_events (id INTEGER PRIMARY KEY, symbol TEXT, stage TEXT, status TEXT,
        payload TEXT, created_at TEXT);`);
    const insert = db.prepare(`INSERT INTO trades (id,symbol,strategy,status,pnl,entry_time,exit_time,attribution_json)
        VALUES (?,?,?,'closed',?,'2026-09-01','2026-09-02',?)`);
    insert.run(1, 'BTC-USD', 'spot_trend', -4, '{}');
    insert.run(2, 'ETH-USD', 'beebots_boozy', 21.51, '{}');
    insert.run(3, 'ETH-USD', 'beebots_boozy', 3,
        JSON.stringify({ source: 'soma_beebots', mode: 'paper', strategyId: 'beebots_boozy' }));
    db.close();
    const auditPath = fileURLToPath(new URL('../scripts/audit-paper-trading.mjs', import.meta.url));
    const report = JSON.parse(execFileSync(process.execPath, [auditPath, '--db', dbPath], { encoding: 'utf8' }));
    assert.equal(report.overall.closedTrades, 0);
    assert.equal(report.evidenceScope.provenance.legacy_excluded, 3);
    assert.equal(report.evidenceScope.rawClosedTrades, 3);
    assert.deepEqual(report.evidenceScope.excludedTrades.map(t => t.id), [1, 2, 3]);
    assert.ok(report.evidenceScope.excludedTrades.every(t => t.reasons.includes('missing_explicit_paper_mode')));
});

test('quant sentinel reports rolling historical simulations without accumulating fake fills', async () => {
    const reportPath = path.join(sandbox, 'quant-research-latest.json');
    const evaluate = async () => [{ pair: 'BTC-USDT-SWAP', trades: [{ net_pnl: 4.25 }, { net_pnl: -1 }] }];
    for (let i = 0; i < 2; i++) {
        const result = await runSentinelCycle({ evaluate, reportPath, verbose: false });
        assert.equal(result.success, true);
        assert.equal(result.liveExecution, false);
        assert.equal(result.simulatedClosedTrades, 2);
        assert.equal(result.simulatedNetPnl, 3.25);
        assert.equal(result.realizedPnl, undefined);
        assert.equal(result.newTrades, undefined);
    }
    const report = JSON.parse(fs.readFileSync(reportPath));
    assert.equal(report.evidenceClass, 'historical_dry_run');
    assert.equal(report.mode, 'research_only');
    const failed = await runSentinelCycle({ reportPath, verbose: false,
        evaluate: async () => [{ trades: [{ net_pnl: NaN }] }] });
    assert.equal(failed.success, false);
    assert.equal(JSON.parse(fs.readFileSync(reportPath)).summary.simulatedNetPnl, 3.25);
});
