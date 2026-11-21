/**
 * test-smart-dca.mjs — Unit tests for Smart DCA Safety Order Laddering (3Commas/Pionex model)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutonomousTrader } from '../server/finance/autonomousTrader.js';
import tradeLogger from '../server/finance/TradeLogger.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-smart-dca-test-'));
tradeLogger.useDatabasePath(path.join(tempDir, 'trades.db'), { recordEvidence: false });

let passed = 0;
let failed = 0;

function assert(condition, name, detail = '') {
    if (condition) {
        console.log(`  ✅ ${name}`);
        passed++;
    } else {
        console.error(`  ❌ ${name}${detail ? ' — ' + detail : ''}`);
        failed++;
    }
}

console.log('\n══════════════════════════════════════════');
console.log('  Smart DCA Safety Order Ladder Tests');
console.log('══════════════════════════════════════════');

const trader = new AutonomousTrader();
trader.paperMode = true;

try {
trader.symbol = 'BTC-USD';
trader.config.dcaEnabled = true;
trader.config.dcaBaseRatio = 0.35;
trader.config.dcaSafety1Ratio = 0.35;
trader.config.dcaSafety2Ratio = 0.30;
trader.config.dcaSafety1DropPct = 0.012;
trader.config.dcaSafety2DropPct = 0.024;
trader.config.takeProfitPct = 0.015;
trader.config.dcaHardStopPct = 0.045;
trader._activeTradeConfig.takeProfitPct = 0.015;
trader._activeTradeConfig.stopLossPct = 0.012;

// Mock paper portfolio
trader._paperPortfolio = {
    balance: 10000,
    positions: {},
    trades: []
};

// 1. Initial Entry: Sizing requests 1.0 BTC @ $100. Base order should take 0.35 BTC ($35 notional)
{
    const signal = { action: 'BUY', confidence: 0.85, reason: 'Initial test entry' };
    const sizing = { qty: 1.0 };
    const entryPrice = 100.0;

    const order = await trader._executePaperOrder(signal, sizing, entryPrice);
    assert(order != null, 'Base order executed');
    const pos = trader._paperPortfolio.positions['BTC-USD'];
    assert(pos != null, 'Position exists in paper portfolio');
    assert(Math.abs(pos.qty - 0.35) < 0.001, `Base order filled ~0.35 qty (got ${pos.qty})`);
    assert(pos.entryPrice > 0, 'Entry price recorded');
    assert(pos.dca != null && pos.dca.enabled === true, 'DCA metadata attached');
    assert(pos.dca.safetyOrdersFilled === 0, '0 safety orders filled initially');
    console.log(`     Base order: qty=${pos.qty}, entryPrice=$${pos.entryPrice.toFixed(2)}, balance=$${trader._paperPortfolio.balance.toFixed(2)}`);
}

// 2. Price dips -0.8% (above -1.2% threshold): Noise filter holds, no SO1 fill, no stop-loss
{
    const pos = trader._paperPortfolio.positions['BTC-USD'];
    const managed = await trader._managePositionUnlocked(pos, 99.2);
    assert(managed === false, 'Minor -0.8% dip held through noise without stopping out');
    assert(pos.dca.safetyOrdersFilled === 0, 'SO1 not triggered yet');
}

// 3. Price dips -1.3% (below -1.2% threshold): SO1 triggers, averages down VWAP
{
    const pos = trader._paperPortfolio.positions['BTC-USD'];
    const oldEntry = pos.entryPrice;
    const managed = await trader._managePositionUnlocked(pos, 98.7);
    assert(managed === false, 'SO1 triggered and held position');
    assert(pos.dca.safetyOrdersFilled === 1, 'SO1 marked as filled (safetyOrdersFilled=1)');
    assert(pos.qty > 0.65, `Quantity accumulated via SO1 (got ${pos.qty})`);
    assert(pos.entryPrice < oldEntry, `VWAP lowered from $${oldEntry.toFixed(2)} to $${pos.entryPrice.toFixed(2)}`);
    console.log(`     After SO1: qty=${pos.qty}, new VWAP=$${pos.entryPrice.toFixed(2)}`);
}

// 4. Price dips -2.5% (below -2.4% threshold): SO2 triggers, accumulates final safety tier
{
    const pos = trader._paperPortfolio.positions['BTC-USD'];
    const oldEntry = pos.entryPrice;
    const managed = await trader._managePositionUnlocked(pos, 97.4);
    assert(managed === false, 'SO2 triggered and held position');
    assert(pos.dca.safetyOrdersFilled === 2, 'SO2 marked as filled (safetyOrdersFilled=2)');
    assert(pos.qty > 0.95, `Full position accumulated (got ${pos.qty})`);
    assert(pos.entryPrice < oldEntry, `VWAP lowered further to $${pos.entryPrice.toFixed(2)}`);
    console.log(`     After SO2: qty=${pos.qty}, new VWAP=$${pos.entryPrice.toFixed(2)}`);
}

// 5. Relief bounce! Price rebounds to $99.80 (+1.8% above the lowered VWAP of ~$98.05)
// In the old single-shot model, price would still be down -0.2% from $100 and stopped out earlier.
// In Smart DCA, this triggers a profitable TAKE_PROFIT on the entire accumulated position!
{
    const pos = trader._paperPortfolio.positions['BTC-USD'];
    const initialBalance = trader._paperPortfolio.balance;
    const managed = await trader._managePositionUnlocked(pos, 100.5);
    assert(managed === true, 'Take-profit successfully hit on relief bounce');
    assert(trader._paperPortfolio.positions['BTC-USD'] == null, 'Position successfully closed');
    assert(trader._stats.sessionPnL > 0, `Session PnL positive after DCA recovery (got +$${trader._stats.sessionPnL.toFixed(2)})`);
    console.log(`     DCA Profit exit: net PnL=+$${trader._stats.sessionPnL.toFixed(2)}, new balance=$${trader._paperPortfolio.balance.toFixed(2)}`);
}
} finally {
    try { tradeLogger.close(); } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n══════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log(`══════════════════════════════════════════\n`);

if (failed > 0) process.exit(1);
