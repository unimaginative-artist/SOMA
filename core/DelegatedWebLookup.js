// Explicit delegation of a public lookup, not permission to inspect the workspace.
const delegated = /^(?:(?:hey\s+)?soma[, ]+)?(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:search(?: the (?:web|internet)| online)?(?: for)?|look up|research)\s+(?:anything|whatever (?:you|u) (?:want|like)|something (?:interesting|of your choice)|a topic of your choice)(?:(?:[, ]+soma)?[, ]+(?:(?:whatever (?:you|u) (?:want|like))|you (?:choose|pick)))?[.!? ]*$/i;
export const isDelegatedWebLookup = text => delegated.test(String(text || '').trim().replace(/\s+/g,' '));
export const noPublicQuestion = "I don't have an open curiosity question I can safely search in public right now. No search was started.";
export const publicLookupTools = () => ['web_search','brave_search','library_web_search','web_fetch','fetch_url','web_scrape','record_observation'];

// Curiosity can incorporate private conversations. For automatic publication, allow
// questions made entirely of public vocabulary, not arbitrary strings classified by a model.
const publicTerms = new Set(('associative learning pattern recognition corvids octopus octopuses cephalopods birds animals mammals camouflage color shape texture environment environments cognition cognitive compare backpropagation algorithm algorithms artificial intelligence neural networks complex simpler physical puzzles solve solving problem problems multi step mammalian neocortex memory ' +
    'sqlite wal mode guarantee atomic durability across power loss blocking concurrent readers transactions database databases files filesystem paths writing journal journaling storage consistency checkpoint checkpoints ' +
    'scientific hypothesis hypotheses falsifiable unfalsifiable explanation explanations predictions evidence reasoning falsifiability testing observation observations oral storytellers storytelling preserve structural continuity thousand line epics written scripts stories narrative traditions stars earth oceans sea level climate satellites tides learning language architectures used').split(/\s+/));
const publicGrammar = new Set('how does do can could might what makes make a an of in into them one to the does not under than which when are were before that from for is as different using without rather between during and or differ does compare compares with if we find their our understanding long term implications species some more human non post hoc genuinely particularly'.split(' '));
export function publicThreadQuery(thread) {
    if (thread.status !== 'open' || thread.relatesToBarry || !['reading','wonder'].includes(thread.origin) ||
        !['biology_nature','systems_engineering','epistemology_philosophy','creative_narrative'].includes(thread.domain)) return null;
    const q = thread.question;
    if (typeof q !== 'string' || q.length > 240 || !/^[a-z][a-z -]+\?$/i.test(q)) return null;
    const words = q.slice(0,-1).toLowerCase().split(/[ -]+/);
    if (words.some(w => !publicTerms.has(w) && !publicGrammar.has(w))) return null;
    const keywords = [...new Set(words.filter(w => publicTerms.has(w)))];
    return keywords.length >= 3 ? keywords.slice(0,10).join(' ') : null;
}
