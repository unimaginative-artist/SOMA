import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assessShadowResume } from '../core/ShadowResumePolicy.js';
import { SelfEvolutionResearch } from '../core/SelfEvolutionResearch.js';

const hash = value => createHash('sha256').update(value).digest('hex');

function fixture() {
    const sourceText = 'export const value = 1;\n';
    const plan = { id: 'plan-original', state: 'ready', domain: 'research', file: 'core/ResearchSourcePolicy.js',
        sourceHash: hash(sourceText), suiteFingerprint: 'suite-1', testFiles: ['tests/research.test.mjs'],
        request: 'Correct the tested value', outcome: { state: 'execution_failed' },
        validatedPatch: { files: [{ path: 'core/ResearchSourcePolicy.js', mode: 'surgical',
            edits: [{ old: 'value = 1', new: 'value = 2' }] }] } };
    const receipt = { receiptId: 'rsi-shadow-fixture', planId: plan.id, state: 'shadow_validated',
        source: plan.file, sourceHash: plan.sourceHash, suiteFingerprint: plan.suiteFingerprint,
        testFiles: plan.testFiles,
        candidateHash: hash(sourceText.replace('value = 1', 'value = 2')),
        published: false, tradingStateChanged: false,
        validation: { passed: true, mode: 'container', networkIsolated: true },
        comparison: { baselinePassed: false, candidatePassed: true, sourceChangedInOwner: false } };
    return { sourceText, plan, receipt };
}

test('only a pinned, unpublished isolated improvement can resume the original research task', () => {
    const value = fixture();
    assert.equal(assessShadowResume({ ...value, suiteFingerprint: 'suite-1' }).eligible, true);
    for (const change of [
        { sourceText: 'export const value = 3;\n' },
        { suiteFingerprint: 'suite-2' },
        { receipt: { ...value.receipt, published: true } },
        { receipt: { ...value.receipt, candidateHash: '0'.repeat(64) } },
        { receipt: { ...value.receipt, testFiles: ['tests/other.test.mjs'] } },
        { receipt: { ...value.receipt, validation: { ...value.receipt.validation, networkIsolated: false } } }
    ]) assert.equal(assessShadowResume({ ...value, suiteFingerprint: 'suite-1', ...change }).eligible, false);
});

test('research resumes a validated shadow once without replacing the hash-pinned plan', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-shadow-resume-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const value = fixture();
    await fs.mkdir(path.join(root, 'core'), { recursive: true });
    await fs.mkdir(path.join(root, 'data/self-evolution/shadow-replays'), { recursive: true });
    await fs.writeFile(path.join(root, value.plan.file), value.sourceText);
    await fs.writeFile(path.join(root, 'data/self-evolution/shadow-replays/rsi-shadow-fixture.json'), JSON.stringify(value.receipt));
    const research = new SelfEvolutionResearch({ root, fetchImpl: () => { throw new Error('network should not be used'); } });
    research.state.plans.push(value.plan);
    const resumed = await research.resumeValidatedShadow('research', { suiteFingerprint: 'suite-1' });
    assert.equal(resumed.resumedFromPlanId, value.plan.id);
    assert.equal(resumed.resumedFromShadowReceipt, value.receipt.receiptId);
    assert.deepEqual(resumed.validatedPatch, value.plan.validatedPatch);
    assert.equal(resumed.startedAt, null);
    assert.equal(await research.resumeValidatedShadow('research', { suiteFingerprint: 'suite-1' }), null);
    const saved = JSON.parse(await fs.readFile(path.join(root, 'data/self-evolution/research/ledger.json'), 'utf8'));
    assert.equal(saved.plans.length, 2);
    assert.equal(saved.plans[0].outcome.state, 'execution_failed');
});
