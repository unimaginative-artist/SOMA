import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import paperSimulator from '../server/finance/PaperExecutionSimulator.js';
import { auditPaperTrades, classifyPaperTrade } from '../server/finance/TradeEvidenceScope.js';
import { hashEvidence, readObject } from '../server/finance/PaperTradeIntegrity.js';
import TradingGuardrails from '../server/finance/TradingGuardrails.js';
import { BEE_CONFIGS } from '../server/trading/SomaBeeTradingEngine.js';
import { BeeAutonomicTuner } from '../server/trading/BeeAutonomicTuner.js';
import { EnterpriseRiskGate } from '../server/trading/EnterpriseRiskGate.js';
import { RSI_PARAMETERS, RSI_RULE_VERSION } from './trading/ClusterTradingSentinel.js';

const prepareHttp = async app => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, address: `127.0.0.1:${server.address().port}` };
};
const closeHttp = server => new Promise(resolve => server.close(resolve));
const cap = 125;
const intent = () => ({ desiredState: 'running', autoResume: true });
const quote = (bid, ask) => ({ bid, ask, quoteTimestamp: Date.now() });

export async function runPaperRoundTrips({ ledger, modules, run, controls, writeReceipt }) {
    assert.equal(process.env.SOMA_PAPER_RUN_MODE, 'round-trips');
    assert.equal(ledger.db.prepare('SELECT count(*) n FROM trades').get().n, 0);
    paperSimulator.config.rejectProbability = 0;
    const trader = new modules.mainTrader();
    trader.symbol = 'SOL-USD';
    trader.preset = 'standard_portfolio';
    trader.strategySelectionMode = 'manual';
    trader.paperMode = true;
    trader._runtimeSessionId = run.runId;
    trader.config = { ...trader.config, paperMode: true, forcePaper: true, liveTradingEnabled: false,
        maxPaperPositionUsd: cap, maxPaperTradeValue: cap, timeframe: '4H',
        strategyVersion: 'personal-smoke-v1', dcaEnabled: true, dcaBaseRatio: 0.35, dcaSafety1Ratio: 0.35,
        dcaSafety1DropPct: 0.012 };
    trader._paperPortfolio = { balance: 10000, positions: {}, trades: [] };
    trader._activeTradeConfig = { stopLossPct: 0.02, takeProfitPct: 0.05, trailingStopPct: 0.02 };

    const tuning = new BeeAutonomicTuner();
    tuning.loadState({ bizzy: { k1: 0.8, k2: 0.4, stopAtr: 2, targetAtr: 3 } });
    const beeRegime = { active: true, minConviction: 2 };
    const beeOptions = { minConviction: 2, riskPerTradePct: 0.02, maxLeverage: 0.25 };
    const beeHash = hashEvidence({ bee: BEE_CONFIGS.bizzy, tuning: tuning.getBeeAdjustments('bizzy'), regimePolicy: beeRegime, ...beeOptions });
    const fixturePrices = Object.freeze({ mainEntry: 100, mainAdd: 98.5, mainExit: 105, beeBid: 102, beeAsk: 103, beeExit: 109,
        machineBEntry: 101.23, machineBExit: 103, signedEntry: 2500, signedExit: 2550 });
    const spec = (broker, strategy, version, symbol, timeframe, source, parameterHash) =>
        ({ broker, strategy, version, symbol, timeframe, source, parameterHash, mode: 'paper', cap, database: run.database.path, runId: run.runId });
    const profiles = [
        spec('autonomous_paper', 'standard_portfolio', trader.config.strategyVersion, 'SOL-USD', '4H', 'autonomous_trader_rules', hashEvidence(trader.config)),
        spec('beebots_paper', 'beebots_bizzy', `bee-${hashEvidence({ parameterHash: beeHash, model: 'bee_algorithmic_fallback_v1' }).slice(0, 16)}`,
            'BTC-USD', '1H', 'beebots_algorithmic_fallback', beeHash),
        spec('machine_b_sentinel_bridge', 'rsi_divergence', 'personal-smoke-v1', 'SOL-USD', '1H', 'machine_b_sentinel',
            hashEvidence({ ruleVersion: RSI_RULE_VERSION, fixture: fixturePrices.machineBEntry, cap })),
        spec('isolated_paper_sandbox', 'rsi_divergence', `rsi-${RSI_PARAMETERS.slice(0, 16)}`, 'ETH-USDT-SWAP', '1h', 'isolated_rsi_fixture', RSI_PARAMETERS)
    ];
    const manifest = { runId: run.runId, releaseId: run.releaseId, database: run.database,
        controls, fixturePrices, fixtureHash: hashEvidence(fixturePrices), profiles: profiles.map(p => ({ ...p, settingsHash: hashEvidence(p) })),
        transport: { machineB: 'local WebSocket fixture; remote sender not exercised', signedRsi: 'actual sender and signed HTTP router on private loopback' } };
    writeReceipt('round-trip-manifest.json', manifest);

    // Reject writes outside the approved profile or beyond the one-position budget.
    ledger.db.function('paper_profile_allowed', (broker, strategy, version, symbol, attribution, mode, qty, price, orderId) => {
        const p = profiles.find(item => item.broker === broker);
        const a = readObject(attribution);
        return Number(!!p && mode === p.mode && strategy === p.strategy && version === p.version && symbol === p.symbol
            && a.timeframe === p.timeframe && a.signalSource === p.source && a.parameterHash === p.parameterHash
            && (broker === 'beebots_paper' ? a.runId === orderId : a.runId === run.runId)
            && Number.isFinite(qty * price) && qty > 0 && price > 0 && qty * price <= p.cap);
    });
    const check = 'paper_profile_allowed(NEW.broker,NEW.strategy,NEW.strategy_version,NEW.symbol,NEW.attribution_json,NEW.mode,NEW.qty,NEW.filled_price,NEW.order_id) <> 1';
    // A new connection without the profile function must also fail closed.
    ledger.db.exec(`
        CREATE TRIGGER paper_profile_entry BEFORE INSERT ON trades
        WHEN ${check} OR EXISTS(SELECT 1 FROM trades WHERE status = 'open' OR broker = NEW.broker)
        BEGIN SELECT RAISE(ABORT, 'outside pinned paper profile'); END;
        CREATE TRIGGER paper_profile_update BEFORE UPDATE ON trades
        WHEN ${check} BEGIN SELECT RAISE(ABORT, 'outside pinned paper profile'); END;
    `);
    const negative = ledger.db.prepare(`INSERT INTO trades
        (order_id, symbol, side, broker, strategy, strategy_version, attribution_json, mode, qty, filled_price)
        VALUES ('guard-probe', ?, 'buy', ?, ?, ?, ?, ?, ?, ?)`);
    const p = profiles[0];
    const attributes = { timeframe: p.timeframe, signalSource: p.source, parameterHash: p.parameterHash, runId: p.runId };
    for (const [mode, qty] of [['live', 1], ['paper', 2]]) {
        assert.throws(() => negative.run(p.symbol, p.broker, p.strategy, p.version, JSON.stringify(attributes), mode, qty, 100),
            /outside pinned paper profile/);
    }
    writeReceipt('ledger-gate.json', { runId: run.runId, liveRowRejected: true, overCapRowRejected: true, cap });
    const connection = ledger.db;

    const closeAndVerify = id => {
        assert.equal(ledger.db, connection, 'Ledger connection changed during paper acceptance');
        const row = ledger.getClosedTrades().find(r => r.id === id);
        assert.ok(row, `Trade ${id} did not close`);
        const result = classifyPaperTrade(row);
        assert.equal(result.eligible, true, JSON.stringify(result));
        const evidence = readObject(row.paper_integrity_json);
        const stages = evidence.stages;
        const fees = stages.filter(stage => stage.provenance?.feeReceipt).map(stage => stage.provenance.feeReceipt);
        const exit = stages.find(stage => stage.stage === 'exit_fill').provenance.fill;
        const counts = () => ['paper_fills', 'paper_fill_fees'].map(table => ledger.db.prepare(`SELECT count(*) n FROM ${table}`).get().n);
        const before = counts();
        const replay = ledger.logTradeExit(id, { paperFill: exit, exitPrice: exit.filledPrice, exitFee: exit.fee }, { returnFillReceipt: true });
        assert.equal(replay.action, 'duplicate_ignored');
        assert.equal(replay.feeApplied, 0);
        assert.equal(replay.cumulativeEntryFeesBefore, replay.cumulativeEntryFeesAfter);
        assert.equal(replay.cumulativeExitFeesBefore, replay.cumulativeExitFeesAfter);
        assert.deepEqual(counts(), before);
        assert.equal(ledger.getClosedTrades().find(r => r.id === id).pnl, row.pnl);
        const report = { runId: run.runId, tradeId: id, producer: row.broker, orderId: row.order_id,
            inclusionId: stages.at(-1).id, attribution: readObject(row.attribution_json),
            stages, fees, exitReplay: replay, ...result };
        writeReceipt(`round-trip-${id}.json`, report);
        console.log(JSON.stringify({ tradeId: id, producer: row.broker, inclusionId: report.inclusionId,
            pnl: result.accounting.calculatedPnl, fees: fees.length, eligible: result.eligible, replay: replay.action }));
        return report;
    };

    const outcomes = [];
    try {
        const { mainEntry, mainAdd, mainExit, beeBid, beeAsk, beeExit, machineBEntry, machineBExit, signedEntry, signedExit } = fixturePrices;
        await trader._executePaperOrder({ action: 'BUY', confidence: 0.85 }, { qty: 1 }, mainEntry);
        const position = trader._paperPortfolio.positions[trader.symbol];
        assert.ok(position?.tradeId, 'Main trader did not open an evidenced position');
        await trader._managePosition({ ...trader._openPositions[0] }, mainAdd);
        assert.equal(position.dca.safetyOrdersFilled, 1);
        const added = readObject(ledger.getOpenTrades()[0].paper_integrity_json).stages.find(s => s.stage === 'add_fill').provenance.fill;
        const topupReplay = ledger.updateTradeDcaFill(position.tradeId, { paperFill: added });
        assert.equal(topupReplay.action, 'duplicate_ignored');
        assert.equal(topupReplay.cumulativeEntryFeesAfter, position.fees);
        writeReceipt('main-addon-replay.json', topupReplay);
        await trader._closePosition(position, 'PAPER_SMOKE_EXIT', mainExit);
        outcomes.push(closeAndVerify(position.tradeId));

        const bees = new modules.beeBots({ tradeLogger: ledger, autonomicTuner: tuning, ...beeOptions,
            riskGate: new EnterpriseRiskGate({ maxTotalCryptoNotional: cap }),
            regimeAdapter: { getBeeAdjustments: () => beeRegime },
            prometheusBridge: { applyParametersToSwarm() {} },
            reporter: { postTradeOpen: async () => {}, postTradeClose: async () => {} } });
        const bee = bees.engine.openPosition('bizzy', 'LONG', { ...quote(beeBid, beeAsk), price: beeAsk,
            instId: 'BTC-USDT-SWAP', candleTimeframe: '1H', atr_14: 2 }, 3, { confidence: 0.9, isFallback: true });
        assert.ok(bee?.tradeId, 'BeeBots did not open an evidenced position');
        assert.ok(bees.engine.closePosition('bizzy', beeExit, 'PAPER_SMOKE_EXIT', quote(beeExit, beeExit + 1)));
        outcomes.push(closeAndVerify(bee.tradeId));

        // The main trader also used SOL; leave the shared entry cooldown intact.
        await delay(2100);
        const bridge = new modules.machineBReceiver({ maxOrderValueUsd: cap, enforceTradingIntent: true });
        const machine = await prepareHttp();
        const ws = new WebSocketServer({ server: machine.server, maxPayload: 4096 });
        ws.on('connection', peer => peer.on('message', async buffer => {
            try { peer.send(JSON.stringify(await bridge.handleIncomingSignal(JSON.parse(buffer), { getTradingIntent: intent }))); }
            catch (error) { peer.send(JSON.stringify({ error: error.message })); }
        }));
        const client = new WebSocket('ws://' + machine.address);
        let mb;
        try {
            await once(client, 'open');
            const send = async body => {
                const reply = once(client, 'message', { signal: AbortSignal.timeout(5000) });
                client.send(JSON.stringify({ type: 'market_signal', source: 'machine_b_sentinel', mode: 'paper', data: body }));
                return JSON.parse((await reply)[0]);
            };
            const metadata = { price: machineBEntry, stopLoss: 97.18, takeProfit: 103.13, strategy: 'rsi_divergence',
                strategyVersion: profiles[2].version, timeframe: '1H', ruleVersion: RSI_RULE_VERSION,
                runId: run.runId, parameterHash: profiles[2].parameterHash, timestamp: Date.now() };
            const input = { symbol: 'SOL-USD', side: 'buy', quantity: 0.5, confidence: 0.81, metadata };
            mb = await send(input);
            assert.equal(mb.decision, 'PAPER_EXECUTE', JSON.stringify(mb));
            assert.equal((await send(input)).duplicate, true);
            assert.equal((await send({ symbol: 'SOL-USD', side: 'close', metadata: { price: machineBExit, timestamp: Date.now() } })).decision, 'PAPER_CLOSED');
        } finally {
            client.terminate();
            for (const peer of ws.clients) peer.terminate();
            await new Promise(resolve => ws.close(resolve));
            await closeHttp(machine.server);
        }
        outcomes.push(closeAndVerify(mb.tradeId));

        const secret = randomBytes(32).toString('hex');
        const app = express();
        app.use(express.json({ limit: '8kb' }));
        let original;
        app.use('/api/finance/signal', (req, res, next) => {
            if (!original && req.method === 'POST') original = { body: req.body, key: req.get('x-soma-idempotency-key'), signature: req.get('x-soma-signature') };
            next();
        });
        app.use('/api/finance/signal', modules.signedIngress({ secret, journalPath: '/paper-run/signed-signal.jsonl', getTradingIntent: intent,
            tradeLogger: ledger, guardrails: new TradingGuardrails({ maxTradeValue: cap, requireMarketHours: false }) }));
        const signed = await prepareHttp(app);
        try {
            const sender = new modules.signedSender({ primaryHost: signed.address, localFallbackHost: signed.address,
                signalSecret: secret, token: 'isolated-only', sourceId: profiles[3].source });
            sender.runId = run.runId;
            const result = await sender.dispatchSignal({ symbol: profiles[3].symbol, signal: 'BUY', currentPrice: signedEntry, rsi: 29,
                atr: 10, divergence: 'BULLISH', confidence: 0.85 });
            assert.equal(result.receipt?.decision, 'PAPER_EXECUTE', JSON.stringify(result));
            const duplicate = await fetch('http://' + signed.address + '/api/finance/signal', { method: 'POST',
                headers: { 'content-type': 'application/json', 'x-soma-idempotency-key': original.key, 'x-soma-signature': original.signature },
                body: JSON.stringify(original.body), signal: AbortSignal.timeout(5000) }).then(response => response.json());
            assert.equal(duplicate.duplicate, true);
            const guardian = new modules.paperGuardian({ tradeLogger: ledger, defaultMaxHoldMs: 1000,
                quoteFetcher: async () => ({ ...quote(signedExit - 1, signedExit + 1), price: signedExit, mid: signedExit, source: 'isolated_fixture' }) });
            const exits = await guardian.evaluateNow({ now: Date.now() + 2000 });
            assert.equal(exits.closed.length, 1, JSON.stringify(exits));
            outcomes.push(closeAndVerify(ledger.getClosedTrades().find(row => row.broker === profiles[3].broker).id));
        } finally { await closeHttp(signed.server); }

        const audit = auditPaperTrades(ledger.getClosedTrades());
        assert.equal(audit.included.length, 4);
        assert.equal(audit.excluded.length, 0);
        assert.equal(ledger.getOpenTrades().length, 0);
        writeReceipt('round-trip-result.json', { runId: run.runId, status: 'passed_local_paper', producerCount: outcomes.length,
            inclusionIds: outcomes.map(o => o.inclusionId), brokerControlReceipts: controls.map(c => c.receiptId),
            closed: audit.included.length, quarantined: 0, remoteMachineBVerified: false, endedAt: new Date().toISOString() });
    } catch (error) {
        const audit = auditPaperTrades(ledger.getClosedTrades());
        writeReceipt('round-trip-result.json', { runId: run.runId, status: 'failed_stopped', error: error.message,
            completed: outcomes.map(o => o.producer), excluded: audit.excluded, open: ledger.getOpenTrades().map(row => row.id),
            endedAt: new Date().toISOString() });
        throw error;
    }
}
