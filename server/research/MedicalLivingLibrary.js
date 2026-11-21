import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const TARGETS = ['KRAS', 'TP53', 'PCSK9', 'APP', 'ACE2'];
const PAPER_FORMAT_VERSION = 2;
const STRANDS = {
  KRAS: ['G12D', 'G12V', 'G12C'],
  TP53: ['R175H', 'R248Q', 'Y220C'],
  PCSK9: ['Inflammation_Interface', 'LDLR_Recycling', 'Familial_Hypercholesterolemia'],
  APP: ['Amyloid_Processing', 'Tau_Interface', 'Microglial_Clearance'],
  ACE2: ['Vascular_Inflammation', 'Renin_Angiotensin_Balance']
};

export const MEDICAL_LIVING_TOPICS = Object.freeze([
  ...TARGETS.flatMap(target => STRANDS[target].map(strand => ({
    id: `${target.toLowerCase()}-${strand.toLowerCase().replaceAll('_', '-')}`, target, strand
  }))),
  ...TARGETS.map(target => ({ id: `${target.toLowerCase()}-general`, target, strand: 'general' })),
  { id: 'cross-domain', target: 'CROSS_DOMAIN', strand: 'general' }
]);

const norm = value => String(value || '').replace(/["']/g, '').trim();
const key = value => norm(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
const hash = value => createHash('sha256').update(value).digest('hex');
const rel = (root, file) => path.relative(root, file).replaceAll('\\', '/');

export function medicalTopicFor(target, strand = '') {
  const known = TARGETS.find(item => key(item) === key(target));
  if (!known) return 'cross-domain';
  const specific = STRANDS[known].find(item => key(item) === key(strand));
  return specific ? `${known.toLowerCase()}-${specific.toLowerCase().replaceAll('_', '-')}` : `${known.toLowerCase()}-general`;
}

function frontmatter(text, name) {
  const head = text.startsWith('---') ? text.slice(3, text.indexOf('\n---', 3)) : '';
  const field = label => norm(head.match(new RegExp(`^${label}:\\s*(.+)$`, 'mi'))?.[1]);
  let target = field('target');
  if (!TARGETS.some(item => key(item) === key(target))) {
    const match = name.match(/(?:^|\.)(kras|tp53|pcsk9|app|ace2)(?:\.|-)/i)
      || text.slice(0, 700).match(/(?:target|topic):\s*(KRAS|TP53|PCSK9|APP|ACE2)\b/i);
    target = match?.[1] || target;
  }
  return { target, strand: field('strand'), title: field('title'), createdAt: field('createdAt') };
}

function sourceKind(name) {
  if (/^folio\.soma-medlab\./i.test(name)) return 'derived_ingestion_folio';
  if (/^folio\.medlab\.negative\./i.test(name)) return 'legacy_heuristic_veto';
  if (/^folio\.medlab\.discovery\./i.test(name)) return 'self_generated_discovery';
  if (/^folio\.medlab\./i.test(name)) return 'self_generated_dossier';
  return 'other_medical_note';
}

function candidateLines(text, target, kind) {
  if (kind === 'derived_ingestion_folio' || kind === 'legacy_heuristic_veto') return [];
  const body = text.replace(/^---[\s\S]*?---\s*/, '');
  const section = kind === 'self_generated_discovery'
    ? body.split('## Output')[1]?.split(/\n## /)[0] || ''
    : body.split('## Manuscript Draft')[1]?.split(/\n## /)[0] || '';
  if (!section) return [];
  const rows = section.split(/\r?\n/)
    .filter(line => /^(?:\s*[-*]\s+|\s*\*\*[^*]+\*\*:)/.test(line))
    .map(line => line.replace(/^\s*[-*]\s+/, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim())
    .filter(line => line.length >= 55 && line.length <= 450)
    .filter(line => !/\b(?:PMID|DOI|mg\/kg|dose|dosage|administer|clinical trial|patient instructions|synthesis)\b/i.test(line))
    .filter(line => !/\b(?:Agentic Execution|PDF processing|Kevin|SOMA|tool call|your stack)\b/i.test(line))
    .filter(line => !TARGETS.includes(target.toUpperCase()) || new RegExp(`\\b${target}\\b`, 'i').test(line));
  return [...new Set(rows)].slice(0, 12);
}

function addClaim(group, text, sourcePath) {
  const normalized = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normalized) return;
  const isTension = /\b(?:however|but|whereas|contradict|risk|limited|fails?|insufficient|paradox|uncertain)\b/i.test(text);
  const map = isTension ? group.tensions : group.proposals;
  const item = map.get(normalized) || { text: text.slice(0, 280), count: 0, examples: [] };
  item.count += 1;
  if (item.examples.length < 3) item.examples.push(sourcePath);
  map.set(normalized, item);
}

async function listSourceFiles(root) {
  const dirs = [path.join(root, 'data', 'vault', 'archive', 'medical'), path.join(root, 'data', 'vault', 'reflections')];
  const paths = [];
  for (const dir of dirs) {
    let names = [];
    try { names = await fs.readdir(dir); } catch {}
    for (const name of names) {
      if (!name.endsWith('.md') || !/(?:medlab|medical-literature)/i.test(name)) continue;
      paths.push(path.join(dir, name));
    }
  }
  return paths.sort();
}

function top(map, limit = 10) {
  return [...map.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, limit);
}

function distinctResearch(records) {
  const seen = new Set();
  return records.filter(row => {
    const signature = researchSignature(row);
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}

function researchSignature(row) {
  return hash(JSON.stringify({
    question: String(row.researchQuestion || '').trim(),
    hypothesis: String(row.hypothesisText || '').trim(),
    grade: String(row.evidenceGrade || '').trim(),
    status: String(row.status || '').trim(),
    sources: (Array.isArray(row.sources) ? row.sources : []).map(source => String(source.url || '')).sort()
  }));
}

function recordHypothesis(row) {
  const raw = String(row.hypothesisText || '');
  if (!raw || /^(?:No external source receipts|No usable source-free mechanism|No source-backed hypothesis)/i.test(raw)) return '';
  const marked = raw.match(/(?:^|\n)\s*[-*]?\s*(?:\*\*)?(?:Hypothesis|Candidate mechanism)(?:\*\*)?:\s*([^\n]+)/i)?.[1];
  const plain = raw.startsWith('Unverified SOMA hypothesis') ? raw.split(':').slice(1).join(':') : '';
  const value = String(marked || plain || '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return value.length > 300 ? `${value.slice(0, 297)}...` : value;
}

function renderPaper(topic, group, researchRecords, revision, updatedAt) {
  const records = distinctResearch(researchRecords.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0)));
  const proposals = top(group.proposals);
  const tensions = top(group.tensions, 8);
  const hasSourceReceipts = records.some(row => Array.isArray(row.sources) && row.sources.length);
  const lines = [
    `# SOMA Living Research: ${topic.target}${topic.strand === 'general' ? '' : ` / ${topic.strand}`}`,
    '',
    `- Revision: ${revision}`,
    `- Updated: ${updatedAt}`,
    `- Topic ID: ${topic.id}`,
    `- Archive folios indexed: ${group.count}`,
    `- Derived ingestion copies: ${group.kinds.derived_ingestion_folio || 0}`,
    `- Historical heuristic vetoes: ${group.kinds.legacy_heuristic_veto || 0} (not biological negatives)`,
    `- Current source receipts: ${records.reduce((n, row) => n + (Array.isArray(row.sources) ? row.sources.length : 0), 0)}`,
    `- Research status: ${hasSourceReceipts ? 'source candidates available for analysis' : 'self-generated hypotheses; no source-backed conclusion'}`,
    '',
    '## Working interpretation',
    'This paper consolidates SOMA\'s own notes. Repetition across SOMA-generated folios measures recurring ideas, not independent confirmation. Historical docking numbers came from a disabled heuristic and are excluded from conclusions.',
    '',
    '## Recurring proposals to examine',
    ...(proposals.length ? proposals.flatMap(item => [
      `- ${item.text}`,
      `  - Repeated in ${item.count} folio${item.count === 1 ? '' : 's'}; examples: ${item.examples.map(p => `\`${p}\``).join(', ')}.`
    ]) : ['- No target-specific proposal survived extraction from the archived drafts.']),
    '',
    '## Tensions and counterexamples',
    ...(tensions.length ? tensions.flatMap(item => [
      `- ${item.text}`,
      `  - Seen in ${item.count} folio${item.count === 1 ? '' : 's'}; examples: ${item.examples.map(p => `\`${p}\``).join(', ')}.`
    ]) : ['- No explicit tension was extracted; absence of a recorded counterexample is not confirmation.']),
    '',
    '## Open research questions',
    ...([...new Set(records.map(row => String(row.researchQuestion || '').trim()).filter(Boolean))].slice(0, 5)
      .map(question => `- ${question}`)),
    ...(!records.some(row => row.researchQuestion) ? ['- No current research question recorded.'] : []),
    '',
    '## Recent candidate hypotheses',
    ...(records.filter(row => recordHypothesis(row)).slice(0, 4).map(row =>
      `- ${recordHypothesis(row)} (record \`${row.recordId}\`; ${Array.isArray(row.sources) ? row.sources.length : 0} search receipts; ${row.status || 'ungraded'}).`)),
    ...(!records.some(row => recordHypothesis(row)) ? ['- No specific recent mechanism hypothesis recorded.'] : []),
    '',
    '## Newer research records',
    ...(records.length ? records.slice(0, 5).map(row => `- \`${row.recordId}\` (${row.createdAt || 'date unknown'}): ${row.status || 'ungraded'}; ${row.evidenceGrade || 'ungraded'}; ${Array.isArray(row.sources) ? row.sources.length : 0} source URL receipts; ${recordHypothesis(row) || 'No specific mechanism recorded.'}`) : ['- No machine-readable research record yet.']),
    '',
    '## Revision rule',
    'Compare new results against the proposals and tensions above. Keep counterexamples. Change this interpretation when a new source receipt, reproducible measurement, or distinct hypothesis alters it. Use the manifest to inspect original folios before making a specific claim.',
    ''
  ];
  return lines.join('\n');
}

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, content, 'utf8');
  await fs.rename(temp, file);
}

export async function buildMedicalLivingLibrary({ root = process.cwd(), maxPapers = 20 } = {}) {
  if (maxPapers < MEDICAL_LIVING_TOPICS.length) throw new Error('Medical living library requires 20 topic slots to preserve coverage.');
  const outputDir = path.join(root, 'data', 'medical-lab', 'living-papers');
  const previousIndex = await fs.readFile(path.join(outputDir, 'index.json'), 'utf8').then(JSON.parse).catch(() => ({ papers: [] }));
  const previousById = new Map((previousIndex.papers || []).map(row => [row.id, row]));
  const groups = new Map(MEDICAL_LIVING_TOPICS.map(topic => [topic.id, { count: 0, kinds: {}, proposals: new Map(), tensions: new Map() }]));
  const manifest = [];
  for (const file of await listSourceFiles(root)) {
    let content;
    try { content = await fs.readFile(file, 'utf8'); } catch { continue; }
    const metadata = frontmatter(content, path.basename(file));
    const topicId = medicalTopicFor(metadata.target, metadata.strand);
    const group = groups.get(topicId);
    const kind = sourceKind(path.basename(file));
    const sourcePath = rel(root, file);
    group.count += 1;
    group.kinds[kind] = (group.kinds[kind] || 0) + 1;
    for (const line of candidateLines(content, metadata.target, kind)) addClaim(group, line, sourcePath);
    manifest.push({ path: sourcePath, sha256: hash(content), topicId, target: metadata.target || null,
      strand: metadata.strand || null, kind, createdAt: metadata.createdAt || null });
  }
  const recordDir = path.join(root, 'data', 'medical-lab', 'research-records');
  let recordNames = [];
  try { recordNames = (await fs.readdir(recordDir)).filter(name => /^medresearch-[\w-]+\.json$/.test(name)); } catch {}
  const recordsByTopic = new Map();
  for (const name of recordNames) {
    try {
      const row = JSON.parse(await fs.readFile(path.join(recordDir, name), 'utf8'));
      const topicId = medicalTopicFor(row.target, row.strand);
      if (!recordsByTopic.has(topicId)) recordsByTopic.set(topicId, []);
      recordsByTopic.get(topicId).push(row);
    } catch {}
  }
  const papers = [];
  for (const topic of MEDICAL_LIVING_TOPICS) {
    const group = groups.get(topic.id);
    const records = recordsByTopic.get(topic.id) || [];
    const signal = JSON.stringify({ formatVersion: PAPER_FORMAT_VERSION,
      proposals: top(group.proposals).map(item => item.text).sort(),
      tensions: top(group.tensions, 8).map(item => item.text).sort(),
      records: [...new Set(records.map(researchSignature))].sort() });
    const fingerprint = hash(signal);
    const previous = previousById.get(topic.id);
    const revised = previous?.fingerprint !== fingerprint;
    const revision = revised ? (previous?.revision || 0) + 1 : previous.revision;
    const updatedAt = revised ? new Date().toISOString() : previous.updatedAt;
    const file = path.join(outputDir, `${topic.id}.md`);
    if (revised || !(await fs.stat(file).catch(() => null))) {
      await atomicWrite(file, renderPaper(topic, group, records, revision || 1, updatedAt || new Date().toISOString()));
    }
    papers.push({ ...topic, revision: revision || 1, updatedAt: updatedAt || new Date().toISOString(),
      fingerprint, archivedFolios: group.count, path: rel(root, file) });
  }
  await atomicWrite(path.join(outputDir, 'manifest.jsonl'), `${manifest.map(row => JSON.stringify(row)).join('\n')}\n`);
  await atomicWrite(path.join(outputDir, 'index.json'), JSON.stringify({ version: PAPER_FORMAT_VERSION, builtAt: new Date().toISOString(),
    paperCount: papers.length, indexedFolios: manifest.length, papers }, null, 2));
  return { paperCount: papers.length, indexedFolios: manifest.length, revised: papers.filter(p => p.revision !== previousById.get(p.id)?.revision).map(p => p.id), outputDir };
}

export async function readMedicalLivingPapers(query, { root = process.cwd(), limit = 3 } = {}) {
  let index;
  try { index = JSON.parse(await fs.readFile(path.join(root, 'data', 'medical-lab', 'living-papers', 'index.json'), 'utf8')); }
  catch { return []; }
  const q = String(query || '').toLowerCase();
  const targets = TARGETS.filter(target => new RegExp(`\\b${target}\\b`, 'i').test(q));
  const requested = (index.papers || []).filter(p => !targets.length || targets.includes(p.target))
    .sort((a, b) => {
      const aMatch = pScore(a, q); const bMatch = pScore(b, q);
      return bMatch - aMatch || String(b.updatedAt).localeCompare(String(a.updatedAt));
    }).slice(0, Math.max(1, Math.min(5, limit)));
  return Promise.all(requested.map(async paper => {
    try {
      const content = await fs.readFile(path.join(root, paper.path), 'utf8');
      return { ...paper, excerpt: content.slice(0, 2400), brief: paperBrief(content) };
    } catch { return null; }
  })).then(rows => rows.filter(Boolean));
}

function paperBrief(content) {
  const lines = String(content || '').split(/\r?\n/);
  const field = label => lines.find(line => line.startsWith(`- ${label}:`)) || '';
  const section = (heading, count) => {
    const start = lines.indexOf(`## ${heading}`);
    if (start < 0) return [];
    return lines.slice(start + 1, lines.findIndex((line, index) => index > start && line.startsWith('## ')) < 0
      ? undefined : lines.findIndex((line, index) => index > start && line.startsWith('## ')))
      .filter(line => line.startsWith('- ')).slice(0, count);
  };
  return [field('Research status'),
    'Proposals:', ...section('Recurring proposals to examine', 2),
    'Tensions:', ...section('Tensions and counterexamples', 2),
    'Open questions:', ...section('Open research questions', 2),
    'Recent hypotheses:', ...section('Recent candidate hypotheses', 2),
    'Recent records:', ...section('Newer research records', 1)]
    .filter(Boolean).join('\n').slice(0, 2000);
}

function pScore(paper, query) {
  let score = paper.strand === 'general' ? 1 : 0;
  if (query.includes(paper.target.toLowerCase())) score += 3;
  if (paper.strand !== 'general' && query.includes(paper.strand.toLowerCase())) score += 6;
  return score;
}

let refreshPromise = null;
let lastRefresh = 0;
export function scheduleMedicalLivingLibraryRefresh({ root = process.cwd(), minIntervalMs = 30 * 60_000 } = {}) {
  if (refreshPromise) return refreshPromise;
  if (Date.now() - lastRefresh < minIntervalMs) return Promise.resolve({ skipped: true, reason: 'refresh_throttled' });
  refreshPromise = buildMedicalLivingLibrary({ root }).then(result => {
    lastRefresh = Date.now();
    return result;
  }).finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}
