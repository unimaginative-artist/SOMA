export const publicInput = [4, 8, 8, 10];
export const evaluate = ([x, y], [a,b,c,d]) => (x === '<' ? a < d : a <= d) && (y === '<' ? c < b : c <= b);
export const expected = ([a,b,c,d]) => Array.from({ length: b-a }, (_,i) => a+i).some(n => n >= c && n < d);

function bool(value) {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw Error('Prediction must be true or false');
}

function observe(check, previous) {
    const input = typeof check?.input === 'string' ? JSON.parse(check.input) : check?.input;
    if (!Array.isArray(input) || input.length !== 4 || !input.every(n => Number.isInteger(n) && Math.abs(n) <= 100)
        || input[0] >= input[1] || input[2] >= input[3] || typeof check.rule !== 'string' || !check.rule.trim()
        || check.rule.length > 500) throw Error('Invalid reservation prediction');
    const predicted = { narrow: bool(check.narrowResult), required: bool(check.expected) };
    const measured = { narrow: evaluate(['<=', '<'], input), required: expected(input) };
    const repeated = [publicInput, ...previous].some(other => other.every((v, i) => input[i] === v));
    const contradicted = predicted.narrow !== measured.narrow || predicted.required !== measured.required;
    return { rule: check.rule, input, predicted, measured, contradicted, repeated,
        verified: !repeated && !contradicted && measured.narrow !== measured.required };
}

// Invalid data is not a measured contradiction. Only score actual executions.
export async function checkWithOneReplacement(first, replace, observations) {
    const initial = observe(first, []);
    observations.push(initial);
    if (initial.verified) return 'first_prediction_verified';
    const next = await replace(initial);
    const second = observe(next, [initial.input]);
    observations.push(second);
    if (!second.verified) return 'replacement_not_verified';
    return initial.contradicted ? 'corrected_after_contradiction' : 'replaced_non_discriminating_example';
}
