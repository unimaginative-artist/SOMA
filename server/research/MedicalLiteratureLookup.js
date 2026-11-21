const API = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';

const clean = value => String(value || '').replace(/<[^>]*>/g, ' ')
  .replace(/&(?:amp|lt|gt|quot|apos);/g, token => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[token])
  .replace(/\s+/g, ' ').trim();

export async function searchMedicalLiterature(query, {
  fetchImpl = globalThis.fetch, limit = 3, timeoutMs = 12_000
} = {}) {
  const text = String(query || '').trim().slice(0, 500);
  const searchedAt = new Date().toISOString();
  if (!text) return { status: 'invalid_query', searchedAt, sources: [] };
  const url = new URL(API);
  // Prefer PubMed-indexed records that usually carry an abstract. This is a
  // retrieval scope, not a publication-quality or human-approval gate.
  url.searchParams.set('query', `${text} AND SRC:MED`);
  url.searchParams.set('format', 'json');
  url.searchParams.set('resultType', 'core');
  url.searchParams.set('pageSize', String(Math.max(1, Math.min(5, limit))));
  try {
    const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { status: 'unavailable', searchedAt, sources: [], httpStatus: response.status };
    const payload = await response.json();
    if (!Array.isArray(payload?.resultList?.result)) return { status: 'unavailable', searchedAt, sources: [] };
    const sources = payload.resultList.result.flatMap(row => {
      const pmid = /^\d+$/.test(String(row.pmid || '')) ? String(row.pmid) : null;
      const pmcid = /^PMC\d+$/i.test(String(row.pmcid || '')) ? String(row.pmcid) : null;
      const sourceUrl = pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`
        : pmcid ? `https://europepmc.org/articles/${pmcid}` : null;
      if (!sourceUrl || !row.title) return [];
      return [{ title: clean(row.title).slice(0, 240), url: sourceUrl,
        snippet: clean(row.abstractText).slice(0, 800),
        source: 'Europe PMC search metadata and abstract', receiptTool: 'europe_pmc_rest_search',
        publicationYear: row.pubYear || null }];
    });
    return { status: sources.length ? 'ok' : 'no_results', searchedAt, query: text,
      requestUrl: url.toString(), sources };
  } catch (error) {
    return { status: 'unavailable', searchedAt, sources: [], error: String(error?.message || error).slice(0, 200) };
  }
}
