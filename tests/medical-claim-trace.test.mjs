import test from 'node:test';
import assert from 'node:assert/strict';
import { medicalReference, normalizeMedicalClaims, loadMedicalClaimPassages,
  traceMedicalClaims } from '../server/research/MedicalClaimTrace.js';

const paper = { pmid: '111', pmcid: 'PMC222', doi: '10.1234/fixture', title: 'Fixture research',
  abstract: 'A mouse experiment observed local thrombosis. Human efficacy was not established.' };
const quote = 'A mouse experiment observed local thrombosis.';
const xml = `<article><front><article-meta><article-id pub-id-type="pmc">222</article-id>
<article-id pub-id-type="pmid">111</article-id><article-id pub-id-type="doi">10.1234/fixture</article-id>
</article-meta></front><body><sec><title>Results</title><p id="p-result">${quote}
The article did not show human benefit.</p></sec></body></article>`;
const load = source => loadMedicalClaimPassages(source, { fetchImpl: async () => new Response(xml) });
const request = { text: 'The mouse experiment observed local thrombosis.', sourceId: 'PMID:111', quote,
  relevanceTerms: ['thrombosis'] };

test('only bounded scientific identifiers are accepted, never arbitrary fetch URLs', () => {
  assert.equal(medicalReference('pmid:111'), 'PMID:111');
  assert.equal(medicalReference('PMC222'), 'PMCID:PMC222');
  assert.equal(medicalReference('DOI:10.1234/FIXTURE'), 'DOI:10.1234/fixture');
  assert.equal(medicalReference('http://127.0.0.1:3001/private'), null);
  assert.equal(normalizeMedicalClaims([{ ...request, sourceId: 'file:///secrets' }])[0].invalid, true);
});

test('matched quote retains an exact paragraph locator and hash without verifying claim support', async () => {
  const result = await traceMedicalClaims([request], { papers: [paper], loadPassages: load });
  const row = result.records[0];
  assert.equal(row.sourceStatus, 'referenced_paper_resolved');
  assert.equal(row.passageStatus, 'quote_found');
  // Abstract matching is valid but does not pretend it was a full-text match.
  assert.equal(row.passage.scope, 'abstract');
  assert.equal(row.document.fullTextRetrieved, true);
  assert.equal(row.document.sha256.length, 64);
  assert.equal(row.passage.paragraphSha256.length, 64);
  assert.equal(row.passage.end - row.passage.start, quote.length);
  assert.equal(row.truth, 'UNCERTAIN');
  assert.equal(row.support, 'not_assessed');
  assert.equal(row.originalSourceVerified, false);
  assert.equal(row.relevance.status, 'keyword_overlap_only');
  assert.equal(row.relevance.basis, 'matched_passage');
  assert.equal(row.relevance.semanticRelevance, 'not_assessed');
});

test('full-text-only quote exposes section and paragraph instead of inventing an abstract citation', async () => {
  const result = await traceMedicalClaims([{ ...request, quote: 'The article did not show human benefit.' }],
    { papers: [paper], loadPassages: load });
  const row = result.records[0];
  assert.equal(row.passage.scope, 'open_access_full_text');
  assert.equal(row.passage.section, 'Results');
  assert.equal(row.passage.id, 'p-result');
});

test('a quote inside a negation preserves surrounding text and does not establish the positive claim', async () => {
  const result = await traceMedicalClaims([{ ...request, text: 'The article shows human benefit.',
    quote: 'show human benefit.' + ' '.repeat(1) }], { papers: [paper], loadPassages: load });
  // Short fragments are rejected, not upgraded into evidence.
  assert.equal(result.records[0].sourceStatus, 'invalid_claim');
  const traced = await traceMedicalClaims([{ ...request, text: 'The article shows human benefit.',
    quote: 'article did not show human benefit.' }], { papers: [paper], loadPassages: load });
  assert.match(traced.records[0].passage.context, /did not show/);
  assert.equal(traced.records[0].support, 'not_assessed');
});

test('a fabricated quote is absent only in the retrieved scope, not declared globally false', async () => {
  const result = await traceMedicalClaims([{ ...request, quote: 'The treatment cured every human patient.' }],
    { papers: [paper], loadPassages: load });
  assert.equal(result.records[0].passageStatus, 'quote_not_found_in_retrieved_scope');
  assert.equal(result.records[0].truth, 'UNCERTAIN');
  assert.equal(result.records[0].relevance.basis, 'retrieved_source_not_the_claim');
  assert.equal(result.records[0].candidatePassages.length, 2);
});

test('wrong XML article identity cannot supply a matched full-text passage', async () => {
  const result = await loadMedicalClaimPassages(paper, { fetchImpl: async () =>
    new Response(xml.replace('>111<', '>999<')) });
  assert.equal(result.fullTextStatus, 'identity_mismatch');
  assert.equal(result.fullTextRetrieved, false);
  assert.equal(result.paragraphs.length, 1);
});

test('identifier lookup verifies the returned reference and refuses a different paper', async () => {
  let loaded = false;
  const result = await traceMedicalClaims([request], { lookup: async () => ({ status: 'ok', papers: [{ ...paper, pmid: '999' }] }),
    loadPassages: async () => { loaded = true; } });
  assert.equal(result.records[0].sourceStatus, 'reference_mismatch');
  assert.equal(loaded, false);
});

test('an unsourced claim gets search candidates but does not silently adopt the first paper as its origin', async () => {
  const result = await traceMedicalClaims(['An important unverified research assertion.'], {
    lookup: async () => ({ status: 'ok', papers: [paper] }) });
  assert.equal(result.records[0].sourceStatus, 'unresolved');
  assert.equal(result.records[0].sourceCandidates[0].sourceId, 'PMID:111');
  assert.equal(result.records[0].originalSourceVerified, false);
});

test('unavailable lookup is distinct from unresolved search with zero hits', async () => {
  const unavailable = await traceMedicalClaims([request], { lookup: async () => ({ status: 'unavailable', papers: [] }) });
  const empty = await traceMedicalClaims([request], { lookup: async () => ({ status: 'no_results', papers: [] }) });
  assert.equal(unavailable.records[0].sourceStatus, 'lookup_unavailable');
  assert.equal(empty.records[0].sourceStatus, 'unresolved');
});

test('repeated references reuse source resolution and document retrieval within one batch', async () => {
  let lookups = 0;
  let loads = 0;
  const result = await traceMedicalClaims([request, { ...request, text: 'Another interpretation.' }], {
    lookup: async () => { lookups++; return { status: 'ok', papers: [paper] }; },
    loadPassages: async source => { loads++; return load(source); } });
  assert.equal(result.records.length, 2);
  assert.equal(lookups, 1);
  assert.equal(loads, 1);
});

test('four-claim boundary reports omitted work instead of claiming exhaustive coverage', async () => {
  const result = await traceMedicalClaims(Array(6).fill(request), { papers: [paper], loadPassages: load });
  assert.equal(result.processed, 4);
  assert.equal(result.omitted, 2);
});

test('oversized full text is rejected with bounded fallback', async () => {
  const result = await loadMedicalClaimPassages(paper, { fetchImpl: async () => new Response('x'.repeat(2_000_001)) });
  assert.equal(result.fullTextStatus, 'unavailable');
  assert.equal(result.error, 'document_size_limit');
  assert.equal(result.fullTextRetrieved, false);
});

test('abstract-only source does not trigger a full-text request or invent missing quotes', async () => {
  const result = await loadMedicalClaimPassages({ ...paper, pmcid: null },
    { fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.equal(result.fullTextStatus, 'not_available');
  assert.equal(result.paragraphs[0].scope, 'abstract');
});

test('keyword relevance does not match APP inside an unrelated word', async () => {
  const result = await traceMedicalClaims([{ ...request, relevanceTerms: ['APP'] }], { papers: [paper], loadPassages: load });
  assert.equal(result.records[0].relevance.status, 'no_keyword_overlap_in_retrieved_scope');
  assert.equal(result.records[0].relevance.semanticRelevance, 'not_assessed');
});
