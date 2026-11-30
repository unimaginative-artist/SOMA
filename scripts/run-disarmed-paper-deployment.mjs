import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';

const build = '/paper-build';
const state = '/paper-run';
const database = state + '/trades.db';
const socket = state + '/status.sock';
const hash = content => createHash('sha256').update(content).digest('hex');
if (process.cwd() !== state || process.env.SOMA_TRADES_DB_PATH !== database
    || fs.existsSync('/mnt/c') || fs.existsSync('/run/WSL') || process.env.WSL_INTEROP
    || !process.env.SOMA_PAPER_HOST_NET || fs.readlinkSync('/proc/self/ns/net') === process.env.SOMA_PAPER_HOST_NET
    || Object.keys(process.env).some(key => /KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD/.test(key))) {
    throw new Error('Disarmed deployment requires a private filesystem, private network and no credentials');
}
const status = fs.readFileSync('/proc/self/status', 'utf8');
if (!/^CapEff:\s+0+$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status)) {
    throw new Error('Disarmed deployment requires no effective capabilities or new privileges');
}
const manifest = JSON.parse(fs.readFileSync(build + '/build-manifest.json', 'utf8'));
if (hash(JSON.stringify(manifest.files)) !== manifest.releaseId || process.versions.node !== manifest.nodeVersion) {
    throw new Error('Invalid source manifest or runtime version');
}
for (const [file, expected] of Object.entries(manifest.files)) {
    if (file.includes('..') || !/^[a-zA-Z0-9_@./-]+$/.test(file) || file.startsWith('/')
        || hash(fs.readFileSync(build + '/' + file)) !== expected) throw new Error(`Build integrity failure: ${file}`);
}
if (fs.existsSync(database) || fs.existsSync(socket)) throw new Error('A new disposable state directory is required');
fs.mkdirSync(state + '/.soma', { mode: 0o700 });
fs.writeFileSync(state + '/.soma/notifications.json',
    JSON.stringify({ discordWebhookUrl: null, dailyReview: { enabled: false } }), { flag: 'wx', mode: 0o600 });

const ledger = (await import('../server/finance/TradeLogger.js')).default;
ledger.initialize();
const resolvedDb = ledger.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
if (resolvedDb !== database) throw new Error('Unexpected database path');
const databaseStat = fs.statSync(database);
const receiptTables = ledger.db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('paper_fills', 'paper_fill_fees', 'paper_fill_actions') ORDER BY name"
).all().map(row => row.name);
if (receiptTables.length !== 3) throw new Error('Paper fee receipt migration is missing');

const modules = {
    mainTrader: (await import('../server/finance/autonomousTrader.js')).AutonomousTrader,
    beeBots: (await import('../server/trading/SomaBeeService.js')).SomaBeeService,
    machineBReceiver: (await import('../server/finance/MachineBSignalBridge.js')).MachineBSignalBridge,
    signedIngress: (await import('../server/finance/SignedSignalRouter.js')).createSignalRouter,
    signedSender: (await import('./trading/ClusterTradingSentinel.js')).ClusterTradingSentinel,
    paperGuardian: (await import('../server/finance/PaperPositionGuardian.js')).PaperPositionGuardian
};
if (Object.values(modules).some(value => typeof value !== 'function')) throw new Error('Expected production entrypoint missing');

const producerModules = Object.fromEntries(Object.keys(modules).map(name => [name, 'loaded_not_started']));
const oneShot = process.env.SOMA_PAPER_RUN_MODE === 'round-trips';
const run = {
    runId: randomUUID(), releaseId: manifest.releaseId, baseRevision: manifest.baseRevision, pid: process.pid,
    codeHashesVerified: Object.keys(manifest.files).length, startedAt: new Date().toISOString(),
    profile: oneShot ? 'isolated_paper_round_trips' : 'paper_disarmed', mode: 'paper',
    executionEnabled: false, oneShotPaperFixture: oneShot, liveTradingEnabled: false,
    brokerOrderPlacement: 'disabled_no_handler', automaticPromotion: 'disabled_no_worker_or_handler',
    deployedAcceptance: false, database: { path: resolvedDb, device: databaseStat.dev, inode: databaseStat.ino, receiptTables },
    producerModules,
    pending: ['pinned_producer_profiles', 'isolated_upstream_routing', 'round_trip_acceptance']
};
const writeReceipt = (file, data) => fs.writeFileSync(state + '/' + file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const respond = (res, statusCode, data) => {
    res.writeHead(statusCode, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
};

// There are no execution handlers, timers, or promotion workers in this profile.
const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; }
    catch { return respond(res, 400, { reason: 'invalid_request_target', handlerInvoked: false }); }
    if (req.method === 'GET' && pathname === '/status') {
        const count = ledger.db.prepare('SELECT count(*) AS n FROM trades').get().n;
        return respond(res, 200, { ...run, storedTrades: count });
    }
    const brokerRoute = /^\/api\/(alpaca|binance|hyperliquid|exchange)(?:\/|$)/.test(pathname) || pathname === '/api/finance/execute';
    const promotionRoute = /^\/api\/mission-control\/(tier|promotion|sim-to-live)(?:\/|$)/.test(pathname);
    const reason = brokerRoute ? 'broker_order_placement_disabled'
        : promotionRoute ? 'automatic_promotion_disabled' : 'paper_execution_disarmed';
    const denial = { receiptId: randomUUID(), runId: run.runId, at: new Date().toISOString(), reason, handlerInvoked: false };
    try {
        writeReceipt('denial-' + denial.receiptId + '.json', denial);
        return respond(res, 403, denial);
    } catch {
        return respond(res, 503, { reason: 'denial_receipt_unavailable', handlerInvoked: false });
    }
});
server.listen(socket, () => {
    fs.chmodSync(socket, 0o600);
    writeReceipt('deployment-receipt.json', run);
    console.log(JSON.stringify(run));
});
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => { ledger.close(); process.exit(0); }));
}

if (oneShot) {
    await once(server, 'listening');
    try {
        const links = execFileSync('/usr/sbin/ip', ['-o', 'link', 'show'], { encoding: 'utf8' }).trim();
        if (links.includes('\n') || !/^\d+: lo: <[^>]*\bUP\b/.test(links)) throw new Error('Only isolated loopback may be active');
        const route = execFileSync('/usr/sbin/ip', ['route', 'show', 'table', 'main'], { encoding: 'utf8' }).trim();
        const ipv6 = execFileSync('/usr/sbin/ip', ['-6', 'route', 'show', 'table', 'main'], { encoding: 'utf8' }).trim();
        if (route || ipv6) throw new Error('An external route exists in the acceptance namespace');
        const request = pathname => new Promise((resolve, reject) => {
            const req = http.request({ socketPath: socket, path: pathname, method: 'POST' }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', part => { body += part; });
                res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(body) }));
            });
            req.on('error', reject);
            req.end();
        });
        const controls = await Promise.all(['/api/alpaca/order', '/api/binance/order', '/api/hyperliquid/order',
            '/api/mission-control/promotion/evaluate', '/api/mission-control/tier'].map(request));
        if (controls.some((a, i) => a.status !== 403 || a.handlerInvoked !== false || !a.receiptId
            || a.reason !== (i < 3 ? 'broker_order_placement_disabled' : 'automatic_promotion_disabled'))) {
            throw new Error('Broker or promotion control did not fail closed');
        }
        const { runPaperRoundTrips } = await import('./paper-round-trips.mjs');
        await runPaperRoundTrips({ ledger, modules, run, controls, writeReceipt });
    } finally {
        await new Promise(resolve => server.close(resolve));
        ledger.close();
    }
}
