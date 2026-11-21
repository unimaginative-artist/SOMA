import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BioPhysicsSimulator } from '../core/BioPhysicsSimulator.js';
import { MedicalDiscoveryScoreboard } from '../server/research/MedicalDiscoveryScoreboard.js';
import { MedicalBreakthroughLedger } from '../server/research/MedicalBreakthroughLedger.js';
import { DiscoveryGradeMedicalCortex } from '../arbiters/DiscoveryGradeMedicalCortex.js';
import { BiotechArbiter, resolveMedicalDossierDraft } from '../arbiters/BiotechArbiter.js';
import { OdinOrchestrator } from '../core/OdinOrchestrator.js';
import { buildMedicalResearchRecord, isMedicalMethodQuestion, medicalMethodCapabilityContext } from '../server/research/ScientificMethodCatalog.js';
import { createDiscordConversationAdapter } from '../server/discord/DiscordConversationAdapter.js';
import { isSomaSelfQuery } from '../server/context/SomaContextKernel.js';

test('legacy molecular screen cannot report binding energy, confidence or a biological verdict', async () => {
  const screen = new BioPhysicsSimulator();
  const result = await screen.simulateDocking('CCO', { name: 'KRAS' });
  assert.equal(result.status, 'unvalidated_model');
  assert.equal(result.passed, false);
  assert.equal(result.affinity, null);
  assert.equal(result.confidence, null);
  assert.equal(result.unit, null);
  assert.equal(result.eligibleForBiologicalConclusion, false);
  assert.match(result.reasoning, /no binding or non-binding conclusion/i);
});

test('Odin routes medical reasoning through the active BrainBridge reason method', async () => {
  const calls = [];
  const odin = new OdinOrchestrator({ system: { quadBrain: {
    reason: async (prompt, context) => {
      calls.push({ prompt, context });
      return { text: 'Research hypothesis only.' };
    }
  } } });
  const result = await odin.reasonRecurrent('Review the hypothesis.', 'logos', 'simple');
  assert.equal(result.response, 'Research hypothesis only.');
  assert.deepEqual(calls[0].context, { activeLobe: 'logos', preferredBrain: 'logos' });
});

test('research drafts remain distinct from biological positives and negatives', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-medical-methods-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const board = new MedicalDiscoveryScoreboard({ root });
  board.record({ target: 'KRAS', strand: 'G12D', outcome: 'research_draft',
    method: 'legacy_heuristic_disabled', evidenceGrade: 'plausible hypothesis', sourceLedger: { sourceCount: 0 } });
  const area = board.read().areas['KRAS:G12D'];
  assert.equal(area.runs, 1);
  assert.equal(area.researchDrafts, 1);
  assert.equal(area.positives, 0);
  assert.equal(area.negatives, 0);
  assert.equal(area.cumulativeScore, 0);
  board.record({ target: 'KRAS', strand: 'G12D', outcome: 'execution_failed',
    method: 'not_run', reason: 'Brain provider unavailable' });
  const afterFailure = board.read().areas['KRAS:G12D'];
  assert.equal(afterFailure.executionFailures, 1);
  assert.equal(afterFailure.positives, 0);
  assert.equal(afterFailure.negatives, 0);
});

test('literature lookup outage cannot become zero cooccurrences or novelty evidence', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => { throw new Error('offline'); };
  const result = await DiscoveryGradeMedicalCortex.prototype.checkCooccurrence('KRAS', 'SLC7A11');
  assert.equal(result.status, 'unavailable');
  assert.equal(result.count, null);
});

test('a missing literature bridge cannot create a fabricated breakthrough', async () => {
  const cortex = {
    fetchRealLiterature: async () => ({ papers: [], hitCount: 0 }),
    _extractTriplets: () => [],
    _findSharedMechanisms: () => [],
    checkCooccurrence: async () => ({ count: 0, status: 'verified' }),
    ledger: { recordBreakthrough: () => { throw new Error('must not record'); } }
  };
  const result = await DiscoveryGradeMedicalCortex.prototype.runDiscoveryMission.call(cortex,
    { entityA: 'KRAS', entityB: 'SLC7A11' });
  assert.equal(result.success, false);
  assert.equal(result.state, 'no_supported_bridge');
});

test('keyword overlap remains an unvalidated candidate without graph promotion or invented scores', async () => {
  let recorded = null;
  const cortex = {
    fetchRealLiterature: async () => ({ papers: [{ pmid: '123', title: 'Fixture', abstract: 'Fixture' }], hitCount: 1 }),
    _extractTriplets: () => [{ relation: 'CO_MENTIONED', object: 'ATM', pmid: '123', title: 'Fixture' }],
    _findSharedMechanisms: (a, b) => [{ mechanism: 'ATM', tripleA: a[0], tripleB: b[0] }],
    checkCooccurrence: async () => ({ count: 0, status: 'verified' }),
    _synthesizeHypothesis: async () => 'Unvalidated candidate',
    _designFalsificationExperiment: () => ({ modelSystem: 'undetermined' }),
    _persistToKnowledgeGraph: () => { throw new Error('must not promote to graph'); },
    ledger: { recordBreakthrough: value => { recorded = value; return value; } }
  };
  const result = await DiscoveryGradeMedicalCortex.prototype.runDiscoveryMission.call(cortex,
    { entityA: 'A', entityB: 'B' });
  assert.equal(result.success, true);
  assert.equal(recorded.status, 'candidate_unvalidated');
  assert.equal(recorded.evidenceMethod, 'abstract_keyword_overlap');
  assert.equal(recorded.discoveryScore, null);
  assert.equal(recorded.noveltyScore, null);
  assert.deepEqual(recorded.graphNodeIds, []);
});

test('candidate ledger does not invent interaction direction, novelty, or prior search counts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-medical-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new MedicalBreakthroughLedger({ root });
  const row = ledger.recordBreakthrough({ entityA: 'KRAS', entityB: 'SLC7A11', bridgeMechanism: 'shared keyword' });
  assert.equal(row.status, 'candidate_unvalidated');
  assert.equal(row.relationA, 'UNVERIFIED_RELATION');
  assert.equal(row.priorCooccurrences, null);
  assert.equal(row.discoveryScore, null);
  assert.equal(ledger.summary().highNoveltyCount, 0);
});

test('medical evidence grade does not call an unavailable screen a negative result', () => {
  const arbiter = Object.create(BiotechArbiter.prototype);
  arbiter._phaseResults = { sourceLedger: { sourceCount: 1 },
    physics: { status: 'unvalidated_model', passed: false } };
  const grade = arbiter._gradeEvidence();
  assert.equal(grade.overall, 'source-candidate research draft');
  assert.equal(grade.labels[1].label, 'molecular screening unavailable');
});

test('dossier timeout produces an explicit incomplete research draft', () => {
  const draft = resolveMedicalDossierDraft({ failed: true, error: 'dossier reasoning timeout' });
  assert.equal(draft.generationStatus, 'incomplete');
  assert.match(draft.text, /No final synthesis or biological conclusion/);
  assert.match(draft.error, /timeout/);
  const complete = resolveMedicalDossierDraft({ response: 'A bounded research synthesis.' });
  assert.equal(complete.generationStatus, 'completed');
  assert.equal(complete.error, null);
});

test('medical capability context identifies guidance and unavailable molecular execution', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-medical-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const context = medicalMethodCapabilityContext({ root, status: { active: true } });
  assert.equal(isMedicalMethodQuestion('Can you do medical discovery with RDKit?'), true);
  assert.equal(isSomaSelfQuery('RDKit capability?'), true);
  assert.match(context, /rdkit/);
  assert.match(context, /needing separate validated adapters/i);
  assert.match(context, /no validated docking, binding affinity/i);
  assert.match(context, /a1043ef544e3a100c28e70a736b6cf32554d0677/);
});

test('research record preserves source scope and labels the hypothesis unvalidated', () => {
  const record = buildMedicalResearchRecord({
    mission: { target: 'KRAS', strand: 'G12D', researchQuestion: 'What explains resistance?' },
    discoveryText: 'A possible mechanism requiring verification.',
    sourceLedger: { query: 'KRAS resistance', searchedAt: '2026-10-18T00:00:00Z',
      ingestionScope: 'search_result_metadata_and_snippets', sources: [
        { title: 'Paper', url: 'https://pubmed.ncbi.nlm.nih.gov/123/', snippet: 'Observed association.' },
        { title: 'Unresolved', url: null, snippet: 'No source URL.' }
      ] },
    physics: { status: 'unvalidated_model', method: 'legacy_heuristic_disabled',
      eligibleForBiologicalConclusion: false },
    evidenceGrade: { overall: 'literature-grounded research draft' }
  });
  assert.equal(record.status, 'research_hypothesis_unvalidated');
  assert.equal(record.sources.length, 1);
  assert.equal(record.sources[0].id.length, 16);
  assert.equal(record.searchBoundary.ingestionScope, 'search_result_metadata_and_snippets');
  assert.equal(record.molecularScreen.bindingConclusion, 'none');
  assert.equal(record.rivalExplanations.length, 2);
});

test('research record with no source receipts withholds model-invented citations', () => {
  const record = buildMedicalResearchRecord({
    mission: { target: 'KRAS', strand: 'G12D' },
    discoveryText: 'A fabricated paper [PMID: 12345678] proves binding.',
    sourceLedger: { sources: [], ingestionScope: 'no_external_sources' },
    physics: { status: 'unvalidated_model', method: 'legacy_heuristic_disabled' }
  });
  assert.equal(record.sources.length, 0);
  assert.doesNotMatch(record.hypothesisText, /12345678|proves binding/);
  assert.match(record.hypothesisText, /No usable source-free mechanism/);
  const usable = buildMedicalResearchRecord({
    mission: { target: 'KRAS', strand: 'G12D' },
    discoveryText: 'KRAS G12D resistance may involve an alternative pathway that can be tested in cell models.',
    sourceLedger: { sources: [], ingestionScope: 'no_external_sources' },
    priorLivingPaper: { id: 'kras-g12d', revision: 2, path: 'data/medical-lab/living-papers/kras-g12d.md' }
  });
  assert.match(usable.hypothesisText, /Unverified SOMA hypothesis.*alternative pathway/);
  assert.equal(usable.priorLivingPaper.id, 'kras-g12d');
});

test('medical research events reach the active shared learning pipeline with uncertainty intact', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-medical-learning-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = [];
  const lessons = [];
  const arbiter = Object.create(BiotechArbiter.prototype);
  arbiter._learningMemory = { hypotheses: {}, sourceFingerprints: {},
    summary: { totalEvents: 0, positives: 0, negatives: 0, lastLesson: null } };
  arbiter._learningAuditPath = path.join(root, 'learning-events.jsonl');
  arbiter._persistLearningMemory = () => {};
  arbiter.discoveryScoreboard = { record: () => ({ recommendation: 'continue_cautiously', utilityScore: 0.45 }) };
  arbiter.trainingDistiller = { recordLesson: row => lessons.push(row) };
  arbiter.system = { learningPipeline: { logInteraction: row => shared.push(row) } };
  arbiter._recordLearningEvent({ target: 'KRAS', strand: 'G12D', outcome: 'research_draft',
    method: 'legacy_heuristic_disabled', reason: 'No validated docking result',
    sourceLedger: { sources: [] }, lesson: 'Seek a validated method.' });
  assert.equal(shared.length, 1);
  assert.equal(shared[0].output.evidenceClass, 'research_only_unvalidated_screen');
  assert.equal(shared[0].metadata.success, false);
  assert.equal(lessons.length, 1);
  assert.match(lessons[0].context, /Source receipts: 0/);
  const event = JSON.parse(fs.readFileSync(arbiter._learningAuditPath, 'utf8').trim());
  assert.equal(event.evidenceClass, 'research_only_unvalidated_screen');
  arbiter._recordLearningEvent({ target: 'KRAS', strand: 'G12D', outcome: 'research_draft',
    method: 'legacy_heuristic_disabled', reason: 'No validated docking result',
    sourceLedger: { sources: [] }, lesson: 'Seek a validated method.' });
  assert.equal(shared.length, 2, 'every attempt remains in the shared evidence log');
  assert.equal(shared[1].metadata.redundantDraft, true);
  assert.equal(lessons.length, 1, 'repeated evidence-free draft does not become another training lesson');
});

test('Discord medical questions receive the verified capability and method status', async () => {
  const prompts = [];
  const adapter = createDiscordConversationAdapter({
    system: { biotechArbiter: { getStatus: () => ({ active: true }) } },
    brain: { reason: async (_prompt, options) => {
      prompts.push(options.systemPrompt || '');
      return { text: 'I can draft research hypotheses. RDKit still needs a separate adapter.' };
    } }
  });
  await adapter.processQuery('Can you use RDKit for medical research?',
    { rawMessage: 'Can you use RDKit for medical research?', isAdmin: true });
  assert.ok(prompts.length);
  assert.match(prompts[0], /VERIFIED SOMA MEDICAL RESEARCH CAPABILITY/);
  assert.match(prompts[0], /rdkit/);
  assert.match(prompts[0], /not a validated discovery/);
});
