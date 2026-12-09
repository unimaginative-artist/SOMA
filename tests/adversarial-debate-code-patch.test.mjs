import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { AdversarialDebate } from '../arbiters/AdversarialDebate.js';

const patch = { title: 'test patch', filepath: 'core/x.js' };
const bridge = (audit, available = true) => ({
    isAvailable: async () => available,
    _fetch: async () => audit
});
const debate = () => new AdversarialDebate({ rootPath: os.tmpdir() });

test('a code patch with no MAX audit is not approved', async () => {
    const r1 = await debate().debateCodePatch(patch);
    assert.equal(r1.approved, false);
    assert.equal(r1.verdict, 'REJECTED_NOT_REVIEWED');
    const r2 = await debate().debateCodePatch(patch, bridge(null, false));
    assert.equal(r2.approved, false);
    const r3 = await debate().debateCodePatch(patch, bridge({ error: 'timeout' }));
    assert.equal(r3.approved, false, 'an audit reply without approved:boolean is not a review');
});

test('a code patch is approved only when the MAX audit approved it', async () => {
    const yes = await debate().debateCodePatch(patch, bridge({ approved: true }));
    assert.equal(yes.approved, true);
    assert.equal(yes.verdict, 'APPROVED_BY_AUDITOR');
    const no = await debate().debateCodePatch(patch, bridge({ approved: false }));
    assert.equal(no.approved, false);
    assert.equal(no.verdict, 'REJECTED_BY_AUDITOR');
});
