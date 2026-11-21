import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MachineBSignalBridge } from '../server/finance/MachineBSignalBridge.js';
import { PaperPositionGuardian } from '../server/finance/PaperPositionGuardian.js';
import { AutonomousTrader } from '../server/finance/autonomousTrader.js';
import { MissionControlRuntime } from '../server/finance/MissionControlRuntime.js';
import marketRegimeDetector from '../server/finance/MarketRegimeDetector.js';
import { hollyPlaybookEngine } from '../server/finance/HollyPlaybookEngine.js';
import riskGateway from '../server/finance/RiskGateway.js';
import tradeLogger from '../server/finance/TradeLogger.js';
import simulator from '../server/finance/PaperExecutionSimulator.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-phase1-exec-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const defaultJournalPath = path.join(tempDir, 'mb_journal.jsonl');

let origRejectProb;
let origRiskConfigPath;
let origGlobalSomaTrading;
let origGlobalRegistry;
let origGlobalMission;

before(() => {
    origRejectProb = simulator.config.rejectProbability;
    origRiskConfigPath = riskGateway.configFilePath;
    origGlobalSomaTrading = global.SOMA_TRADING;
    origGlobalRegistry = global.SOMA_AUTONOMOUS_REGISTRY;
    origGlobalMission = global.SOMA_TRADING_MISSION;

    simulator.config.rejectProbability = 0;
    tradeLogger.useDatabasePath(tempDbPath, { recordEvidence: false });
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
});

after(() => {
    simulator.config.rejectProbability = origRejectProb;
    riskGateway.setHardHalt(false, null);
    riskGateway.configFilePath = origRiskConfigPath;
    global.SOMA_TRADING = origGlobalSomaTrading;
    global.SOMA_AUTONOMOUS_REGISTRY = origGlobalRegistry;
    global.SOMA_TRADING_MISSION = origGlobalMission;
    tradeLogger.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
    riskGateway.lastSymbolOrderTime.clear();
    riskGateway.submissionTimestamps = [];
    riskGateway.exitSubmissionTimestamps = [];
    riskGateway.pendingExposureUsd = 0;
    riskGateway.setHardHalt(false, null);
    tradeLogger.db.prepare('DELETE FROM trades').run();
});

test('Phase 1 (MachineBSignalBridge): enforces regime gate, 1-per-symbol cap, stop direction, spot long-only, 2%/5% defaults, and halted closes', async t => {
    const prevRegime = global.SOMA_TRADING;
    t.after(() => { global.SOMA_TRADING = prevRegime; });

    const bridge = new MachineBSignalBridge({
        journalPath: defaultJournalPath,
        enforceTradingIntent: true,
        maxOpenPerSymbol: 1,
        enforceRegimeGate: true
    });

    const runningIntent = () => ({ desiredState: 'running', autoResume: true, paperMissionEnabled: true, pausedSymbols: {} });

    // 1. CRASH and TRENDING_DOWN block buys
    for (const badRegime of ['CRASH', 'TRENDING_DOWN']) {
        const res = await bridge.handleIncomingSignal({
            type: 'market_signal',
            source: 'machine_b_sentinel',
            data: { symbol: 'BTC-USD', side: 'buy', quantity: 0.002, confidence: 0.85, metadata: { price: 80000, timestamp: Date.now() } }
        }, {
            getTradingIntent: runningIntent,
            regimeDetector: { getCachedRegimeInfo: () => ({ regime: badRegime }) }
        });
        assert.equal(res.ok, false);
        assert.equal(res.decision, 'REJECTED_REGIME_BLOCKED');
        assert.equal(res.regime, badRegime);
    }

    // 2. Spot crypto short disallowed
    const shortRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: { symbol: 'ETH-USD', side: 'sell', quantity: 0.05, confidence: 0.85, metadata: { price: 2500, timestamp: Date.now() } }
    }, {
        getTradingIntent: runningIntent,
        regimeDetector: { getCachedRegimeInfo: () => ({ regime: 'TRENDING_DOWN' }) }
    });
    assert.equal(shortRes.ok, false);
    assert.equal(shortRes.decision, 'REJECTED_SPOT_SHORT_DISALLOWED');

    // 3. Inverted stop loss rejected
    const badStopRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: { symbol: 'SOL-USD', side: 'buy', quantity: 1, confidence: 0.85, metadata: { price: 100, stopLoss: 105, timestamp: Date.now() } }
    }, {
        getTradingIntent: runningIntent,
        regimeDetector: { getCachedRegimeInfo: () => ({ regime: 'RANGING' }) }
    });
    assert.equal(badStopRes.ok, false);
    assert.equal(badStopRes.decision, 'REJECTED_INVALID_STOP_DIRECTION');

    // 4. RANGING allows buy with 2% SL / 5% TP defaults
    const openRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: { symbol: 'SOL-USD', side: 'buy', quantity: 1.5, confidence: 0.85, metadata: { price: 100, timestamp: Date.now() } }
    }, {
        getTradingIntent: runningIntent,
        regimeDetector: { getCachedRegimeInfo: () => ({ regime: 'RANGING' }) }
    });
    assert.equal(openRes.ok, true, JSON.stringify(openRes));
    assert.equal(openRes.decision, 'PAPER_EXECUTE');
    assert.ok(Math.abs(openRes.stopLoss - openRes.fillPrice * 0.98) < 1e-6);
    assert.ok(Math.abs(openRes.takeProfit - openRes.fillPrice * 1.05) < 1e-6);

    // 5. Second buy on same symbol blocked by maxOpenPerSymbol: 1
    riskGateway.lastSymbolOrderTime.clear();
    const dupRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: { symbol: 'SOL-USD', side: 'buy', quantity: 1.0, confidence: 0.90, metadata: { price: 101, timestamp: Date.now() + 5 } }
    }, {
        getTradingIntent: runningIntent,
        regimeDetector: { getCachedRegimeInfo: () => ({ regime: 'TRENDING_UP' }) }
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.decision, 'REJECTED_MAX_OPEN_PER_SYMBOL');

    // 6. Protective close still executes when RiskGateway is hard halted
    riskGateway.setHardHalt(true, 'Test hard halt');
    const closeRes = await bridge.handleIncomingSignal({
        type: 'market_signal',
        source: 'machine_b_sentinel',
        data: { symbol: 'SOL-USD', side: 'close', metadata: { price: 104, timestamp: Date.now() + 10 } }
    }, { getTradingIntent: () => ({ desiredState: 'stopped', autoResume: false, paperMissionEnabled: false }) });
    assert.equal(closeRes.ok, true, JSON.stringify(closeRes));
    assert.equal(closeRes.decision, 'PAPER_CLOSED');
});

test('Phase 1 (PaperPositionGuardian): records wins with { symbol, pnl } object and adopts unowned same-symbol rows', async t => {
    const prevReg = global.SOMA_AUTONOMOUS_REGISTRY;
    t.after(() => { global.SOMA_AUTONOMOUS_REGISTRY = prevReg; });

    // 1. Active session on BTC-USD owning tradeId 999 must NOT hide orphaned tradeId 100
    global.SOMA_AUTONOMOUS_REGISTRY = new Map([
        ['BTC-USD', { isRunning: true, _openPositions: [{ symbol: 'BTC-USD', tradeId: 999, orderId: 'auto_999' }] }]
    ]);
    const guardian = new PaperPositionGuardian({
        tradeLogger,
        simulator,
        riskGateway: null,
        quoteFetcher: async () => ({ price: 110, bid: 110, ask: 110.1, mid: 110, source: 'test' })
    });
    assert.equal(guardian._isActivelyManagedByRunningSession({ id: 999, order_id: 'auto_999', symbol: 'BTC-USD', broker: 'paper' }), true);
    assert.equal(guardian._isActivelyManagedByRunningSession({ id: 100, order_id: 'orphan_100', symbol: 'BTC-USD', broker: 'paper' }), false);

    // 2. Winning close passes { symbol, pnl } object to riskManager.recordTradeResult (not primitive number)
    const recorded = [];
    guardian.riskManager = { recordTradeResult: arg => recorded.push(arg) };
    const tradeId = tradeLogger.logTradeEntry({
        orderId: `pg_win_${Date.now()}`,
        symbol: 'ETH-USD',
        side: 'buy',
        qty: 0.1,
        entryPrice: 2000,
        filledPrice: 2000,
        expectedPrice: 2000,
        entryFee: 0.5,
        stopLoss: 1940,
        takeProfit: 2090,
        strategy: 'test_pg_win',
        regime: 'TRENDING_UP',
        mode: 'paper',
        broker: 'alpaca'
    });
    const tradeRow = tradeLogger.db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeId);
    const summary = await guardian._executePaperExit(tradeRow, { price: 2100, bid: 2100, ask: 2101, mid: 2100, source: 'test' }, { reason: 'PAPER_TAKE_PROFIT', triggerPrice: 2090, markPrice: 2100 }, Date.now());
    assert.ok(summary && summary.pnl > 0);
    assert.equal(recorded.length, 1);
    assert.equal(typeof recorded[0], 'object');
    assert.equal(recorded[0].symbol, 'ETH-USD');
    assert.ok(recorded[0].pnl > 0);
});

test('Phase 1 (AutonomousTrader): blocks Smart DCA safety orders during CRASH regime, entriesPaused, and hard halt', async t => {
    const prevTrading = global.SOMA_TRADING;
    const prevMission = global.SOMA_TRADING_MISSION;
    t.after(() => {
        global.SOMA_TRADING = prevTrading;
        global.SOMA_TRADING_MISSION = prevMission;
    });

    const trader = new AutonomousTrader();
    trader.paperMode = true;
    trader.symbol = 'BTC-USD';
    trader.config.dcaEnabled = true;
    trader.config.dcaSafety1DropPct = 0.01;
    trader._activeTradeConfig = { stopLossPct: 0.02, takeProfitPct: 0.05 };
    trader._paperPortfolio = {
        balance: 10000,
        positions: {
            'BTC-USD': {
                symbol: 'BTC-USD',
                qty: 0.35,
                entryPrice: 100,
                side: 'long',
                dca: { enabled: true, baseOrderPrice: 100, targetTotalQty: 1.0, safetyOrdersFilled: 0, maxSafetyOrders: 2, orders: [] }
            }
        },
        trades: []
    };

    const pos = trader._paperPortfolio.positions['BTC-USD'];

    // Blocked by CRASH regime
    global.SOMA_TRADING = { regimeDetector: { getCachedRegimeInfo: () => ({ regime: 'CRASH' }) } };
    await trader._managePositionUnlocked(pos, 98.5);
    assert.equal(pos.dca.safetyOrdersFilled, 0);
    assert.equal(trader.getDecisions(5)[0]?.category, 'DCA_BLOCKED');
    assert.equal(trader.getDecisions(5)[0]?.action, 'crash_regime_blocked');

    // Blocked by entriesPaused
    global.SOMA_TRADING = {};
    trader.config.entriesPaused = true;
    await trader._managePositionUnlocked(pos, 98.5);
    assert.equal(pos.dca.safetyOrdersFilled, 0);
    assert.equal(trader.getDecisions(5)[0]?.category, 'DCA_BLOCKED');
    assert.equal(trader.getDecisions(5)[0]?.action, 'entries_paused');

    // Blocked by RiskGateway hard halt
    trader.config.entriesPaused = false;
    riskGateway.setHardHalt(true, 'Test DCA halt');
    await trader._managePositionUnlocked(pos, 98.5);
    assert.equal(pos.dca.safetyOrdersFilled, 0);
    assert.equal(trader.getDecisions(5)[0]?.category, 'DCA_BLOCKED');
    assert.equal(trader.getDecisions(5)[0]?.action, 'risk_gateway_hard_halt');
});

test('Phase 1 (MissionControlRuntime): reads string market regime from getCachedRegimeInfo/getCachedRegime without collapsing to RANGING', async t => {
    const prevGetInfo = marketRegimeDetector.getCachedRegimeInfo;
    const prevGetCached = marketRegimeDetector.getCachedRegime;
    const prevGetTop = hollyPlaybookEngine.getTopStrategies;
    t.after(() => {
        marketRegimeDetector.getCachedRegimeInfo = prevGetInfo;
        marketRegimeDetector.getCachedRegime = prevGetCached;
        hollyPlaybookEngine.getTopStrategies = prevGetTop;
    });

    let requestedRegime = null;
    marketRegimeDetector.getCachedRegimeInfo = () => ({ regime: 'CRASH', confidence: 0.9 });
    marketRegimeDetector.getCachedRegime = () => 'CRASH';
    hollyPlaybookEngine.getTopStrategies = ({ regime }) => {
        requestedRegime = regime;
        return [{
            strategyId: 'holly_crash_guard',
            symbol: 'BTC-USD',
            regime,
            hollyScore: 0.8,
            metrics: { winRate: 0.6, profitFactor: 1.6, trades: 20 },
            compiledCandidate: { id: 'holly-1', key: 'BTC-USD|holly_crash_guard|holly-1', symbol: 'BTC-USD', compiledStrategy: { id: 'holly-1', dsl: {} } }
        }];
    };

    const mcr = new MissionControlRuntime();
    const active = mcr._hydrateFromHollyPlaybook({ persist: false, symbol: 'BTC-USD' });
    assert.equal(requestedRegime, 'CRASH');
    assert.equal(active.regime, 'CRASH');

    // Rejected candidate is refused even if returned by Holly
    hollyPlaybookEngine.getTopStrategies = () => [{
        strategyId: 'rejected_one',
        symbol: 'ETH-USD',
        state: 'rejected_in_simulation',
        compiledCandidate: { id: 'bad', state: 'rejected_in_simulation' }
    }];
    assert.equal(mcr._hydrateFromHollyPlaybook({ persist: false, symbol: 'ETH-USD' }), null);
});
