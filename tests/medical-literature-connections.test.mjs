import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiscoveryGradeMedicalCortex, normalizeMedicalDiscoveryMission, assessMedicalConnectionDraft } from '../arbiters/DiscoveryGradeMedicalCortex.js';
import { MedicalBreakthroughLedger } from '../server/research/MedicalBreakthroughLedger.js';
import { NighttimeLearningOrchestrator } from '../core/NighttimeLearningOrchestrator.js';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-medical-connections-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cortex = Object.create(DiscoveryGradeMedicalCortex.prototype);
  Object.assign(cortex, { knownMechanisms: ['Hypoxia', 'Thrombosis', 'APP'], log: () => {},
    ledger: new MedicalBreakthroughLedger({ root }),
    priorResearch: { searchLivingTheses: () => [{ source: 'fixture/prior.md', snippet: 'Prior hypothesis: hypoxia may be context dependent.' }],
      searchArchive: () => [{ relativePath: 'fixture/rival.md', preview: 'A rival explanation must remain open.' }] },
    checkCooccurrence: async () => ({ status: 'verified', count: 0 }),
    fetchRealLiterature: async query => ({ status: 'ok', query, hitCount: 1, papers: [{
      pmid: query.includes('toxicity OR') ? '333' : query === 'New study' ? '111' : '222',
      title: query.includes('toxicity OR') ? 'Fixture adverse result' : 'Fixture hypoxia finding',
      abstract: 'Hypoxia was observed in mice. This does not establish a human benefit.',
      url: `https://pubmed.ncbi.nlm.nih.gov/${query === 'New study' ? '111' : '222'}/`
    }] }), _callLogos: async () => null });
  return cortex;
}

test('intake preserves a route topic and comparison rather than searching undefined', () => {
  assert.equal(normalizeMedicalDiscoveryMission('New study', ['Hypoxia']).entityB, 'Hypoxia');
  assert.equal(normalizeMedicalDiscoveryMission({ topic: 'New study', stack: ['Thrombosis'] }).entityA, 'New study');
  for (const invalid of [null, undefined, '', [], 42, {}, { entityA: {} }, { entityA: 'A', entityB: 'a' }]) {
    assert.equal(normalizeMedicalDiscoveryMission(invalid), null);
  }
});

test('single-topic expansion uses a source-observed mechanism and retains prior and opposing search receipts', async t => {
  const cortex = setup(t);
  let prompt;
  cortex._callLogos = async value => { prompt = value; return 'Candidate only (PMID:111; PMID:222); independent direction-specific evidence remains missing.'; };
  const result = await cortex.runDiscoveryMission('New study');
  assert.equal(result.success, true);
  const row = result.breakthrough;
  assert.equal(row.entityA, 'New study');
  assert.equal(row.entityB, 'Hypoxia');
  assert.equal(row.status, 'candidate_unvalidated');
  assert.equal(row.searchCoverage.comprehensive, false);
  assert.equal(row.searchCoverage.fullTextRead, false);
  assert.equal(row.searchCoverage.independentConfirmation, false);
  assert.equal(row.searchCoverage.distinctBridgeSources, 2);
  assert.equal(row.evidence.length, 2);
  assert.equal(row.evidence[0].sourceId, 'PMID:111');
  assert.equal(row.counterEvidence.sources[0].sourceId, 'PMID:333');
  assert.equal(row.priorResearch.length, 2);
  assert.match(prompt, /fixture\/prior.md/);
  assert.match(prompt, /rival explanation must remain open/);
  assert.match(prompt, /Hypoxia was observed in mice/);
  assert.match(prompt, /PMID:333/);
  assert.match(prompt, /Search hits are not verified contradictions/);
  assert.deepEqual(row.graphNodeIds, []);
  assert.equal(row.discoveryScore, null);
  assert.equal(row.hypothesisGeneration.status, 'model_draft_attributed_unvalidated');
  assert.equal(cortex.ledger.getAll()[0].priorResearch[0].source, 'fixture/prior.md');
});

test('a fluent but unattributed model answer becomes an explicit observation-only fallback', async t => {
  const cortex = setup(t);
  cortex._callLogos = async () => 'These complex pathways establish a novel mechanistic connection and merit human trials.';
  const result = await cortex.runDiscoveryMission('New study');
  assert.equal(result.breakthrough.hypothesisGeneration.status, 'deterministic_observation_only');
  assert.deepEqual(result.breakthrough.hypothesisGeneration.attribution.reasons, ['missing_bridge_source_attribution']);
  assert.doesNotMatch(result.breakthrough.hypothesis, /novel mechanistic/);
  assert.match(result.breakthrough.hypothesis, /No source-attributed model synthesis was accepted/);
});

test('invented source identifiers cannot pass the attribution gate', () => {
  const result = assessMedicalConnectionDraft('PMID:111, PMID:222 and PMID:999 establish this.',
    { evidence: [{ sourceId: 'PMID:111' }, { sourceId: 'PMID:222' }] });
  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes('unknown_source_reference'));
});

test('attributed revision can supersede an observation-only record without duplicating identical replays', async t => {
  const cortex = setup(t);
  const first = await cortex.runDiscoveryMission('New study');
  assert.equal(first.breakthrough.hypothesisGeneration.status, 'deterministic_observation_only');
  cortex._callLogos = async () => 'This is only a candidate comparison (PMID:111, PMID:222), not independent confirmation.';
  const second = await cortex.runDiscoveryMission('New study');
  assert.notEqual(first.breakthrough.id, second.breakthrough.id);
  assert.equal(second.breakthrough.hypothesisGeneration.status, 'model_draft_attributed_unvalidated');
  await cortex.runDiscoveryMission('New study');
  assert.equal(cortex.ledger.getAll().length, 2);
});

test('no observed mechanism stops a single-topic mission without inventing a comparison', async t => {
  const cortex = setup(t);
  let calls = 0;
  cortex.fetchRealLiterature = async () => { calls++; return { status: 'ok', papers: [{ title: 'Unrelated', abstract: 'No relevant terms.' }] }; };
  const result = await cortex.runDiscoveryMission('New study');
  assert.equal(result.success, false);
  assert.equal(result.state, 'no_supported_bridge');
  assert.equal(calls, 1);
  assert.equal(cortex.ledger.getAll().length, 0);
});

test('source outage cannot masquerade as an empty successful literature search', async t => {
  const cortex = setup(t);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => { throw new Error('offline'); };
  cortex.fetchRealLiterature = DiscoveryGradeMedicalCortex.prototype.fetchRealLiterature;
  const result = await cortex.runDiscoveryMission('New study');
  assert.equal(result.state, 'literature_unavailable');
  assert.equal(cortex.ledger.getAll().length, 0);
});

test('counterevidence outage and repeated papers remain explicit uncertainty, not confirmation', async t => {
  const cortex = setup(t);
  cortex.fetchRealLiterature = async query => query.includes('toxicity OR')
    ? { status: 'unavailable', papers: [] }
    : { status: 'ok', papers: [{ pmid: '111', title: 'Hypoxia', abstract: 'Hypoxia in a mouse model.' }] };
  const result = await cortex.runDiscoveryMission('New study');
  assert.equal(result.breakthrough.counterEvidence.status, 'unavailable');
  assert.equal(result.breakthrough.searchCoverage.distinctBridgeSources, 1);
  assert.equal(result.breakthrough.searchCoverage.independentConfirmation, false);
});

test('mechanism matching uses word boundaries rather than APP in an unrelated word', t => {
  const cortex = setup(t);
  assert.deepEqual(cortex._extractTriplets('Topic', [{ title: 'Apoptosis and application', abstract: '' }], 'Research'), []);
});

test('replaying identical evidence returns the persisted entry while changed evidence gets a new record', async t => {
  const cortex = setup(t);
  const first = await cortex.runDiscoveryMission('New study', ['Hypoxia']);
  const second = await cortex.runDiscoveryMission('New study', ['Hypoxia']);
  assert.equal(first.breakthrough.id, second.breakthrough.id);
  assert.equal(cortex.ledger.getAll().length, 1);
  cortex.priorResearch.searchArchive = () => [{ relativePath: 'fixture/new-rival.md', preview: 'New counterexample.' }];
  await cortex.runDiscoveryMission('New study', ['Hypoxia']);
  assert.equal(cortex.ledger.getAll().length, 2);
});

test('failure to persist cannot claim a recorded candidate', async t => {
  const cortex = setup(t);
  cortex.ledger = { recordBreakthrough: () => null };
  const result = await cortex.runDiscoveryMission('New study', ['Hypoxia']);
  assert.equal(result.success, false);
  assert.equal(result.state, 'persistence_unavailable');
});

test('background research uses the actual reason interface with local background priority', async t => {
  const cortex = setup(t);
  let options;
  cortex.quadBrain = { reason: async (_prompt, context) => { options = context; return { text: 'Hypothesis only.' }; },
    callBrain: () => { throw new Error('must prefer reason'); } };
  cortex._callLogos = DiscoveryGradeMedicalCortex.prototype._callLogos;
  assert.equal(await cortex._callLogos('Fixture'), 'Hypothesis only.');
  assert.equal(options.priority, 'background');
  assert.equal(options.forceLocal, true);
  assert.deepEqual(options.tools, []);
});

test('nighttime discovery prefers the current cortex, awaits it, and preserves incomplete outcomes', async () => {
  let settled = false;
  let seen;
  const result = await NighttimeLearningOrchestrator.prototype.medicalMission.call({ name: 'Fixture', system: {
    discoveryGradeMedical: { runDiscoveryMission: async params => {
      seen = params;
      await new Promise(resolve => setTimeout(resolve, 5));
      settled = true;
      return { success: false, state: 'no_supported_bridge' };
    } }, medicalDiscovery: { conductResearch: () => { throw new Error('old cortex'); } }
  } }, { topic: 'New study', comparisons: ['Hypoxia'] });
  assert.equal(settled, true);
  assert.deepEqual(seen, { entityA: 'New study', comparisons: ['Hypoxia'] });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.success, false);
});

test('nighttime constructor preserves an explicitly injected live system reference', () => {
  const system = {};
  const orchestrator = new NighttimeLearningOrchestrator({ system });
  system.discoveryGradeMedical = { name: 'Later-loaded cortex' };
  assert.equal(orchestrator.system.discoveryGradeMedical.name, 'Later-loaded cortex');
});

test('claim traces reach synthesis and persisted candidate without becoming scientific verification', async t => {
  const cortex = setup(t);
  let prompt;
  cortex._callLogos = async value => { prompt = value; return null; };
  const result = await cortex.runDiscoveryMission({ entityA: 'New study', entityB: 'Hypoxia',
    claims: [{ text: 'A mouse observation is not a human efficacy result.', sourceId: 'PMID:111',
      quote: 'Hypoxia was observed in mice.' }] });
  const trace = result.breakthrough.claimTracing.records[0];
  assert.equal(trace.passageStatus, 'quote_found');
  assert.equal(trace.truth, 'UNCERTAIN');
  assert.equal(trace.support, 'not_assessed');
  assert.match(prompt, /Claim trace records distinguish quote presence from support/);
  assert.match(prompt, /Hypoxia was observed in mice/);
  assert.equal(cortex.ledger.getAll()[0].claimTracing.records[0].claimId, trace.claimId);
});
