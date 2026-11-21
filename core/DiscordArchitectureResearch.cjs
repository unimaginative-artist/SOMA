'use strict';

const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { assertSourceText } = require('./ResearchEvidenceTrust.cjs');

const TOOLS = Object.freeze(['web_fetch', 'write_file', 'read_file']);
const CRITERION = 'Compare three primary-source software architecture patterns and verify the saved report';
const SOURCES = [
  {
    label: 'Durable execution (Temporal)',
    url: 'https://docs.temporal.io/temporal',
    passage: 'resume from the last recorded event',
    finding: 'A recorded workflow history lets interrupted work resume instead of starting over.',
    fit: 'Resume a Discord goal at the last verified stage.',
    tradeoff: 'Replayed steps must not repeat tool side effects; checkpoints need stable keys and a compatible format.'
  },
  {
    label: 'Transactional outbox (AWS)',
    url: 'https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html',
    passage: 'same transaction. another service',
    finding: 'Persist the state change and its outgoing notification in the same transaction, then deliver from the outbox.',
    fit: 'Keep a completed goal from losing its result notification across a restart.',
    tradeoff: 'Retries can redeliver an event, so the delivery path still needs deduplication and reconciliation.'
  },
  {
    label: 'Correlated traces (OpenTelemetry)',
    url: 'https://opentelemetry.io/docs/concepts/signals/traces/',
    passage: 'trace id representing the trace that the span is a part of',
    finding: 'A trace ID associates spans from different stages of the same operation.',
    fit: 'Follow one Discord request through admission, execution, verification, and delivery.',
    tradeoff: 'Tracing shows where work stopped; it does not recover work. Redact payloads and cap retention.'
  }
];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 1024 * 1024;

function reportPath(id) {
  if (!/^discord-[a-f0-9]{32}$/.test(id)) throw new Error('Invalid Discord research goal ID');
  return path.join('workspace', 'discord-research', `${id}.md`);
}

function validReceipt(receipt, source) {
  return receipt?.tool === 'web_fetch' && receipt.type === 'primary_source'
    && receipt.passed === true && receipt.url === source.url && receipt.status === 200
    && receipt.matchedPassage === source.passage && /^[a-f0-9]{64}$/.test(receipt.sha256)
    && Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 && receipt.bytes <= MAX_BYTES
    && /^[a-f0-9-]{36}$/.test(receipt.receiptId) && Number.isFinite(Date.parse(receipt.fetchedAt));
}

async function fetchSource(url, signal) {
  const source = SOURCES.find(candidate => candidate.url === url);
  if (!source) throw new Error('URL is outside the architecture research scope');
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status !== 200 || response.url !== url || !/^text\/html\b/i.test(response.headers.get('content-type') || '') || !response.body) {
    await response.body?.cancel();
    throw new Error(`Unexpected source response (HTTP ${response.status})`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('Source exceeds the research size limit');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, bytes);
  const text = body.toString('utf8').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
  assertSourceText(text);
  if (!text.includes(source.passage)) throw new Error('Expected supporting passage was not found');
  return { success: true, tool: 'web_fetch', type: 'primary_source', evidenceGrade: 'expected_passage_matched', passed: true, url, status: response.status,
    receiptId: randomUUID(), fetchedAt: new Date().toISOString(), sha256: sha256(body), bytes, matchedPassage: source.passage };
}

function reportSpec(goal, receipts) {
  const file = reportPath(goal.id);
  if (goal.metadata?.domain !== 'soma_architecture' || goal.metadata?.expectedArtifact !== file) throw new Error('Missing exact research artifact contract');
  if (receipts?.length !== SOURCES.length || !SOURCES.every((source, index) => validReceipt(receipts[index], source))
      || new Set(receipts.map(receipt => receipt.receiptId)).size !== SOURCES.length) {
    throw new Error('Missing or mismatched primary-source receipts');
  }
  const content = [
    '# SOMA architecture: completing and recovering work', '',
    `Goal: ${goal.id}`, '',
    'Scope: three selected primary sources, fetched and checked for supporting passages. This is a bounded comparison, not an open web crawl. No system changes were made by this research.', '',
    ...SOURCES.flatMap((source, i) => [
      `## ${source.label}`, '',
      `Source: [primary documentation](${source.url}). ${source.finding}`,
      `SOMA fit (inference): ${source.fit}`,
      `Tradeoff: ${source.tradeoff}`, '',
      `Fetch receipt: ${receipts[i].receiptId} | HTTP ${receipts[i].status} | ${receipts[i].fetchedAt} | ${receipts[i].bytes} bytes`,
      `Response SHA-256: ${receipts[i].sha256}`, ''
    ]),
    '## Recommended first change', '',
    'Carry the existing goal ID through admission, claim, tool execution, verification, and Discord delivery. Start with the existing job records rather than adopting a new framework. Test by restarting a worker between verification and delivery, then check for a single durable terminal result and no duplicate reply. Use that trace to locate the first missing or duplicated stage.', ''
  ].join('\n');
  return { file, content, sha256: sha256(content),
    summary: 'Compared durable execution, a transactional outbox, and correlated traces. Start by tracing one goal through delivery and testing what happens across a worker restart.' };
}

function completionDiscussion(goal) {
  if (goal.status !== 'completed' || goal.metadata?.lastVerification?.passed !== true || goal.metadata?.domain !== 'soma_architecture') return null;
  const evidence = goal.metadata.completionResult?.evidence?.completionEvidence;
  if (evidence?.goalId !== goal.id || evidence.passed !== true || !Array.isArray(evidence.checks)) return null;
  try {
    const spec = reportSpec(goal, evidence.checks.filter(check => check.type === 'primary_source'));
    if (!evidence.checks.some(check => check.type === 'architecture_report_readback' && check.passed === true
        && check.path === spec.file && check.sha256 === spec.sha256)) return null;
  } catch {
    return null;
  }
  return [
    'I found three useful patterns for making my work more reliable:', '',
    ...SOURCES.map((source, index) => `${index + 1}. **${source.label}.** ${source.finding} ${source.tradeoff}`), '',
    '**What I\'d try first:** Trace one goal from your request to my reply, then restart the worker right before delivery. That would tell us whether I lost the result, lost the reply, or sent it twice.'
  ].join('\n');
}

module.exports = { TOOLS, CRITERION, URLs: Object.freeze(SOURCES.map(source => source.url)), fetchSource, reportPath, reportSpec, completionDiscussion };
