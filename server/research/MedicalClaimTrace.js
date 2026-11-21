import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';

const text = value => String(value || '').replace(/\s+/g, ' ').trim();
const sha = value => createHash('sha256').update(value).digest('hex');
const API = 'https://www.ebi.ac.uk/europepmc/webservices/rest';
const MAX_CLAIMS = 4;

export function medicalReference(value) {
  const ref = text(value);
  if (/^PMID:\d+$/i.test(ref)) return `PMID:${ref.split(':')[1]}`;
  if (/^(?:PMCID:)?PMC\d+$/i.test(ref)) return `PMCID:${ref.replace(/^PMCID:/i, '').toUpperCase()}`;
  if (/^(?:DOI:)?10\.\d{4,9}\/[^\s"<>]+$/i.test(ref)) return `DOI:${ref.replace(/^DOI:/i, '').toLowerCase()}`;
  return null;
}

export function normalizeMedicalClaims(input) {
  return (Array.isArray(input) ? input : []).slice(0, MAX_CLAIMS).map(value => {
    const row = typeof value === 'string' ? { text: value } : value || {};
    const claim = { text: typeof row.text === 'string' ? text(row.text).slice(0, 600) : '',
      sourceId: medicalReference(row.sourceId),
      quote: typeof row.quote === 'string' ? text(row.quote).slice(0, 1201) : '',
      relevanceTerms: (Array.isArray(row.relevanceTerms) ? row.relevanceTerms : [])
        .filter(term => typeof term === 'string').map(term => text(term).slice(0, 100)).filter(Boolean).slice(0, 8) };
    claim.invalid = !claim.text || (!!row.sourceId && !claim.sourceId)
      || (!!claim.quote && (claim.quote.length < 20 || claim.quote.length > 1200));
    claim.claimId = `claim-${sha(JSON.stringify(claim)).slice(0, 20)}`;
    return claim;
  });
}

function refs(paper) {
  return [paper.pmid && `PMID:${paper.pmid}`, paper.pmcid && `PMCID:${paper.pmcid}`,
    paper.doi && `DOI:${paper.doi}`].map(medicalReference).filter(Boolean);
}

function candidate(paper) {
  return { sourceId: refs(paper)[0] || null, title: text(paper.title).slice(0, 240),
    url: /^\d+$/.test(String(paper.pmid || '')) ? `https://pubmed.ncbi.nlm.nih.gov/${paper.pmid}/`
      : paper.doi ? `https://doi.org/${paper.doi}` : null };
}

async function limitedXml(response, maxBytes) {
  if (!response.body?.getReader) throw new Error('stream_unavailable');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('document_size_limit');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function loadMedicalClaimPassages(paper, { fetchImpl = globalThis.fetch } = {}) {
  const abstract = text(paper.abstract || paper.excerpt);
  const result = { fullTextStatus: 'not_available', fullTextRetrieved: false, truncated: abstract.length > 12000,
    paragraphs: abstract ? [{ id: 'abstract', section: 'Abstract', scope: 'abstract', text: abstract.slice(0, 12000),
      paragraphSha256: sha(abstract.slice(0, 12000)) }] : [] };
  if (!/^PMC\d+$/i.test(String(paper.pmcid || ''))) return result;
  try {
    const response = await fetchImpl(`${API}/${paper.pmcid.toUpperCase()}/fullTextXML`,
      { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!response.ok) return { ...result, fullTextStatus: 'unavailable', httpStatus: response.status };
    const xml = await limitedXml(response, 2_000_000);
    const $ = cheerio.load(xml, { xmlMode: true });
    const article = $('article').first();
    const articleIds = article.children('front').find('article-meta > article-id');
    const field = type => text(articleIds.filter(`[pub-id-type="${type}"]`).first().text());
    const pmc = field('pmc') || field('pmcid');
    const pmcid = pmc ? `PMC${pmc.replace(/^PMC/i, '')}` : '';
    if (pmcid !== paper.pmcid.toUpperCase() || (paper.pmid && field('pmid') !== String(paper.pmid))
      || (paper.doi && field('doi').toLowerCase() !== String(paper.doi).toLowerCase())) {
      return { ...result, fullTextStatus: 'identity_mismatch' };
    }
    let chars = 0;
    let count = 0;
    article.children('body').find('p').each((index, element) => {
      const value = text($(element).text());
      if (!value) return;
      if (count >= 160 || chars >= 80000) { result.truncated = true; return false; }
      const clipped = value.slice(0, Math.min(4000, 80000 - chars));
      if (clipped.length < value.length) result.truncated = true;
      chars += clipped.length;
      count++;
      result.paragraphs.push({ id: $(element).attr('id') || `body-p-${index + 1}`,
        section: text($(element).closest('sec').children('title').first().text()) || 'Body',
        scope: 'open_access_full_text', text: clipped, paragraphSha256: sha(clipped) });
    });
    return { ...result, fullTextStatus: count ? 'retrieved' : 'no_body_passages', fullTextRetrieved: count > 0,
      documentSha256: sha(xml), documentUrl: `${API}/${paper.pmcid.toUpperCase()}/fullTextXML` };
  } catch (error) {
    return { ...result, fullTextStatus: 'unavailable', error: String(error.message).slice(0, 120) };
  }
}

function overlap(value, terms) {
  return [...new Set(terms)].filter(term => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(value);
  });
}

export async function traceMedicalClaims(input, {
  papers = [], lookup, loadPassages = loadMedicalClaimPassages, relevanceTerms = []
} = {}) {
  const claims = normalizeMedicalClaims(input);
  const lookups = new Map();
  const documents = new Map();
  const records = [];
  for (const claim of claims) {
    const record = { claimId: claim.claimId, claim: claim.text, requestedSourceId: claim.sourceId,
      truth: 'UNCERTAIN', support: 'not_assessed', originalSourceVerified: false,
      sourceStatus: 'unresolved', passageStatus: 'not_checked',
      relevance: { status: 'not_assessed', semanticRelevance: 'not_assessed', matchedTerms: [] } };
    records.push(record);
    if (claim.invalid) { record.sourceStatus = 'invalid_claim'; continue; }
    let paper = claim.sourceId ? papers.find(row => refs(row).includes(claim.sourceId)) : null;
    if (!paper) {
      const query = claim.sourceId?.startsWith('PMID:') ? `EXT_ID:${claim.sourceId.slice(5)} AND SRC:MED`
        : claim.sourceId?.startsWith('PMCID:') ? claim.sourceId
          : claim.sourceId?.startsWith('DOI:') ? `DOI:"${claim.sourceId.slice(4)}"` : claim.text;
      record.lookupQuery = query;
      try {
        if (!lookups.has(query)) lookups.set(query, Promise.resolve(lookup?.(query, 3)));
        const found = await lookups.get(query);
        if (!found || found.status === 'unavailable') { record.sourceStatus = 'lookup_unavailable'; continue; }
        record.sourceCandidates = (found.papers || []).slice(0, 3).map(candidate);
        paper = claim.sourceId ? (found.papers || []).find(row => refs(row).includes(claim.sourceId)) : null;
        if (!paper) {
          record.sourceStatus = claim.sourceId && found.papers?.length ? 'reference_mismatch' : 'unresolved';
          continue;
        }
      } catch { record.sourceStatus = 'lookup_unavailable'; continue; }
    }
    record.sourceStatus = 'referenced_paper_resolved';
    record.source = candidate(paper);
    let doc;
    try {
      const key = refs(paper)[0];
      if (!documents.has(key)) documents.set(key, Promise.resolve(loadPassages(paper)));
      doc = await documents.get(key);
    } catch { record.passageStatus = 'source_text_unavailable'; continue; }
    record.document = { fullTextStatus: doc.fullTextStatus, fullTextRetrieved: doc.fullTextRetrieved,
      truncated: doc.truncated, sha256: doc.documentSha256 || null, url: doc.documentUrl || null };
    const paragraphs = doc.paragraphs || [];
    const terms = [...claim.relevanceTerms, ...relevanceTerms].filter(term => typeof term === 'string' && term.trim()).slice(0, 12);
    const matched = claim.quote ? paragraphs.find(row => row.text.includes(claim.quote)) : null;
    record.passageStatus = matched ? 'quote_found' : claim.quote
      ? paragraphs.length ? 'quote_not_found_in_retrieved_scope' : 'source_text_unavailable'
      : 'quote_not_supplied';
    if (matched) {
      const start = matched.text.indexOf(claim.quote);
      record.passage = { id: matched.id, section: matched.section, scope: matched.scope,
        paragraphSha256: matched.paragraphSha256, start, end: start + claim.quote.length,
        quote: claim.quote, context: matched.text.slice(Math.max(0, start - 180), start + claim.quote.length + 180) };
    } else {
      record.candidatePassages = paragraphs.filter(row => overlap(row.text, terms).length).slice(0, 3)
        .map(row => ({ id: row.id, section: row.section, scope: row.scope, paragraphSha256: row.paragraphSha256,
          excerpt: row.text.slice(0, 600) }));
    }
    const matchedTerms = overlap(matched?.text || paragraphs.map(row => row.text).join(' '), terms);
    record.relevance = { status: !terms.length ? 'not_assessed' : matchedTerms.length ? 'keyword_overlap_only' : 'no_keyword_overlap_in_retrieved_scope',
      basis: matched ? 'matched_passage' : 'retrieved_source_not_the_claim',
      semanticRelevance: 'not_assessed', matchedTerms };
  }
  return { version: 1, records, processed: claims.length,
    omitted: Math.max(0, (Array.isArray(input) ? input.length : 0) - claims.length),
    coverage: 'At most four claims; bounded metadata, abstracts and available open-access body passages. Not exhaustive.',
    interpretation: 'Resolving a reference or matching a quote does not verify the claim, original provenance, scientific relevance or causal connection.' };
}
