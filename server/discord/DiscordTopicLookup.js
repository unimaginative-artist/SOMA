import { isDelegatedWebLookup, noPublicQuestion } from '../../core/DelegatedWebLookup.js';

// The channel supplied this history before the triggering message. Only send a
// small corroborated topic to research, not the conversation or an assistant instruction.
const request = /^(?:(?:no|yeah|ok|okay|hey soma)[,! ]+)?(?:(?:(?:can|could|would|will) (?:you|u)|(?:you|u) wanna|wanna|please) )?(?:look (?:it|that|this) up(?: (?:online|for me))?|(?:scrape|search|browse) the (?:web|internet)(?: for me)?(?: (?:and (?:get|find)(?: me)? (?:some )?(?:info(?:rmation)?|sources?|papers?) (?:on|about)|for (?:info(?:rmation)? (?:on|about)|more about)|(?:on|about)) (?:it|that|this))?)[?!.]*$/i;
export const isDiscordTopicLookup = text => request.test(String(text).trim().replace(/\s+/g,' '));
// "Execute then" names no action. It must not fall back to an engineering job.
export const isTargetlessExecute = text => /^(?:(?:ok(?:ay)?|yes|yeah|sure)[,! ]+)?(?:please )?execute(?: (?:then|now))?[.!]*$/i.test(String(text).trim());
// A named topic in the owner's preceding turn takes precedence over guesses
// from the assistant's prose. Send only that phrase, never the transcript.
function namedOwnerTopic(content, reply) {
    const cues = /\b(?:thinking about|curious about|interested in|talk(?:ing)? about|discuss(?:ing)?)\s+/gi;
    const matches = [...content.matchAll(cues)];
    if (!matches.length) return undefined;
    if (matches.length !== 1) return null;
    const cue = matches[0];
    const phrase = content.slice(cue.index + cue[0].length).split(/[.!?\n]/, 1)[0].trim();
    if (!/^[a-z][a-z-]*(?: [a-z][a-z-]*){0,4}$/i.test(phrase) ||
        /\b(?:i|we|us|you|it|this|that|them|me|mine|my|our|your|his|her|their|and|or|but|not|passwords?|address|private|secret|tokens?|credentials?|account|email)\b/i.test(phrase)) return null;
    return new RegExp('\\b' + phrase + '\\b', 'i').test(reply) ? phrase : null;
}
export function resolveDiscordTopicLookup(text, {runningHistory=[], userId, selfUserId, system, isAdmin}={}) {
    if (isDelegatedWebLookup(text)) {
        const choice = isAdmin === true && system?.curiosityMind?.choosePublicLookup?.();
        return choice ? {...publicLookupTask(choice.topic, choice.query, text), curiosityThread:choice}
            : {kind:'research', conversationalLookup:true, needsClarification:true, clarificationError:'no_public_question', clarificationReply:noPublicQuestion};
    }
    const confirm = isTargetlessExecute(text);
    if (!confirm && !isDiscordTopicLookup(text)) return null;
    const unknown = { kind:'research', conversationalLookup:true, needsClarification:true,
        clarificationError:'missing_lookup_topic', clarificationReply:'Which topic should I look up? I couldn’t pin down what “it” refers to.' };
    if (confirm) unknown.clarificationReply = 'What should I execute? I have no confirmed lookup target. Nothing was started.';
    const turns = [];
    if (!userId || !selfUserId) return unknown;
    for (const row of runningHistory.slice(-6).reverse()) {
        const age = Date.now()-Number(row.createdAt);
        if (!Number.isFinite(age) || age < -5000 || age > 600000 ||
            !(row.authorId===userId && !row.bot && !row.isSelf || row.authorId===selfUserId && row.isSelf)) break;
        turns.push(row);
    }
    if (!turns[0]?.isSelf) return unknown;
    return lookupFromTurns(turns, confirm, text) || unknown;
}

export function proposedPublicLookup(ownerText, reply) {
    const task = lookupFromTurns([{content:reply,isSelf:true},{content:ownerText,isSelf:false}], true, '');
    return task ? { kind:'public_web_lookup', topic:task.topic, query:task.lookupQuery, state:'offered' } : null;
}

function lookupFromTurns(turns, confirm, text) {
    const unknown = null;
    const reply = String(turns[0].content).replace(/^(?:absolutely|yes|sure|exactly|indeed|right)[,!: ]+/i,'');
    // Use the subject of a declarative sentence, not a whole turn or an ungrounded pronoun.
    const match = /^((?:[a-z][a-z'-]* ){0,5}[a-z][a-z'-]*) (?:is|are|can|have|has)\b/i.exec(reply);
    const owner = turns.find(turn => !turn.isSelf);
    if (!owner) return unknown;
    let named = namedOwnerTopic(String(owner.content), reply);
    if (confirm) {
        // Only a recent first-person offer plus a topic supplied by the human.
        // The reply may pluralize the topic; never send the assistant's prose as the query.
        const offer = /^(?:i can|i will|i['’]ll|shall i|would you like me to) (?:look up|search (?:the web|online) for|find (?:information|sources) (?:on|about))\b/i.test(reply);
        if (!offer || turns[1] !== owner) return unknown;
        if (named === undefined) {
            const fragment = String(owner.content).trim().replace(/[.!?]$/, '');
            if (!/^[a-z][a-z-]*(?: [a-z][a-z-]*){0,3}$/i.test(fragment) ||
                /\b(?:no|not|don't|yes|okay|ok|thanks|sure|please|stop|and|or|passwords?|credentials?|private|secret|tokens?|email|accounts?)\b/i.test(fragment) ||
                !new RegExp('\\b' + fragment + '(?:es|s)?\\b', 'i').test(reply.split(/[.!?]/, 1)[0])) return unknown;
            named = fragment;
        }
    }
    if (named === null || (!named && !match)) return unknown;
    const subject = named ?? match[1].replace(/^(?:the|a|an) /i,'');
    if (/\b(?:i|we|you|it|this|that|they|their|my|your|he|she|his|her|and|or|password|address|private|secret|token|library|download|save|collect)\b/i.test(subject)) return unknown;
    const words = s => String(s).toLowerCase().match(/[a-z]+/g)||[];
    const humanWords = new Set(turns.filter(t=>!t.isSelf).flatMap(t=>words(t.content)));
    const head = words(subject)[0];
    if (!head || head.length<3 || !humanWords.has(head)) return unknown;
    const topic = words(subject).every(word => humanWords.has(word)) ? subject : head;
    const angle = humanWords.has('ai') && /\bAI\b/.test(reply) ? ' and possible connections to AI' : '';
    return publicLookupTask(topic, topic + angle, text);
}
export function publicLookupTask(topic, query, text) {
    const objective = `Search the public web for ${query}. Read a relevant source. Answer the question in conversation, separating what the source reports from your own interpretation, and include its URL.`;
    return { kind:'research', category:'research', domain:'research', conversationalLookup:true, topic, lookupQuery: query,
        title:`Look up ${topic}`, description:objective, rawObjective:objective, rawRequest:text };
}
