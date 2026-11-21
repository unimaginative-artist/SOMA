/** Extract a concrete file-search request without requiring command phrasing. */
export function fileDiscoveryRequest(input = '') {
    let text = String(input).trim();
    if (/```|\b(?:then|and)\s+(?:edit|fix|delete|write|modify|deploy)\b/i.test(text)) return null;
    text = text.replace(/^(?:(?:hey|hi|hello)[, !]*\s*)?(?:soma[, :]+)?/i, '').trim()
        .replace(/^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i, '').replace(/^please\s+/i, '');
    const directed = /^(?:(?:i(?:['’]m| am)\s+)?(?:looking|searching)\s+for|i\s+(?:need|want|am trying)\s+to\s+(?:find|locate)|(?:help\s+me\s+)?(?:find|locate|search|look\s+for)|which\s+file|where\s+is\s+(?:the\s+)?file)\b/i.test(text);
    if (!directed || !/\b(?:files?|filenames?|folders?|computer|drives?|desktop|documents?)\b|\b[\w-]+\.[a-z]{1,6}\b/i.test(text)
        || /\b(?:web|internet|online|literature)\b/i.test(text)) return null;
    const rootMatch = text.match(/\b(?:in|under|within)\s+(?:["']([^"']+)["']|([a-z]:[\\/][^,?!]+|\/[^\s,?!]+))\s*[.!?]*$/i);
    const root = rootMatch && (rootMatch[1] || rootMatch[2]);
    if (rootMatch) text = text.slice(0, rootMatch.index).trim();
    const quoted = text.match(/[`"']([^`"']+)[`"']/)?.[1];
    const described = text.match(/\b(?:that\s+(?:has|have|contains?|mentions?)|(?:whose\s+)?(?:name|filename)\s+(?:contains?|includes?)|containing|mentions?|called|named|with|about)\s+(.+)$/i)?.[1];
    const afterFor = text.match(/\bfor\s+(?:files?\s+(?:named|containing)\s+)?(.+)$/i)?.[1];
    const afterFind = text.match(/^(?:help\s+me\s+)?(?:find|locate)\s+(.+)$/i)?.[1];
    let query = String(quoted || described || afterFor || afterFind || '').trim()
        .replace(/\s+(?:in\s+it|somewhere|please)\s*[.!?]*$/i, '')
        .replace(/\s+(?:on|in|across)\s+(?:(?:all|my|the|this|entire)\s+)*(?:computer|machine|pc|drives?|desktop|documents?|files?)\s*[.!?]*$/i, '')
        .replace(/\s+files?$/i, '').replace(/^(?:(?:a|an|the)\s+)?files?\s+/i, '').replace(/^(?:a|an|the)\s+/i, '').replace(/[.!?]+$/, '').trim();
    if (!query || /^(?:(?:my|the|a|all|entire)\s+)*(?:computer|file|files|drives?|folders?)$/i.test(query) || query.length > 200) return null;
    const mode = /\b(?:file\s+contents?|text\s+inside|inside\s+(?:the\s+)?files?)\b/i.test(text) ? 'content'
        : /\b(?:named|called|filename|name\s+contains?)\b/i.test(text) ? 'name' : 'both';
    return { query, mode, ...(root ? { root: root.trim() } : {}) };
}
