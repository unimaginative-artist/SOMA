import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverAssetPreloadError } from '../frontend/assetRecovery.js';

test('a failed lazy asset reloads the page once within the cooldown', () => {
  const state = new Map();
  let reloads = 0;
  let prevented = 0;
  const browser = {
    sessionStorage: {
      getItem: key => state.get(key) || null,
      setItem: (key, value) => state.set(key, value)
    },
    location: { reload: () => reloads++ }
  };
  const event = { preventDefault: () => prevented++ };

  assert.equal(recoverAssetPreloadError(event, browser, 100_000), true);
  assert.equal(recoverAssetPreloadError(event, browser, 100_001), false);
  assert.equal(reloads, 1);
  assert.equal(prevented, 1);
});

test('unavailable session storage leaves the preload error visible', () => {
  let prevented = false;
  const browser = {
    sessionStorage: { getItem: () => { throw new Error('blocked'); } },
    location: { reload: () => assert.fail('must not reload without loop guard') }
  };
  assert.equal(recoverAssetPreloadError({ preventDefault: () => { prevented = true; } }, browser), false);
  assert.equal(prevented, false);
});
