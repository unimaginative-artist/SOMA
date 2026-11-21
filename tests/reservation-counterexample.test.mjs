import test from 'node:test';
import assert from 'node:assert/strict';
import { checkWithOneReplacement } from '../scripts/lib/reservation-counterexample.mjs';

const check = (input, narrowResult = true, expected = false) =>
    ({ rule: 'Overlap means sharing an occupied minute.', input, narrowResult, expected });
const wrong = check([4,8,8,10], 'true', 'false');
const valid = check('[8,10,4,8]');

test('replays the recorded mistake, gives measured results, and accepts a different discriminating case', async () => {
    const observations = [];
    const outcome = await checkWithOneReplacement(wrong, async receipt => {
        assert.deepEqual(receipt.predicted, { narrow: true, required: false });
        assert.deepEqual(receipt.measured, { narrow: false, required: false });
        assert.ok(receipt.repeated && receipt.contradicted);
        return valid;
    }, observations);
    assert.equal(outcome, 'corrected_after_contradiction');
    assert.equal(observations.length, 2);
    assert.equal(observations[1].verified, true);
});

test('a first-try success consumes no retry and earns no correction credit', async () => {
    assert.equal(await checkWithOneReplacement(valid, () => assert.fail(), []), 'first_prediction_verified');
});

test('a second wrong answer or reused input cannot open another attempt', async () => {
    for (const next of [wrong, check([8,10,4,8], false, false), check([1,3,2,4], true, true)]) {
        let calls = 0;
        assert.equal(await checkWithOneReplacement(wrong, () => { calls++; return next; }, []), 'replacement_not_verified');
        assert.equal(calls, 1);
    }
    const mistaken = check([8,10,4,8], false, false);
    assert.equal(await checkWithOneReplacement(mistaken, () => valid, []), 'replacement_not_verified');
});

test('improving a correctly predicted non-counterexample is not correcting a contradiction', async () => {
    assert.equal(await checkWithOneReplacement(check([1,3,2,4], true, true), () => valid, []), 'replaced_non_discriminating_example');
});

test('malformed predictions get no invented execution; failed replacement preserves the first receipt', async () => {
    const observations = [];
    await assert.rejects(checkWithOneReplacement(check([1,1,0,2]), () => assert.fail(), observations), /Invalid reservation/);
    assert.equal(observations.length, 0);
    await assert.rejects(checkWithOneReplacement(wrong, () => check([1,2,1,2], 'maybe'), observations), /true or false/);
    assert.equal(observations.length, 1);
});
