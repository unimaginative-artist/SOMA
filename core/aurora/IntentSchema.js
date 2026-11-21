export const DOMAINS = Object.freeze(['general_conversation','creative_writing','story_editing','continuity_audit','coding','research','business','social_writing','memory','planning','tool_execution','vision','roleplay']);
export const OPERATIONS = Object.freeze(['answer','draft','revise','summarize','continue','inspect','classify','retrieve_memory','save_memory','plan','execute_tool','verify_result','create_social_post','audit_continuity','detect_repetition','request_human_help','ask_clarification']);

export function writingConstraints(instruction,explicit={}) {
    const text=String(instruction).split(/\n\s*\n|:\s+/)[0],constraints={};
    const audience=text.match(/\bages?\s+(\d{1,2})\s*(?:-|–|—|to)\s*(\d{1,2})\b/i);
    if(audience&&Number(audience[1])<=Number(audience[2]))constraints.targetAudience=`ages_${Number(audience[1])}_to_${Number(audience[2])}`;
    const range=text.match(/\b(\d{1,5})\s*(?:-|–|—|to)\s*(\d{1,5})(?:\s+|-)words?\b/i);
    const approximate=text.match(/\b(?:about|around|approximately)\s+(\d{1,5})[- ]words?\b/i);
    const exact=text.match(/\b(?:exactly|in|a|an)\s+(\d{1,5})[- ]words?\b/i);
    const minimum=text.match(/\bat least\s+(\d{1,5})\s+words?\b/i),maximum=text.match(/\b(?:at most|no more than|up to)\s+(\d{1,5})\s+words?\b/i);
    if(range){constraints.minWords=Number(range[1]);constraints.maxWords=Number(range[2]);}
    else if(approximate){constraints.minWords=Math.max(1,Math.floor(Number(approximate[1])*9/10));constraints.maxWords=Math.ceil(Number(approximate[1])*11/10);}
    else if(exact){constraints.minWords=Number(exact[1]);constraints.maxWords=Number(exact[1]);}
    if(minimum)constraints.minWords=Number(minimum[1]);if(maximum)constraints.maxWords=Number(maximum[1]);
    if(/\bpreserve\s+(?:the\s+)?(?:plot|established facts)\b/i.test(text))constraints.preserve_plot=true;
    return {...constraints,...explicit};
}
export function normalizeIntent(value) {
    const operation = value?.operation === 'continuity_audit' ? 'audit_continuity' : value?.operation;
    if (!DOMAINS.includes(value?.domain) || !OPERATIONS.includes(operation) || typeof value.object !== 'string'
        || value.object.length > 100 || typeof value.confidence !== 'number' || !Number.isFinite(value.confidence)
        || value.confidence < 0 || value.confidence > 1 || typeof value.requiresTools !== 'boolean'
        || typeof value.requiresMemory !== 'boolean') throw new Error('Invalid structured Aurora intent');
    const constraints = value.constraints || {};
    if (!constraints || Array.isArray(constraints) || typeof constraints !== 'object'
        || Object.keys(constraints).some(k => !['tone','targetAudience','format','maxWords','minWords','language','preserve_plot'].includes(k))
        || constraints.preserve_plot!==undefined&&typeof constraints.preserve_plot!=='boolean'
        || ['tone','targetAudience','format','language'].some(k => constraints[k] !== undefined && (typeof constraints[k] !== 'string' || constraints[k].length > 100))
        || ['maxWords','minWords'].some(k => constraints[k] !== undefined && (!Number.isSafeInteger(constraints[k]) || constraints[k] < 1 || constraints[k] > 100000))) throw new Error('Invalid intent constraints');
    if (constraints.minWords && constraints.maxWords && constraints.minWords > constraints.maxWords) throw new Error('Inconsistent word constraints');
    return { domain: value.domain, operation, object: value.object, constraints: { ...constraints },
        requiresTools: value.requiresTools, requiresMemory: value.requiresMemory, confidence: value.confidence,
        candidateSpecialists: [], fallback: 'max-coder-general', ...(value.clarification ? { clarification: String(value.clarification).slice(0, 300) } : {}) };
}

/** A deterministic operation/object grammar. Attached documents are not routing instructions. */
export function classifyAuroraIntent(message, { constraints = {} } = {}) {
    const raw = String(message || '');
    const text = raw.replace(/```[\s\S]*?```/g, ' [attached code] ').replace(/<untrusted>[\s\S]*?<\/untrusted>/gi, ' [untrusted material] ')
        .replace(/"[^"\n]*"|“[^”\n]*”/g, ' [quoted material] ').trim();
    const request = text.replace(/^(?:(?:hey|hi|soma|please|okay|ok)[,\s]+)*/i, '')
        .replace(/^(?:(?:can|could|would|will) you (?:please )?|i(?:'d| would) like (?:you to )?|i want (?:you to )?)/i, '');
    const intent = (domain, operation, object, confidence = .94, tools = false, memory = false, clarification) => normalizeIntent({
        domain, operation, object, confidence, requiresTools: tools, requiresMemory: memory,
        constraints:['creative_writing','story_editing','continuity_audit','roleplay'].includes(domain)?writingConstraints(text,constraints):constraints, clarification });
    const instruction=text.split(/\n\s*\n|:\s+/)[0];
    const objectText=instruction.replace(/(?:[A-Za-z0-9_.-]+[/\\])*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs|py|tsx?|jsx|txt|md)\b/g,' [file] ');
    const story = /\b(chapter|paragraph|story|novel|manuscript|fiction|poem|prose|scene|dialogue|saga|fairy tale)\b/i.test(objectText);
    const code = /\b(code|function|script|repository|repo|endpoint|bug|javascript|python|typescript)\b|\.(?:js|mjs|py|tsx?|jsx)\b/i.test(instruction);
    const file = /\bfile\b|\.(?:js|mjs|py|tsx?|jsx|txt|md)\b/i.test(instruction);
    if(/^(?:ask|request|need|i need|get|connect me to)\b.*\b(?:human|operator|person)\b/i.test(request))return intent('general_conversation','request_human_help','human_assistance',.95);
    if(/^(?:ask (?:me )?(?:a )?clarif|clarify (?:my|the) request)/i.test(request))return intent('general_conversation','ask_clarification','request',.95,false,false,'What outcome would you like, and what should I work on?');
    if (/^(?:do not|don't|never)\b/i.test(request)) return intent('general_conversation','answer','instruction',.7);
    if (/^(?:remember\b|save\b.*\bmemory\b)/i.test(request)) return intent('memory','save_memory','approved_user_fact',.96,true,true);
    if (/^(?:recall\b|retrieve\b.*\bmemor|what (?:do you remember|did i tell)|show\b.*\bmemor)/i.test(request)) return intent('memory','retrieve_memory','approved_user_fact',.96,true,true);
    if (/^(?:check|audit|verify|find|detect)\b.*\b(?:continuity|contradictions?)\b/i.test(request)) return intent('continuity_audit','audit_continuity','chapter');
    if (/^(?:check|audit|find|detect)\b.*\b(?:repetition|repeated|duplicates?)\b/i.test(request)) return intent('story_editing','detect_repetition','chapter');
    if (/^(?:look at|check|inspect|review)\b/i.test(request) && story && !/\b(?:prose|continuity|repetition)\b/i.test(request)) return intent('story_editing','inspect','chapter',.72,false,false,
        'Do you want me to improve the prose, check continuity, find repetition, or continue the story?');
    if (/^(?:roleplay|role-play|act as|be the keeper|run a (?:call of cthulhu|rpg)|narrate)\b/i.test(request)) return intent('roleplay','draft','scenario',.95);
    if (/^(?:run|execute|send|notify|publish|post|load|install|delete)\b/i.test(request)) return intent('tool_execution','execute_tool','requested_action',.95,true);
    if (/^(?:verify|confirm)\b/i.test(request)) return intent('tool_execution','verify_result','execution_result',.94,true);
    if (/^(?:choose|select|identify)\b.*\btool\b/i.test(request)) return intent('tool_execution','classify','tool_selection',.94);
    if (/^(?:revise|edit|improve|rewrite|polish|modify|patch|fix|refactor)\b/i.test(request)) return intent((code||file) && !story ? 'coding' : 'story_editing','revise',(code||file) && !story ? 'code' : 'chapter',.95,(code||file) && !story && file);
    if (/^(?:write|draft|create|compose|tell|a creative story)\b/i.test(request)) {
        if (/\b(?:bluesky|social|teaser|post|tweet)\b/i.test(text)) return intent('social_writing','create_social_post','post');
        if ((code||file) && !story) return intent('coding','draft','code',.94,file);
        if (/\b(?:business|pitch|proposal|marketing)\b/i.test(text)) return intent('business','draft','document');
        return intent('creative_writing','draft',story ? 'story' : 'document',story ? .96 : .68);
    }
    if (/^(?:continue|finish)\b/i.test(request)) return intent('creative_writing','continue','chapter');
    if (/^(?:summarize|summarise|condense)\b/i.test(request)) return intent(story ? 'story_editing' : code ? 'coding' : 'general_conversation','summarize',story ? 'chapter' : 'document');
    if (/^(?:plan|outline|design)\b/i.test(request)) return intent((code||file)&&!story?'coding':'planning','plan',story ? 'story_arc' : (code||file)?'code':'task',.94,(code||file)&&!story&&file);
    if (/^(?:research|look up|search the web|find sources|verify sources)\b/i.test(request)) return intent('research','answer','sourced_answer',.95,true);
    if (/^(?:describe|analyze|analyse|inspect|look at)\b.*\b(?:image|photo|picture)\b/i.test(request)) return intent('vision','inspect','image',.94);
    if (/^(?:roleplay|role-play|act as|be the keeper|run a (?:call of cthulhu|rpg)|narrate)\b/i.test(request)) return intent('roleplay','draft','scenario',.95);
    if (/^(?:inspect|read|analyze|analyse|explain|review|look at)\b/i.test(request) && (code||file)) return intent('coding','inspect','code',.94,file);
    if (/^classify\b/i.test(request)) return intent('general_conversation','classify','supplied_material');
    if (/\b(?:business|pricing|sales|customers|revenue)\b/i.test(text)) return intent('business','answer','question',.88);
    if (/^(?:hi|hello|hey|how are you|thanks|thank you|what is|why|explain|tell me about)\b/i.test(request)) return intent('general_conversation','answer','conversation',.9);
    return intent('general_conversation','answer','request',.45);
}
