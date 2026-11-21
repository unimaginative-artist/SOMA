/**
 * Quant research sentinel. Uses public OKX candles for a historical dry run.
 * Does not place orders or emit trade-fill notifications.
 * Preserves the legacy soma_quant_live_ledger.json as historical data.
 * Usage: node scripts/start_quant_sentinel.mjs [--once | --loop]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REPORT_PATH = path.join(process.cwd(), 'data', 'trading', 'quant-research-latest.json');
const EVALUATOR_PATH = path.join(process.cwd(), 'scripts', 'run_live_okx_freqtrade_test.py');
const RECEIPT_PATH = path.join(process.cwd(), 'data', 'knowledge', 'evidence', 'live_okx_freqtrade_backtest_receipt.json');

async function runPythonEvaluator() {
    await new Promise((resolve, reject) => {
        const py = spawn('python', [EVALUATOR_PATH], { cwd: process.cwd(), timeout: 120_000 });
        let stderr = '';
        py.stdout.resume();
        py.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
        py.on('error', reject);
        py.on('close', code => code === 0 ? resolve() : reject(new Error(`Research evaluator exited ${code}: ${stderr}`)));
    });
    return JSON.parse(await fs.readFile(RECEIPT_PATH, 'utf8'));
}

export async function runSentinelCycle({ verbose = true, evaluate = runPythonEvaluator,
    reportPath = REPORT_PATH } = {}) {
    try {
        const results = await evaluate();
        if (!Array.isArray(results)) throw new Error('Research evaluator must return an array');
        const trades = results.flatMap(result => {
            if (!Array.isArray(result.trades)) throw new Error('Research result is missing its simulated trades');
            return result.trades;
        });
        if (trades.some(trade => !Number.isFinite(trade.net_pnl))) {
            throw new Error('Research result has invalid simulated P&L');
        }
        const summary = {
            simulatedClosedTrades: trades.length,
            simulatedNetPnl: Number(trades.reduce((sum, trade) => sum + trade.net_pnl, 0).toFixed(2))
        };
        const report = {
            schemaVersion: 1, evaluatedAt: new Date().toISOString(),
            evidenceClass: 'historical_dry_run', mode: 'research_only', liveExecution: false,
            notice: 'Simulated outcomes on public candles with modeled costs. No broker fills. Each run replaces the prior rolling-window evaluation; results are not cumulative realized P&L.',
            summary, results
        };
        await fs.mkdir(path.dirname(reportPath), { recursive: true });
        const temp = `${reportPath}.${process.pid}.tmp`;
        await fs.writeFile(temp, JSON.stringify(report, null, 2), 'utf8');
        await fs.rename(temp, reportPath);
        if (verbose) console.log(`[Quant research] Historical dry run: ${summary.simulatedClosedTrades} simulated closes, $${summary.simulatedNetPnl} simulated net P&L. No orders placed.`);
        return { success: true, evidenceClass: report.evidenceClass, liveExecution: false, ...summary };
    } catch (error) {
        console.error('[Quant research] Evaluation failed:', error.message);
        return { success: false, liveExecution: false, error: error.message };
    }
}

async function main() {
    const loop = process.argv.includes('--loop') && !process.argv.includes('--once');
    do {
        const result = await runSentinelCycle();
        if (!loop) { process.exitCode = result.success ? 0 : 1; return; }
        await new Promise(resolve => setTimeout(resolve, 60 * 60 * 1000));
    } while (loop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    await main();
}
