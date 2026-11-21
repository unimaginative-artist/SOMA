import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BeeRegimeAdapter } from '../server/trading/BeeRegimeAdapter.js';
import { SomaBeeTradingEngine } from '../server/trading/SomaBeeTradingEngine.js';
import { SomaBeeService } from '../server/trading/SomaBeeService.js';
import { BeePrometheusBridge, computeAuditedDrawdownPct } from '../server/trading/BeePrometheusBridge.js';
import { BeeLearningBridge } from '../server/trading/BeeLearningBridge.js';
import { BeeAutonomicTuner } from '../server/trading/BeeAutonomicTuner.js';
import riskGateway from '../server/finance/RiskGateway.js';
import tradeLogger from '../server/finance/TradeLogger.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-phase2-bees-'));
const tempDbPath = path.join(tempDir, 'trades.db');
const tempLedgerPath = path.join(tempDir, 'bee_ledger.json');
let origRiskConfigPath;

before(() => {
    origRiskConfigPath = riskGateway.configFilePath;
    riskGateway.configFilePath = path.join(tempDir, 'risk-gateway-config.json');
    tradeLogger.useDatabasePath(tempDbPath, { recordEvidence: false });
});

after(() => {
    riskGateway.setHardHalt(false, null);
    riskGateway.configFilePath = origRiskConfigPath;
    tradeLogger.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
    riskGateway.setHardHalt(false, null);
    tradeLogger.db.prepare('DELETE FROM trades').run();
    try { fs.unlinkSync(tempLedgerPath); } catch {}
});

test('Phase 2 (BeeRegimeAdapter): prioritizes CRASH and VOLATILE over htfTrend', () => {
    const crashAdapter = new BeeRegimeAdapter({ detector: { getRegime: () => ({ regime: 'CRASH' }) } });
    assert.equal(crashAdapter.getCurrentRegime('BTC-USDT-SWAP', { htfTrend: 'BULLISH' }), 'CRASH');

    const volAdapter = new BeeRegimeAdapter({ detector: { getRegime: () => ({ regime: 'VOLATILE' }) } });
    assert.equal(volAdapter.getCurrentRegime('ETH-USDT-SWAP', { htfTrend: 'RANGING' }), 'VOLATILE');

    const calmAdapter = new BeeRegimeAdapter({ detector: { getRegime: () => ({ regime: 'RANGING' }) } });
    assert.equal(calmAdapter.getCurrentRegime('SOL-USDT-SWAP', { htfTrend: 'BULLISH' }), 'TRENDING_UP');
});

test('Phase 2 (SomaBeeTradingEngine): blocks stale snapshots & hard halts, preserves conviction/confidence, and conserves capital', () => {
    const engine = new SomaBeeTradingEngine({
        ledgerPath: tempLedgerPath,
        tradeLogger: null,
        autonomicTuner: new BeeAutonomicTuner(),
        prometheusBridge: { applyParametersToSwarm: () => false },
        regimeAdapter: new BeeRegimeAdapter({ detector: { getRegime: () => ({ regime: 'TRENDING_UP' }) } })
    });

    const baseMarket = {
        instId: 'BTC-USDT-SWAP',
        price: 85000,
        bid: 84995,
        ask: 85005,
        atr_14: 250,
        atr_pct: 0.3,
        htfTrend: 'BULLISH'
    };
    const laya = { choice: 'LONG', conviction: 3, confidence: 0.87, probabilities: { LONG: 0.87, SHORT: 0.05, HOLD: 0.08 } };

    // Stale quote refused
    assert.equal(engine.openPosition('bizzy', 'LONG', { ...baseMarket, stale: true }, 3, laya), null);

    // RiskGateway hard halt refused
    riskGateway.setHardHalt(true, 'Phase 2 halt test');
    assert.equal(engine.openPosition('bizzy', 'LONG', baseMarket, 3, laya), null);
    riskGateway.setHardHalt(false, null);

    // Valid open -> close preserves conviction + confidence
    const pos = engine.openPosition('bizzy', 'LONG', baseMarket, 3, laya);
    assert.ok(pos);
    const closed = engine.closePosition('bizzy', 85500, 'TAKE_PROFIT', { ...baseMarket, bid: 85495, ask: 85505 });
    assert.ok(closed);
    assert.equal(closed.conviction, 3);
    assert.equal(closed.entryConviction, 3);
    assert.equal(closed.confidence, 0.87);
});

test('Phase 2 (BeeLearningBridge): bounded simplex projection strictly respects [0.15, 0.50] and sums to 1.0', () => {
    const bridge = new BeeLearningBridge({ minTradesForBandit: 5, minCapitalShare: 0.15, maxCapitalShare: 0.50 });
    const trades = [
        ...Array.from({ length: 10 }, () => ({ bee: 'bizzy', rMultiple: 3.5 })),
        ...Array.from({ length: 10 }, () => ({ bee: 'boozy', rMultiple: -1.5 })),
        ...Array.from({ length: 10 }, () => ({ bee: 'breezy', rMultiple: -1.5 }))
    ];
    const { weights, isBanditActive } = bridge.computeCapitalWeights(trades);
    assert.equal(isBanditActive, true);
    for (const k of ['bizzy', 'boozy', 'breezy']) {
        assert.ok(weights[k] >= 0.15 && weights[k] <= 0.50, `weight out of bounds for ${k}: ${weights[k]}`);
    }
    const sum = weights.bizzy + weights.boozy + weights.breezy;
    assert.ok(Math.abs(sum - 1.0) < 0.002, `weights sum must equal 1.0, got ${sum}`);
});

test('Phase 2 (TradeLogger): quarantineSyntheticTrades removes leaked BeeBot pos_* and $100 BTC rows safely', () => {
    // 1. Leaked BeeBot test row (pos_*, broker NULL, 0 fees)
    tradeLogger.logTradeEntry({
        orderId: `pos_test_bee_${Date.now()}`,
        symbol: 'BTC-USD',
        side: 'buy',
        qty: 0.01,
        entryPrice: 86000,
        filledPrice: 86000,
        entryFee: 0,
        strategy: 'beebots_bizzy',
        mode: 'paper',
        broker: null
    });
    // 2. Leaked $100 BTC test row (autonomous_paper)
    tradeLogger.logTradeEntry({
        orderId: `paper_test_btc_${Date.now()}`,
        symbol: 'BTC-USD',
        side: 'buy',
        qty: 0.35,
        entryPrice: 100.08,
        filledPrice: 100.08,
        entryFee: 0.1,
        strategy: 'standard_portfolio',
        mode: 'paper',
        broker: 'autonomous_paper'
    });
    // 3. Normal real BTC row (must NOT be quarantined)
    const realId = tradeLogger.logTradeEntry({
        orderId: `paper_real_btc_${Date.now()}`,
        symbol: 'BTC-USD',
        side: 'buy',
        qty: 0.003,
        entryPrice: 65000,
        filledPrice: 65000,
        entryFee: 0.5,
        strategy: 'vortex',
        mode: 'paper',
        broker: 'autonomous_paper'
    });

    const dry = tradeLogger.quarantineSyntheticTrades({ dryRun: true });
    assert.equal(dry.quarantinedCount, 2);

    const exec = tradeLogger.quarantineSyntheticTrades({ dryRun: false, reason: 'test_cleanup' });
    assert.equal(exec.quarantinedCount, 2);

    const remaining = tradeLogger.db.prepare('SELECT id FROM trades').all();
    assert.deepEqual(remaining.map(r => r.id), [realId]);
});

test('Phase 2b (SomaBeeService): autoProofGated unlocks only bees with passing OKX holdout metrics and ignores candles artifacts', async () => {
    const proofDir = fs.mkdtempSync(path.join(tempDir, 'okx-proof-'));
    const intentPath = path.join(proofDir, 'trading-intent.json');
    fs.writeFileSync(intentPath, JSON.stringify({
        desiredState: 'stopped',
        autoResume: false,
        paperMissionEnabled: true
    }));

    // 1. Failing OKX holdout research -> tick() must skip without calling engine.tick()
    const failFile = path.join(proofDir, 'okx-research-1000-fail.json');
    fs.writeFileSync(failFile, JSON.stringify({
        bees: {
            bizzy: { holdout: { metrics: { trades: 14, totalPnl: -15.5, profitFactor: 0.66, maxDrawdown: 0.08 } } },
            boozy: { holdout: { metrics: { trades: 8, totalPnl: 4.2, profitFactor: 1.40, maxDrawdown: 0.04 } } }, // too few trades
            breezy: { holdout: { metrics: { trades: 18, totalPnl: 5.0, profitFactor: 1.05, maxDrawdown: 0.06 } } } // PF < 1.10
        }
    }));

    const engineTickCalls = [];
    const stubEngine = {
        state: { bees: {} },
        on: () => {},
        regimeAdapter: { getCurrentRegime: () => 'RANGING' },
        riskGate: { getRiskSummary: () => ({}) },
        getPortfolioSummary: () => ({ equity: 1000 }),
        prometheusBridge: null,
        tick: async (opts) => {
            engineTickCalls.push(opts);
            return { ok: true, opts };
        }
    };
    const stubReporter = {
        connect: async () => {},
        destroy: async () => {},
        on: () => {},
        reportEntry: async () => {},
        reportExit: async () => {}
    };

    // Unconfigured manual service remains strict when trading-intent is stopped
    const manualService = new SomaBeeService({
        intentPath,
        researchDir: proofDir,
        engine: stubEngine,
        reporter: stubReporter
    });
    await assert.rejects(() => manualService.start(), /stopped/i);

    const service = new SomaBeeService({
        intentPath,
        researchDir: proofDir,
        research: true,
        autoProofGated: true,
        tickIntervalMs: 60_000,
        engine: stubEngine,
        reporter: stubReporter
    });

    const skipRes = await service.tick();
    assert.equal(skipRes?.skipped, true);
    assert.equal(skipRes?.reason, 'awaiting_okx_holdout_proof');
    assert.equal(engineTickCalls.length, 0);

    // 2. Newer OKX holdout research where ONLY breezy passes (+ a candles file with newer mtime that must be ignored)
    const passFile = path.join(proofDir, 'okx-research-2000-pass.json');
    fs.writeFileSync(passFile, JSON.stringify({
        bees: {
            bizzy: { holdout: { metrics: { trades: 16, totalPnl: -10, profitFactor: 0.75, maxDrawdown: 0.09 } } },
            boozy: { holdout: { metrics: { trades: 15, totalPnl: 22, profitFactor: 1.35, maxDrawdown: 0.22 } } }, // DD > 0.15
            breezy: { holdout: { metrics: { trades: 20, totalPnl: 18.4, profitFactor: 1.42, maxDrawdown: 0.06 } } }
        }
    }));
    const nowSec = Math.floor(Date.now() / 1000);
    fs.utimesSync(failFile, nowSec - 60, nowSec - 60);
    fs.utimesSync(passFile, nowSec + 10, nowSec + 10);

    const decoyCandles = path.join(proofDir, 'okx-research-2000-breezy-candles.json');
    fs.writeFileSync(decoyCandles, JSON.stringify({ candles: [1, 2, 3] }));
    fs.utimesSync(decoyCandles, nowSec + 30, nowSec + 30);

    const passRes = await service.tick();
    assert.equal(passRes?.ok, true);
    assert.equal(engineTickCalls.length, 1);
    assert.deepEqual(engineTickCalls[0], { allowEntries: true, allowedBees: ['breezy'] });
    assert.deepEqual(service.getStatus().autoProofGating?.qualifiedBees, ['breezy']);

    // 3. Disabling paperMissionEnabled halts auto-proof-gated ticks too
    fs.writeFileSync(intentPath, JSON.stringify({
        desiredState: 'stopped',
        autoResume: false,
        paperMissionEnabled: false
    }));
    const pausedRes = await service.tick();
    assert.equal(pausedRes?.skipped, true);
    assert.equal(pausedRes?.reason, 'trading_intent_stopped');
    assert.equal(engineTickCalls.length, 1);

    await service.startAutoProofGated({ bootDelayMs: 60_000 });
    assert.equal(service.isRunning, true);
    await service.stop();
    if (service.bootTimer) clearTimeout(service.bootTimer);
});

test('Phase 2b (BeePrometheusBridge): computes continuous audited equity drawdown (null only when 0 audited trades)', () => {
    const ledgerDir = fs.mkdtempSync(path.join(tempDir, 'bridge-dd-'));
    const ledgerPath = path.join(ledgerDir, 'ledger.json');
    const sharedPath = path.join(ledgerDir, 'shared.json');
    const auditedLogger = new tradeLogger.constructor();
    auditedLogger.useDatabasePath(path.join(ledgerDir, 'audited-trades.db'));

    try {
        assert.equal(computeAuditedDrawdownPct([], 333.34), null);
        const ddSample = computeAuditedDrawdownPct([
            { status: 'closed', closed_at: '2026-11-20T01:00:00Z', pnl: 33.34 },
            { status: 'closed', closed_at: '2026-11-20T02:00:00Z', pnl: -36.668 }
        ], 333.34);
        assert.equal(ddSample, 10);

        const bridge = new BeePrometheusBridge({
            tradeLogger: auditedLogger,
            simDaemon: {
                readReport: () => ({
                    generatedAt: null,
                    evidenceIntegrityVersion: 1,
                    liveCandidates: [],
                    policy: {
                        minPaperTrades: 100,
                        minPaperPnlUsd: 0,
                        minPaperWinRate: 60,
                        minPaperProfitFactor: 1.4,
                        maxPaperDrawdownPct: 12
                    }
                })
            },
            marketLedgerPath: ledgerPath,
            sharedParamsPath: sharedPath
        });

        const emptyStatus = bridge.getPromotionStatus();
        assert.equal(emptyStatus.bees.bizzy.paperStats.maxDrawdownPct, null);
        assert.equal(emptyStatus.bees.bizzy.paperStats.maxDrawdownStatus, 'unavailable_missing_equity_baseline');
        assert.equal(emptyStatus.bees.bizzy.gates.drawdownPassed, false);

        // Generate two genuine 11-stage closed BeeBot paper trades via SomaBeeTradingEngine -> auditedLogger
        const engine = new SomaBeeTradingEngine({
            ledgerPath: path.join(ledgerDir, 'bee-ledger.json'),
            tradeLogger: auditedLogger,
            autonomicTuner: new BeeAutonomicTuner(),
            prometheusBridge: bridge,
            riskGate: { checkOrderApproval: () => ({ approved: true }), registerOpenPosition() {}, registerClosedTrade() {} },
            swarmBroker: { getMacroBias: () => null, publishTradeOpen() {}, publishTradeClose() {} },
            learningBridge: { distillTradeReceipt() {} },
            regimeAdapter: { getBeeAdjustments: () => ({ active: true, minConviction: 2 }), getCurrentRegime: () => 'TRENDING_UP' }
        });
        const baseMarket = {
            instId: 'BTC-USDT-SWAP',
            price: 103,
            bid: 102,
            ask: 103,
            candleTimeframe: '1H',
            quoteTimestamp: Date.now(),
            atr_14: 2,
            atr_pct: 1.9,
            htfTrend: 'BULLISH'
        };
        const laya = { choice: 'LONG', conviction: 3, confidence: 0.9, isFallback: true };

        assert.ok(engine.openPosition('bizzy', 'LONG', baseMarket, 3, laya));
        assert.ok(engine.closePosition('bizzy', 110, 'TAKE_PROFIT', { bid: 109, ask: 110, quoteTimestamp: Date.now() }));
        assert.ok(engine.openPosition('bizzy', 'LONG', baseMarket, 3, laya));
        assert.ok(engine.closePosition('bizzy', 99, 'STOP_LOSS', { bid: 99, ask: 100, quoteTimestamp: Date.now() }));

        const populatedStatus = bridge.getPromotionStatus();
        assert.equal(populatedStatus.bees.bizzy.paperStats.trades, 2);
        assert.equal(populatedStatus.bees.bizzy.paperStats.maxDrawdownStatus, 'continuous_equity');
        assert.ok(Number.isFinite(populatedStatus.bees.bizzy.paperStats.maxDrawdownPct));
        assert.ok(populatedStatus.bees.bizzy.paperStats.maxDrawdownPct > 0);
        assert.equal(
            populatedStatus.bees.bizzy.gates.drawdownPassed,
            populatedStatus.bees.bizzy.paperStats.maxDrawdownPct <= populatedStatus.policy.maxPaperDrawdownPct
        );
        assert.equal(populatedStatus.bees.boozy.paperStats.maxDrawdownPct, null);
    } finally {
        try { auditedLogger.close(); } catch {}
    }
});
