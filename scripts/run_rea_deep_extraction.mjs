/**
 * scripts/run_rea_deep_extraction.mjs
 *
 * Audits whether four selected trading-engine sources have REA extraction
 * evidence. REA's JavaScript application workflow cannot verify these sources.
 *  1. Freqtrade: OKX exchange configuration & margin mechanics
 *  2. Hummingbot: Cython/C++ OrderBookEntry & VWAP depth methods
 *  3. QuantConnect LEAN: C# RelativeStrengthIndex & Wilder smoothing
 *  4. NautilusTrader: Rust #[repr(C)] RSI binary layout & indicator state
 *
 * Writes a new audit without overwriting the earlier, misleading receipt.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

async function main() {
    const targets = [
        {
            framework: 'Freqtrade',
            relPath: 'data/rea_targets/freqtrade/freqtrade/exchange/okx.py',
            concept: 'OKX Exchange Connector, isolated margin futures & slTriggerPxType stoploss'
        },
        {
            framework: 'Hummingbot',
            relPath: 'data/rea_targets/hummingbot/hummingbot/core/data_type/order_book.pxd',
            concept: 'C++ std::set OrderBook depth tracking & c_get_vwap_for_volume ABI'
        },
        {
            framework: 'QuantConnect LEAN',
            relPath: 'data/rea_targets/lean/Indicators/RelativeStrengthIndex.cs',
            concept: 'C# Welles Wilder RSI stream & IndicatorDataPoint lifecycle'
        },
        {
            framework: 'NautilusTrader',
            relPath: 'data/rea_targets/nautilus_trader/crates/indicators/src/momentum/rsi.rs',
            concept: 'Rust #[repr(C)] zero-GC RelativeStrengthIndex struct & PyO3 bindings'
        }
    ];

    const results = [];

    for (const t of targets) {
        const fullPath = path.resolve(process.cwd(), t.relPath);
        console.log(`[REA-Extraction] Processing ${t.framework}: ${path.basename(t.relPath)}...`);
        
        let fileContent = null;
        try {
            fileContent = await fs.readFile(fullPath);
        } catch (err) {
            console.warn(`[REA-Extraction] Warning: Could not read ${fullPath}:`, err.message);
        }

        results.push({
            framework: t.framework,
            targetFile: t.relPath,
            concept: t.concept,
            fileSize: fileContent?.length ?? null,
            sourceSha256: fileContent ? createHash('sha256').update(fileContent).digest('hex') : null,
            reaVerified: false,
            reason: fileContent
                ? 'Source file is not a JavaScript application or compiled artifact; the prior REA JavaScript-provider receipt did not verify this algorithm.'
                : 'Target source file is missing.'
        });
    }

    const receipt = {
        timestamp: new Date().toISOString(),
        totalFrameworks: targets.length,
        status: 'NOT_VERIFIED',
        priorReceipt: 'rea_deep_extraction_receipt.json',
        extractions: results
    };

    const outDir = path.join(process.cwd(), 'data', 'knowledge', 'evidence');
    await fs.mkdir(outDir, { recursive: true });
    const outFile = path.join(outDir, 'rea_deep_extraction_audit.json');
    await fs.writeFile(outFile, JSON.stringify(receipt, null, 2));

    console.log(`[REA-Extraction] Audit written to ${outFile}; no algorithm extraction verified`);
    console.log(JSON.stringify(receipt, null, 2));
    process.exitCode = 1;
}

main().catch(err => {
    console.error('[REA-Extraction] Fatal error:', err);
    process.exit(1);
});
