/**
 * test-holly-playbook.mjs — Unit tests for Trade Ideas Holly AI Daily Playbook Engine
 */

import path from 'path';
import fs from 'fs';
import { HollyPlaybookEngine } from '../server/finance/HollyPlaybookEngine.js';
import missionControlRuntime from '../server/finance/MissionControlRuntime.js';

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
console.log('  Holly AI Daily Playbook Engine Tests');
console.log('══════════════════════════════════════════');

const testPlaybookPath = path.join(process.cwd(), 'data', 'trading', 'test-holly-playbook.json');
const engine = new HollyPlaybookEngine({ playbookPath: testPlaybookPath });

// Test 1: Holly 3-Gate Scoring
{
    // High-quality candidate (passes all 3 gates)
    const elite = engine.scoreCandidate({ winRate: 0.64, profitFactor: 1.95, maxDrawdownPct: 0.021, trades: 45 });
    assert(elite.passedAllGates === true, 'Elite strategy passes all 3 Holly gates');
    assert(elite.gates.passWinRate === true, 'Gate 1 (Win Rate >= 55%) passed');
    assert(elite.gates.passProfitFactor === true, 'Gate 2 (Profit Factor >= 1.40) passed');
    assert(elite.gates.passDrawdown === true, 'Gate 3 (Max DD <= 3.5%) passed');
    assert(elite.score > 0.55, `Elite Holly score is high (got ${elite.score})`);

    // Failing win rate gate
    const lowWin = engine.scoreCandidate({ winRate: 0.48, profitFactor: 1.80, maxDrawdownPct: 0.02 });
    assert(lowWin.passedAllGates === false, 'Sub-55% win rate fails Holly verification');
    assert(lowWin.gates.passWinRate === false, 'Gate 1 correctly flagged failure');

    // Failing profit factor gate
    const lowPF = engine.scoreCandidate({ winRate: 0.60, profitFactor: 1.25, maxDrawdownPct: 0.02 });
    assert(lowPF.passedAllGates === false, 'Sub-1.40 profit factor fails Holly verification');

    // Failing drawdown gate
    const highDD = engine.scoreCandidate({ winRate: 0.65, profitFactor: 1.85, maxDrawdownPct: 0.055 });
    assert(highDD.passedAllGates === false, 'Exceeding 3.5% drawdown fails Holly verification');
}

// Test 2: Playbook Generation & Freezing
{
    const candidates = [
        {
            strategyId: 'holly_scalp_bull_alpha',
            symbol: 'BTC-USD',
            regime: 'trending_bull',
            metrics: { winRate: 0.68, profitFactor: 2.10, maxDrawdownPct: 0.019, trades: 45 }
        },
        {
            strategyId: 'mediocre_bull_strat',
            symbol: 'BTC-USD',
            regime: 'trending_bull',
            metrics: { winRate: 0.51, profitFactor: 1.15, maxDrawdownPct: 0.042, trades: 30 }
        },
        {
            strategyId: 'holly_reversion_pro',
            symbol: 'ETH-USD',
            regime: 'mean_reverting',
            metrics: { winRate: 0.61, profitFactor: 1.75, maxDrawdownPct: 0.024, trades: 52 }
        }
    ];

    const playbook = engine.generateDailyPlaybook({ candidates });
    assert(playbook != null, 'Daily playbook generated');
    assert(fs.existsSync(testPlaybookPath), 'Playbook saved to disk');
    assert(playbook.playbook.trending_bull.length > 0, 'Trending bull playbook populated');
    assert(playbook.playbook.trending_bull[0].strategyId === 'holly_scalp_bull_alpha', 'Top bull candidate ranked #1');
    assert(playbook.playbook.trending_bull[0].passedAllGates === true, 'Top candidate verified through all gates');

    const topReversion = engine.getPlaybookStrategy('mean_reverting');
    assert(topReversion != null, 'Mean reverting top pick retrieved');
    assert(topReversion.strategyId === 'holly_reversion_pro', 'Correct mean reverting strategy returned');
    console.log(`     Trending Bull #1: ${playbook.playbook.trending_bull[0].strategyId} (Holly Score: ${playbook.playbook.trending_bull[0].hollyScore})`);
    console.log(`     Mean Reverting #1: ${topReversion.strategyId} (Holly Score: ${topReversion.hollyScore})`);
}

// Cleanup test file
try { if (fs.existsSync(testPlaybookPath)) fs.unlinkSync(testPlaybookPath); } catch {}

console.log(`\n══════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log(`══════════════════════════════════════════\n`);

if (failed > 0) process.exit(1);
