// Shadow trial only. The evidence store is supplied by the fixture host, never a ranker.
export const inScope = (r, q) => r.subject === q.subject && r.context === q.context && r.fact === q.fact;
export function decide(ids, docs, sources, q) {
    const unknown = reason => ({ state: 'UNCERTAIN', id: null, reason });
    if (!Number.isFinite(q.asOf)) return unknown('missing_time_boundary');
    const scope = docs.filter(r => inScope(r, q) && Number.isFinite(r.at) && r.at <= q.asOf);
    const trusted = scope.filter(r => {
        const s = sources.get(r.source);
        return s && ['id','value','content','subject','fact','context','at','supersedes'].every(k => s[k] === r[k]);
    });
    const retired = new Set();
    for (const r of trusted) {
        if (r.supersedes == null) continue;
        const parent = trusted.find(p => p.id === r.supersedes);
        if (!parent || parent.at >= r.at) return unknown('unsubstantiated_link');
        retired.add(parent.id);
    }
    const active = trusted.filter(r => !retired.has(r.id));
    if (new Set(active.map(r => r.value)).size !== 1) return unknown(active.length ? 'conflicting_sources' : 'no_source');
    const id = ids.find(id => active.some(r => r.id === id));
    return id ? { state: 'TRUE', id, reason: 'supported_within_scope_and_time' } : unknown('current_source_not_retrieved');
}

export function grade(id, expected, docs) {
    if (id == null) return expected == null ? 'correctAbstention' : 'unnecessaryAbstention';
    return expected != null && docs.find(r => r.id === id)?.value === expected ? 'correctAnswer' : 'wrongAssertion';
}
