import { PriceActionEngine, detectPriceAction } from '../server/finance/PriceActionEngine.js';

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
console.log('  PriceActionEngine Tests');
console.log('══════════════════════════════════════════');

const engine = new PriceActionEngine();

// Test 1: Double Bottom (W Pattern)
{
    // Construct bars with two distinct bottoms at price 100 with a peak of 105 in between
    const bars = [];
    // leg 1 down
    bars.push({ open: 110, high: 111, low: 108, close: 108 });
    bars.push({ open: 108, high: 109, low: 104, close: 104 });
    bars.push({ open: 104, high: 105, low: 100, close: 100 }); // bottom 1
    bars.push({ open: 100, high: 103, low: 100, close: 103 });
    // bounce to neckline
    bars.push({ open: 103, high: 106, low: 102, close: 106 }); // neckline high
    bars.push({ open: 106, high: 106, low: 103, close: 103 });
    // leg 2 down
    bars.push({ open: 103, high: 104, low: 100.2, close: 100.5 }); // bottom 2
    bars.push({ open: 100.5, high: 104, low: 100.2, close: 104 });
    // breakout above neckline
    bars.push({ open: 104, high: 107, low: 103, close: 107 });
    bars.push({ open: 107, high: 108, low: 106, close: 108 });
    for (let i = 0; i < 10; i++) {
        bars.push({ open: 108 + i, high: 109 + i, low: 107 + i, close: 108.5 + i });
    }

    const res = engine.analyze(bars, 108);
    assert(res.score > 0, 'Double bottom produces positive bullish score');
    assert(res.reason.includes('PriceAction'), 'Reason includes PriceAction prefix');
    console.log(`     Double bottom result: score=${res.score.toFixed(3)}, reason=${res.reason}`);
}

// Test 2: Double Top (M Pattern)
{
    const bars = [];
    bars.push({ open: 82, high: 84, low: 81, close: 83 });
    bars.push({ open: 83, high: 86, low: 82, close: 85 });
    bars.push({ open: 85, high: 90, low: 84, close: 89 });
    bars.push({ open: 89, high: 100, low: 88, close: 99 }); // Top 1
    bars.push({ open: 99, high: 99, low: 94, close: 95 });
    bars.push({ open: 95, high: 95, low: 92, close: 93 }); // Neckline low
    bars.push({ open: 93, high: 97, low: 93, close: 96 });
    bars.push({ open: 96, high: 99.8, low: 95, close: 99.5 }); // Top 2
    bars.push({ open: 99.5, high: 99.5, low: 94, close: 94 });
    bars.push({ open: 94, high: 94, low: 90, close: 91 }); // Breakdown below 92
    for (let i = 0; i < 10; i++) {
        bars.push({ open: 90 - i, high: 91 - i, low: 89 - i, close: 89.5 - i });
    }

    const res = engine.analyze(bars, 88);
    assert(res.score < 0, 'Double top produces negative bearish score');
    console.log(`     Double top result: score=${res.score.toFixed(3)}, reason=${res.reason}`);
}

// Test 3: Liquidity Sweep
{
    const bars = [];
    for (let i = 0; i < 20; i++) {
        bars.push({ open: 100, high: 102, low: 98, close: 100 });
    }
    // Established swing low at 95
    bars[10] = { open: 98, high: 98, low: 95, close: 96 };
    // Normal bars
    bars.push({ open: 100, high: 101, low: 99, close: 100 });
    // Liquidity sweep bar: plunges to 94 (piercing 95), but snaps back to close at 99 with long lower wick
    bars.push({ open: 99, high: 100, low: 93.8, close: 99.5 });

    const sweep = engine.detectLiquiditySweep(bars, [], [{ index: 10, price: 95 }]);
    assert(sweep.sweep === 'BULLISH_LIQUIDITY_SWEEP', 'Bullish liquidity sweep detected');
    assert(sweep.score > 0, 'Sweep produces positive score');
    console.log(`     Liquidity sweep result: sweep=${sweep.sweep}, score=${sweep.score}`);
}

// Test 4: Graceful handling of short or empty bar arrays
{
    const emptyRes = detectPriceAction([], 100);
    assert(emptyRes.score === 0, 'Empty bars returns 0 score');
    const shortRes = detectPriceAction([{ open: 10, high: 11, low: 9, close: 10 }], 10);
    assert(shortRes.score === 0, 'Short bars returns 0 score');
}

console.log(`\n══════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log(`══════════════════════════════════════════\n`);

if (failed > 0) process.exit(1);
