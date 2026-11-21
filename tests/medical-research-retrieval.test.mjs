import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMedicalResearchContext, lookupMedicalResearch } from '../server/research/MedicalResearchRetrieval.js';
import { buildSomaContext } from '../server/context/SomaContextKernel.js';
import { createDiscordConversationAdapter } from '../server/discord/DiscordConversationAdapter.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-medical-retrieval-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'medresearch-test-kras';
  const name = 'folio.medlab.kras.g12d.123.md';
  const archive = path.join(root, 'data', 'vault', 'archive', 'medical', name);
  const recordDir = path.join(root, 'data', 'medical-lab', 'research-records');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.mkdirSync(recordDir, { recursive: true });
  fs.writeFileSync(archive, '---\ntitle: KRAS dossier\n---\n# KRAS research draft\nNo verified binding result.');
  fs.writeFileSync(path.join(recordDir, `${id}.json`), JSON.stringify({
    recordId: id, createdAt: '2026-10-18T12:00:00Z', status: 'research_hypothesis_unvalidated',
    target: 'KRAS', strand: 'G12D', researchQuestion: 'What explains resistance?',
    hypothesisText: 'Model-generated citation text was withheld.',
    evidenceGrade: 'unsupported research draft',
    searchBoundary: { ingestionScope: 'no_external_sources' }, sources: [],
    molecularScreen: { method: 'legacy_heuristic_disabled', bindingConclusion: 'none' },
    reflectionPath: path.join(root, 'data', 'vault', 'reflections', name)
  }));
  return { root, id };
}

test('medical retrieval follows an archived reflection and keeps its evidence label', async t => {
  const { root, id } = fixture(t);
  const rows = await lookupMedicalResearch('What did you find on KRAS G12D?', { root });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recordId, id);
  assert.match(rows[0].reflectionPath, /archive\/medical\/folio\.medlab/);
  assert.match(rows[0].reflectionExcerpt, /KRAS research draft/);
  assert.equal(rows[0].sourceCount, 0);
  assert.deepEqual(await lookupMedicalResearch('TP53 papers?', { root }), []);
  assert.deepEqual(await lookupMedicalResearch('How is the weather?', { root }), []);
  const context = await buildMedicalResearchContext('KRAS G12D papers?', { root });
  assert.match(context, /medresearch-test-kras/);
  assert.match(context, /working research/);
  assert.match(context, /0 source URL receipts/);
  assert.match(context, /reflection read: data\/vault\/archive\/medical/);
  fs.writeFileSync(path.join(root, 'data', 'vault', 'archive', 'medical', 'folio.medlab.tp53.r175h.123.md'),
    '# Old draft\nDocking affinity: -5.6 kcal/mol');
  const legacy = await buildMedicalResearchContext('TP53 papers?', { root });
  assert.match(legacy, /Legacy medical reflection archive: 1 TP53 folios/);
  assert.doesNotMatch(legacy, /-5\.6 kcal/);
});

test('Command Bridge self-context includes the read record for a medical question', async t => {
  const { root, id } = fixture(t);
  const context = await buildSomaContext('What did you find on KRAS G12D?',
    { medicalResearchRoot: root, includeUser: false });
  assert.match(context, /READ MEDICAL RESEARCH RECORDS/);
  assert.match(context, new RegExp(id));
  assert.match(context, /unsupported research draft/);
});

test('Discord owner gets read research context; a non-owner gets no private research excerpt', async () => {
  const prompts = [];
  const adapter = createDiscordConversationAdapter({
    system: {},
    brain: { reason: async (_prompt, options) => {
      prompts.push(options.systemPrompt);
      return { text: 'The KRAS record is an unsupported draft with no source receipts.' };
    } },
    medicalResearchContextBuilder: async () => '[READ MEDICAL RESEARCH RECORDS]\nRecord: medresearch-test-kras\n[/READ MEDICAL RESEARCH RECORDS]'
  });
  await adapter.processQuery('What did you find on KRAS G12D?',
    { rawMessage: 'What did you find on KRAS G12D?', isAdmin: true, guildId: 'DM' });
  assert.match(prompts[0], /medresearch-test-kras/);
  await adapter.processQuery('What did you find on KRAS G12D?',
    { rawMessage: 'What did you find on KRAS G12D?', isAdmin: false, guildId: 'DM' });
  assert.doesNotMatch(prompts[1], /medresearch-test-kras/);
  for (const guildId of ['shared', undefined]) {
    await adapter.processQuery('What did you find on KRAS G12D?', { isAdmin:true, guildId });
    assert.doesNotMatch(prompts.at(-1), /medresearch-test-kras/);
  }
});
