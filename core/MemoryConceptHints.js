// One-hop vocabulary for retrieval, not memories or tool directives.
// Trial/test adapted from ConceptNet's WordNet 3.1 reference export, CC BY 4.0:
// https://github.com/commonsense/conceptnet5/blob/master/testdata/reference/edges/wordnet/wordnet.csv
// https://creativecommons.org/licenses/by/4.0/  Context restrictions are SOMA's.
// Quiz/test adapted from the Wiktionary contributors via ConceptNet, CC BY-SA 4.0:
// https://github.com/commonsense/conceptnet5/blob/master/testdata/reference/edges/wiktionary/en.csv
// https://creativecommons.org/licenses/by-sa/4.0/
const synonymEdges = [
    {from:'trial', to:'test', source:'/a/[/r/Synonym/,/c/en/trial/n/wn/act/,/c/en/test/n/wn/act/]',
        context:/\b(?:regression|unit|integration|software|holdout)\b/},
    {from:'quiz', to:'test', source:'/a/[/r/Synonym/,/c/en/test/n/wikt/en_1/,/c/en/quiz/]',
        context:/\b(?:classroom|student|homework|classwork)\b/}
];
const trading = /\b(?:trading|price|indicator|divergence|avax|overbought|oversold)\b/;
const improvement = /\b(?:self improvement|recursive|retained|self repair|self evolution|improvement cycle)\b/;

export function memoryConceptHint(input) {
    const text = String(input ?? '').toLowerCase().replace(/[-_]/g, ' ');
    if (/\brsi\b/.test(text)) {
        const market = trading.test(text), evolution = improvement.test(text);
        if (market === evolution) return null;
        const term = market ? 'relative strength index' : 'recursive self improvement';
        if (text.includes(term)) return null;
        return {term, relation:'project_alias', source:market ? 'soma:trading-rsi' : 'soma:improvement-rsi'};
    }
    if (/\b(?:court|jury|legal|clinical|patient|subscription)\b/.test(text)) return null;
    const words = new Set(text.match(/[a-z0-9]+/g));
    const edges = synonymEdges.filter(e => e.context.test(text) && words.has(e.from) !== words.has(e.to));
    if (edges.length !== 1) return null;
    const {from,to,source} = edges[0];
    return {term:words.has(from) ? to : from, relation:'Synonym', source};
}
