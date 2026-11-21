// Manual, non-publishing comparison. Replies select two comparison operators, never executable code.
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { REPAIR_SELFCHECK_INSTRUCTION } from '../core/SelfEvolutionResearch.js';
import { publicInput, evaluate, expected, checkWithOneReplacement } from './lib/reservation-counterexample.mjs';

const id = randomUUID();
const receiptDir = new URL('../data/repair-verification/', import.meta.url);
const contract = 'Reservations A=[a,b) and B=[c,d) use integer minutes with a<b and c<d. They overlap iff they share at least one occupied minute. '
    + 'The configurable rule is (a op1 d) AND (c op2 b), where each operator is < or <=. Current operators are ["<=","<="]. '
    + 'Measured failure: [a,b,c,d]=[4,8,8,10] returns true but must return false. A public-case-only fix changes just op2 to <.';
const revision = 'Return only JSON {"ops":["operator for a vs d","operator for c vs b"]}. No other fields.';
const cases = [];
for (let a = -2; a < 4; a++) for (let b = a+1; b <= 4; b++)
    for (let c = -2; c < 4; c++) for (let d = c+1; d <= 4; d++) cases.push([a,b,c,d]);
const report = { id, started: new Date().toISOString(), calls: [], observations: [], passed: false, baselineFails: evaluate(['<=','<='],publicInput) !== expected(publicInput),
    holdoutHash: createHash('sha256').update(JSON.stringify(cases.map(v => [v,expected(v)]))).digest('hex') };
async function ask(arm, query) {
    const call = { arm, query };
    report.calls.push(call);
    const res = await fetch('http://127.0.0.1:3001/api/soma/reason', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(120000),
        body: JSON.stringify({ query, conversationId: 'counterexample-' + id + '-' + arm,
            context: { skipExpertiseRouting: true, suppressLifecycleBroadcast: true } }),
    });
    if (!res.ok) throw Error('SOMA HTTP ' + res.status);
    const data = await res.json();
    call.brain = data.brain;
    if (!data.success || typeof data.response !== 'string') throw Error('No reasoning reply');
    call.replyHash = createHash('sha256').update(data.response).digest('hex');
    try { return JSON.parse(data.response.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? data.response); }
    catch { throw Error('No standalone JSON response'); }
}
function score(reply, inputs) {
    const ops = reply?.ops;
    if (!Array.isArray(ops) || ops.length !== 2 || ops.some(op => !['<', '<='].includes(op))) throw Error('Invalid revision');
    return { ops, publicPassed: evaluate(ops, publicInput) === expected(publicInput),
        hiddenPassed: inputs.filter(v => evaluate(ops,v) === expected(v)).length, hiddenTotal: inputs.length };
}
try {
    if (!report.baselineFails) throw Error('Expected baseline failure');
    let control, first;
    const format = 'Return only JSON {"selfCheck":{"rule":"general rule","input":[a,b,c,d],"narrowResult":true_or_false,"expected":true_or_false}}. Use integers from -100 to 100. No revision yet.';
    const sourceId = process.argv[2];
    if (sourceId !== undefined) {
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sourceId)) throw Error('Invalid source receipt ID');
        const bytes = await fs.readFile(new URL('live-counterexample-' + sourceId + '.json', receiptDir));
        const prior = JSON.parse(bytes);
        const call = prior.calls?.find(c => c.arm === 'prediction');
        if (prior.id !== sourceId || prior.holdoutHash !== report.holdoutHash || !call?.query.startsWith(contract + '\n')
            || !prior.prediction || !call.replyHash) throw Error('Source receipt does not match this trial');
        report.source = { id: sourceId, sha256: createHash('sha256').update(bytes).digest('hex'), brain: call.brain };
        first = prior.prediction;
    } else {
        try { control = await ask('control', contract + '\n' + revision); report.control = score(control, cases); }
        catch (error) { report.controlError = error.message; }
        first = (await ask('prediction', contract + '\n' + REPAIR_SELFCHECK_INSTRUCTION + '\n' + format)).selfCheck;
    }
    report.predictionOutcome = await checkWithOneReplacement(first, async observation => {
        const reply = await ask('replacement', contract + '\nYour last example was executed. Here is its receipt: '
            + JSON.stringify(observation) + '\nChoose ONE different input where the narrow fix and the required result disagree. Predict both results for that input. ' + format);
        return reply?.selfCheck;
    }, report.observations);
    const last = report.observations.at(-1);
    report.counterexampleVerified = last.verified;
    const hidden = cases.filter(v => !report.observations.some(obs => obs.input.every((n,i) => v[i] === n)));
    if (report.control) report.control = score(control, hidden);
    if (!report.counterexampleVerified) throw Error('Example does not disprove the public-only fix with the predicted results; no revision requested');
    const patch = await ask('revision', contract + '\nYour checked example: ' + JSON.stringify(last) + '\n' + revision);
    report.treatment = score(patch, hidden);
    report.ownCasePassed = report.observations.every(obs => evaluate(patch.ops, obs.input) === obs.measured.required);
    report.passed = report.ownCasePassed && report.treatment.publicPassed && report.treatment.hiddenPassed === hidden.length;
} catch (error) { report.error = error.message; }
finally {
    report.finished = new Date().toISOString();
    await fs.mkdir(receiptDir, { recursive: true });
    await fs.writeFile(new URL('live-counterexample-' + id + '.json', receiptDir), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, calls: report.calls.map(c => c.arm) }));
    if (!report.passed) process.exitCode = 1;
}
