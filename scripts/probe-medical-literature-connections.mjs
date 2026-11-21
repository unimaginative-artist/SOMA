import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DiscoveryGradeMedicalCortex } from '../arbiters/DiscoveryGradeMedicalCortex.js';
import { MedicalBreakthroughLedger } from '../server/research/MedicalBreakthroughLedger.js';

const root = process.cwd();
const sourceFiles = ['arbiters/DiscoveryGradeMedicalCortex.js', 'server/research/MedicalBreakthroughLedger.js',
  'core/NighttimeLearningOrchestrator.js', 'server/routes/somaRoutes.js', 'server/research/MedicalClaimTrace.js'];
const hashes = async () => Object.fromEntries(await Promise.all(sourceFiles.map(async file =>
  [file, createHash('sha256').update(await fs.readFile(path.join(root, file))).digest('hex')])));
const before = await hashes();
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-medical-live-'));
const startedAt = new Date().toISOString();
let cortex;
const synthesis = { attempted: false, responseReceived: false, provider: null, model: null };
try {
  // No production ledger, memory, graph, tools, cloud model or scheduler writes.
  const quadBrain = process.argv.includes('--synthesize') ? { reason: async (query, context) => {
    synthesis.attempted = true;
    const response = await fetch('http://127.0.0.1:3001/api/quadbrain/query', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: query, context }), signal: AbortSignal.timeout(24_000)
    });
    if (!response.ok) throw new Error(`Local brain API HTTP ${response.status}`);
    const data = await response.json();
    const result = data.result || data;
    synthesis.responseReceived = !!(result.text || result.response) && !result.degraded && result.provider !== 'local-degraded';
    synthesis.provider = result.provider || null;
    synthesis.model = result.model || null;
    synthesis.durationMs = result.durationMs || null;
    if (!synthesis.responseReceived) throw new Error('No usable local synthesis result');
    return result;
  } } : null;
  cortex = new DiscoveryGradeMedicalCortex({ ledger: new MedicalBreakthroughLedger({ root: temp }), quadBrain });
  const mission = { entityA: 'AUN bacterial consortium tumour vascular effects',
    sourceQuery: 'DOI:10.1038/s41551-025-01459-9',
    counterQuery: '("Proteus mirabilis" AND cancer) AND (toxicity OR adverse OR safety OR limitation)',
    entityB: 'pancreatic cancer thrombosis',
    mechanisms: ['Thrombosis', 'Hypoxia', 'Platelet aggregation'],
    humanNeed: 'Compare tumour-local vascular observations with the broader thrombosis literature; do not equate them.' };
  if (process.argv.includes('--trace-claims')) mission.claims = [
    { text: 'The paper reports tumour-local thrombosis and vascular collapse in experimental models.',
      sourceId: 'PMID:40764397', relevanceTerms: ['thrombosis'],
      quote: 'the bacterial consortium triggered selective intratumoural thrombosis and vascular collapse' },
    { text: 'Deliberately unsupported probe assertion: this treatment cured every human patient.',
      sourceId: 'PMID:40764397', quote: 'This treatment cured every human patient.' }
  ];
  const result = await cortex.runDiscoveryMission(mission);
  const after = await hashes();
  const sourceUnchanged = JSON.stringify(before) === JSON.stringify(after);
  const receipt = { kind: 'bounded_medical_literature_connection_probe', startedAt,
    finishedAt: new Date().toISOString(), mission, result, sourceHashes: after, sourceUnchanged,
    checks: { candidatePersistedInIsolatedLedger: cortex.ledger.getAll().length === 1,
      suppliedSeedRetrieved: result.breakthrough?.evidence?.some(row => row.doi === '10.1038/s41551-025-01459-9') || false,
      evidenceReferencesPresent: result.breakthrough?.evidence?.every(row => row.sourceId && row.url) || false,
      noBiologicalValidationClaimed: result.breakthrough?.status === 'candidate_unvalidated'
        && result.breakthrough?.searchCoverage?.independentConfirmation === false },
    synthesis,
    limits: { productionDeployed: false, modelSynthesisExecuted: synthesis.responseReceived, independentScientificValidation: false,
      note: 'Live metadata/abstract retrieval with an unvalidated synthesis or explicit deterministic fallback; not proof of a new connection or clinical benefit.' } };
  if (process.argv.includes('--synthesize')) receipt.checks.requestedLocalSynthesisReceived = synthesis.responseReceived;
  if (process.argv.includes('--synthesize')) receipt.checks.attributedSynthesisAccepted =
    result.breakthrough?.hypothesisGeneration?.status === 'model_draft_attributed_unvalidated';
  if (process.argv.includes('--trace-claims')) {
    const rows = result.breakthrough?.claimTracing?.records || [];
    receipt.checks.genuineQuoteFound = rows[0]?.passageStatus === 'quote_found';
    receipt.checks.fabricatedQuoteNotFound = rows[1]?.passageStatus === 'quote_not_found_in_retrieved_scope';
    receipt.checks.claimTruthNotInvented = rows.length === 2 && rows.every(row => row.truth === 'UNCERTAIN' && row.support === 'not_assessed');
    receipt.checks.identifiedOpenAccessTextRetrieved = rows[0]?.document?.fullTextRetrieved === true;
  }
  const passed = sourceUnchanged && result.success && Object.values(receipt.checks).every(Boolean);
  receipt.truth = passed ? 'TRUE' : 'UNCERTAIN';
  const output = path.join(root, 'data', 'repair-verification', `medical-connections-${Date.now()}.json`);
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify({ output, truth: receipt.truth, state: result.state,
    bridge: result.breakthrough?.bridgeMechanism, checks: receipt.checks,
    distinctSources: result.breakthrough?.searchCoverage?.distinctBridgeSources }, null, 2));
  if (!passed) process.exitCode = 1;
} finally {
  await cortex?.shutdown();
  await fs.rm(temp, { recursive: true, force: true });
}
