import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Reviewed source snapshot. These are research procedures, not installed Python
// packages or evidence that a result has been experimentally validated.
export const SCIENTIFIC_SKILLS_SOURCE = Object.freeze({
  repository: 'https://github.com/K-Dense-AI/scientific-agent-skills',
  commit: 'a1043ef544e3a100c28e70a736b6cf32554d0677',
  license: 'MIT repository license; review individual skill and dataset terms'
});

export const MEDICAL_METHODS = Object.freeze([
  { id: 'hypothesis-generation', use: 'Record observations, rival explanations, predictions and falsification criteria.',
    trigger: 'medical hypothesis or discovery proposal', execution: 'method_guidance' },
  { id: 'database-lookup', use: 'Retrieve primary records with identifiers, query, date and source provenance.',
    trigger: 'literature or database search', execution: 'method_guidance' },
  { id: 'depmap', use: 'Compare cancer dependencies in a named, checksum-verified release.',
    trigger: 'KRAS or TP53 dependency question', execution: 'requires_separate_dataset_and_python_adapter' },
  { id: 'rdkit', use: 'Parse and standardize molecular structures and compute descriptors.',
    trigger: 'actual SMILES or SDF molecule', execution: 'requires_separate_rdkit_adapter' },
  { id: 'pytdc', use: 'Benchmark therapeutic prediction against a pinned dataset and held-out split.',
    trigger: 'therapeutic model evaluation', execution: 'requires_separate_python_environment' },
  { id: 'deepchem', use: 'Train and evaluate molecular prediction models with scaffold or temporal holdouts.',
    trigger: 'molecular ML experiment', execution: 'requires_separate_python_environment' }
]);

function unverifiedHypothesis(text) {
  const safe = String(text || '').split(/(?<=[.!?])\s+|\r?\n/)
    .filter(sentence => !/\b(?:PMID|DOI|https?:\/\/|patient|dose|dosage|clinical recommendation|cure)\b/i.test(sentence))
    .filter(sentence => !/\b(?:proves?|confirmed?|demonstrated?)\s+(?:binding|efficacy|clinical benefit)\b/i.test(sentence))
    .join(' ').replace(/\s+/g, ' ').trim().slice(0, 1600);
  return safe ? `Unverified SOMA hypothesis without source receipts: ${safe}`
    : 'No usable source-free mechanism was recorded; a research hypothesis remains to be developed.';
}

export function buildMedicalResearchRecord({ mission = {}, sourceLedger = {}, physics = {},
  discoveryText = '', evidenceGrade = {}, priorLivingPaper = null,
  createdAt = new Date().toISOString() } = {}) {
  const sources = (Array.isArray(sourceLedger.sources) ? sourceLedger.sources : []).slice(0, 10)
    .filter(source => typeof source.url === 'string' && /^https:\/\//i.test(source.url))
    .map(source => ({
      id: createHash('sha256').update(source.url).digest('hex').slice(0, 16),
      title: String(source.title || '').slice(0, 240),
      url: source.url,
      kind: source.kind || 'source_candidate',
      receiptTool: source.receiptTool || null,
      snippet: String(source.snippet || '').slice(0, 800)
    }));
  return {
    schemaVersion: 1,
    recordId: `medresearch-${randomUUID()}`,
    createdAt,
    status: 'research_hypothesis_unvalidated',
    target: String(mission.target || 'unknown').slice(0, 100),
    strand: String(mission.strand || 'unknown').slice(0, 100),
    researchQuestion: String(mission.researchQuestion || '').slice(0, 1200),
    hypothesisText: sources.length
      ? String(discoveryText || '').slice(0, 4000)
      : unverifiedHypothesis(discoveryText),
    priorLivingPaper: priorLivingPaper ? {
      id: priorLivingPaper.id, revision: priorLivingPaper.revision, path: priorLivingPaper.path
    } : null,
    claimType: 'candidate_mechanistic_hypothesis',
    rivalExplanations: [
      'The apparent link may reflect shared terminology or literature-selection bias.',
      'The proposed mechanism may differ by biological context or measurement.'
    ],
    searchBoundary: { query: String(sourceLedger.query || '').slice(0, 1500),
      searchedAt: sourceLedger.searchedAt || null, ingestionScope: sourceLedger.ingestionScope || 'unknown' },
    sources,
    molecularScreen: { status: physics.status || 'unavailable', method: physics.method || 'unrecorded',
      bindingConclusion: physics.eligibleForBiologicalConclusion === true ? 'requires_independent_validation' : 'none' },
    evidenceGrade: String(evidenceGrade.overall || 'ungraded'),
    nextVerification: 'Check source-to-claim links, obtain direction-specific evidence, and test a prespecified rival with a validated method.',
    methodSource: SCIENTIFIC_SKILLS_SOURCE
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

export function medicalMethodCapabilityContext({ root = process.cwd(), status = null } = {}) {
  const board = readJson(path.join(root, 'data/medical-lab/discovery-scoreboard.json'), { areas: {} });
  const areas = Object.values(board.areas || {});
  const totals = areas.reduce((sum, area) => {
    sum.runs += Number(area.runs || 0);
    sum.positives += Number(area.positives || 0);
    sum.negatives += Number(area.negatives || 0);
    sum.researchDrafts += Number(area.researchDrafts || 0);
    return sum;
  }, { runs: 0, positives: 0, negatives: 0, researchDrafts: 0 });
  const labReady = status?.active === true;
  return [
    '[VERIFIED SOMA MEDICAL RESEARCH CAPABILITY]',
    `Medical lab runtime: ${labReady ? 'active' : 'not verified active in this context'}.`,
    'The lab can search literature, draft hypotheses and research dossiers, and record outcomes and lessons. New dossiers carry a machine-readable research record. A dossier or model score is not a validated discovery.',
    'The old character-count/hash molecular screen is disabled. No validated docking, binding affinity, clinical treatment, or patient-specific capability is established.',
    `Medical scoreboard as stored: ${totals.runs} runs, ${totals.positives} historical positives, ${totals.negatives} historical negatives, ${totals.researchDrafts} research drafts. Historical counts include the former unvalidated screen; do not interpret them as biological outcomes.`,
    `Reviewed scientific-method source: ${SCIENTIFIC_SKILLS_SOURCE.repository} at ${SCIENTIFIC_SKILLS_SOURCE.commit}.`,
    `Available method guidance: ${MEDICAL_METHODS.filter(item => item.execution === 'method_guidance').map(item => item.id).join(', ')}.`,
    `Methods needing separate validated adapters/data: ${MEDICAL_METHODS.filter(item => item.execution !== 'method_guidance').map(item => item.id).join(', ')}.`,
    'For claims about a specific experiment, read its source and execution receipts before saying it was done.',
    '[/VERIFIED SOMA MEDICAL RESEARCH CAPABILITY]'
  ].join('\n');
}

export function isMedicalMethodQuestion(value = '') {
  return /\b(?:medical|medlab|biotech|biomedical|drug discovery|molecular|docking|pubmed|depmap|rdkit|scientific agent skills|scientific research)\b/i.test(String(value));
}
