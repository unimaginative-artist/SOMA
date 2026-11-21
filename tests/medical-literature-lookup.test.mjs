import test from 'node:test';
import assert from 'node:assert/strict';
import { searchMedicalLiterature } from '../server/research/MedicalLiteratureLookup.js';

test('Europe PMC result becomes a bounded, attributable search receipt', async () => {
  let requested;
  const result = await searchMedicalLiterature('KRAS G12D resistance', {
    fetchImpl: async (url, options) => {
      requested = new URL(url);
      assert.ok(options.signal);
      return { ok: true, json: async () => ({ resultList: { result: [
        { pmid: '12345', title: 'KRAS <b>resistance</b> &amp; context',
          abstractText: '<p>Observed in a cell model.</p>', pubYear: '2025' },
        { title: 'Unidentified result', abstractText: 'No stable ID.' }
      ] } }) };
    }
  });
  assert.equal(requested.origin, 'https://www.ebi.ac.uk');
  assert.equal(requested.searchParams.get('resultType'), 'core');
  assert.match(requested.searchParams.get('query'), /SRC:MED/);
  assert.equal(result.status, 'ok');
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].receiptTool, 'europe_pmc_rest_search');
  assert.equal(result.sources[0].url, 'https://pubmed.ncbi.nlm.nih.gov/12345/');
  assert.equal(result.sources[0].title, 'KRAS resistance & context');
  assert.equal(result.sources[0].snippet, 'Observed in a cell model.');
});

test('lookup outage stays unavailable and creates no literature evidence', async () => {
  const result = await searchMedicalLiterature('KRAS G12D', {
    fetchImpl: async () => { throw new Error('offline'); }
  });
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.sources, []);
});
