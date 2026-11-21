import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMedicalLivingLibrary, medicalTopicFor, readMedicalLivingPapers } from '../server/research/MedicalLivingLibrary.js';
import { buildMedicalResearchContext } from '../server/research/MedicalResearchRetrieval.js';

test('archive becomes 20 traceable living papers and duplicate inputs do not create a new revision', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-living-medical-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, 'data', 'vault', 'archive', 'medical');
  fs.mkdirSync(archive, { recursive: true });
  const discovery = `---\ntarget: "KRAS"\nstrand: "G12D"\n---\n# Lab cycle\n## Output\n- KRAS G12D may show a resistance bypass through an alternative pathway and needs direct testing.\n- However, KRAS G12D resistance may vary by model and the proposed bypass could fail in a second context.\n`;
  fs.writeFileSync(path.join(archive, 'folio.medlab.discovery.kras.one.md'), discovery);
  fs.writeFileSync(path.join(archive, 'folio.medlab.discovery.kras.two.md'), discovery);
  fs.writeFileSync(path.join(archive, 'folio.medlab.discovery.tp53.one.md'),
    '---\ntarget: "TP53"\n---\n## Output\n- TP53 pathway response may depend on cell state and requires a direct comparison across model systems.\n- However, TP53 pathway behavior could reverse in a different tissue context and should be tested.\n');
  fs.writeFileSync(path.join(archive, 'folio.medlab.negative.kras.three.md'),
    '---\ntarget: "KRAS"\nstrand: "G12D"\n---\n# Physics veto\n- Affinity: -5.6 kcal/mol\n');
  fs.writeFileSync(path.join(archive, 'folio.soma-medlab.discovery-missions.kras.four.md'),
    '---\ntarget: "KRAS"\n---\n# Derived copy\n');
  assert.equal(medicalTopicFor('KRAS', 'G12D'), 'kras-g12d');
  const first = await buildMedicalLivingLibrary({ root });
  assert.equal(first.paperCount, 20);
  assert.equal(first.indexedFolios, 5);
  const paperPath = path.join(first.outputDir, 'kras-g12d.md');
  const paper = fs.readFileSync(paperPath, 'utf8');
  assert.match(paper, /resistance bypass through an alternative pathway/);
  assert.match(paper, /However, KRAS G12D resistance may vary/);
  assert.match(paper, /Repeated in 2 folios/);
  assert.match(paper, /Historical heuristic vetoes: 1/);
  assert.doesNotMatch(paper, /-5\.6 kcal/);
  const manifest = fs.readFileSync(path.join(first.outputDir, 'manifest.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(manifest.length, 5);
  assert.ok(manifest.every(row => row.sha256.length === 64));
  const second = await buildMedicalLivingLibrary({ root });
  assert.deepEqual(second.revised, []);
  assert.equal(fs.readFileSync(paperPath, 'utf8'), paper);
  const read = await readMedicalLivingPapers('KRAS G12D research', { root });
  assert.equal(read[0].id, 'kras-g12d');
  const context = await buildMedicalResearchContext('KRAS G12D research', { root });
  assert.match(context, /Living paper: kras-g12d/);
  assert.match(context, /resistance bypass through an alternative pathway/);
  const comparison = await buildMedicalResearchContext('Compare your KRAS and TP53 research papers', { root });
  assert.match(comparison, /Living paper: kras-general/);
  assert.match(comparison, /Living paper: tp53-general/);
  assert.match(comparison, /TP53 pathway response may depend on cell state/);
  assert.match(comparison, /TP53 pathway behavior could reverse/);

  const records = path.join(root, 'data', 'medical-lab', 'research-records');
  fs.mkdirSync(records, { recursive: true });
  const novel = { recordId: 'medresearch-novel', target: 'KRAS', strand: 'G12D',
    createdAt: '2026-10-18T12:00:00Z', researchQuestion: 'Does the bypass differ by cell state?',
    hypothesisText: 'Unverified SOMA hypothesis: cell state may change bypass signaling.',
    evidenceGrade: 'unsupported research draft', status: 'research_hypothesis_unvalidated', sources: [] };
  fs.writeFileSync(path.join(records, `${novel.recordId}.json`), JSON.stringify(novel));
  const third = await buildMedicalLivingLibrary({ root });
  assert.deepEqual(third.revised, ['kras-g12d']);
  assert.match(fs.readFileSync(paperPath, 'utf8'), /Does the bypass differ by cell state/);
  assert.match(fs.readFileSync(paperPath, 'utf8'), /## Recent candidate hypotheses\n- cell state may change bypass signaling/);
  fs.writeFileSync(path.join(records, 'medresearch-repeated.json'),
    JSON.stringify({ ...novel, recordId: 'medresearch-repeated', createdAt: '2026-10-18T13:00:00Z' }));
  const fourth = await buildMedicalLivingLibrary({ root });
  assert.deepEqual(fourth.revised, []);
});
