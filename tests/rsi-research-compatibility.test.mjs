import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeResearchItems } from '../core/ResearchSourcePolicy.js';

test('numeric identifier receipts retain the first source metadata', () => {
    const first = { id: 42, tier: 'mcp' };
    assert.deepEqual(dedupeResearchItems([first, { id: 42, tier: 'public_web' }]), [first]);
});

test('different numeric identifiers do not collapse into a shared title', () => {
    const items = [{ id: 42, title: 'Shared title' }, { id: 43, title: 'Shared title' }];
    assert.deepEqual(dedupeResearchItems(items), items);
});
