import test from 'node:test';
import assert from 'node:assert/strict';
import Standardizer from '../server/research/MedicalManuscriptStandardizer.js';

const format = context => new Standardizer().standardize(context);
test('empty input is not evidence that literature was collected or models ran', () => {
  const r = format({});
  assert.equal(r.evidenceRows.length, 0);
  assert.equal(r.reviewState.state, 'needs_evidence');
  assert.match(r.manuscript, /No methods were supplied/);
  assert.doesNotMatch(r.manuscript, /Evidence sources were collected|using automated literature triage/);
});
test('an attached row is counted, without inventing how it was acquired', () => {
  const r = format({evidenceRows:[{id:'R1',source:'Example record'}]});
  assert.match(r.manuscript,/contains 1 evidence row/);
  assert.doesNotMatch(r.manuscript,/Evidence sources were collected/);
});
test('provided methods remain attributed to the input', () => {
  assert.match(format({methods:'Reviewed an attached note.'}).manuscript,
    /Reported methods \(supplied with this draft\): Reviewed an attached note/);
});
