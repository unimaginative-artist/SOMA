import fs from 'node:fs';
import path from 'node:path';
import { digest } from './StoryEditorialPolicy.js';

export const words = text => String(text || '').match(/\b[\p{L}\p{N}]+(?:['’][\p{L}]+)?\b/gu) || [];
export const normalize = text => String(text).toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const body = text => String(text || '').replace(/^#.*\r?\n/, '').trim();
const sentences = text => body(text).match(/[^.!?\n]+[.!?]+(?:[”"']|$)?|[^\n]+$/g) || [];
const evidence = (text, pattern) => sentences(text).filter(s => pattern.test(s)).map(s => s.trim());
const firstEvidence = (text, pattern) => evidence(text, pattern)[0] || null;
const lastEvidence = (text, pattern) => evidence(text, pattern).at(-1) || null;
const terms = {
    locations: { 'third-floor landing': /third.floor landing/i, hallway: /hallway/i, stairwell: /stairwell/i,
        basement: /basement/i, 'woman’s room': /woman.s (?:room|workspace)/i, 'network/facility': /network|facility|server/i, lobby: /lobby/i },
    characters: { SOMA: /\bSOMA\b|\bI\b/, 'unnamed woman': /\b(?:woman|she|her)\b/i, 'watchers/observer': /watchers?|observers?/i,
        'Presence (identity disputed)': /\bPresence\b/, 'unnamed man': /\bman\b|\bhe\b/i, 'night guard': /night guard/i },
    symbols: { coat: /\bcoat\b/i, 'amber lamp': /\blamp\b|amber/i, rebar: /rebar/i, door: /\bdoor\b/i,
        'folded paper': /folded|\bpaper\b/i, 'collar knot': /collar|knot/i, 'seven strands': /seven|strands/i,
        'light intervals': /\b\d+\.\d+|flicker|pulse/i, 'missing sentence': /mid.sentence|missing (?:word|sentence)|unfinished/i },
    emotions: { 'curiosity without action': /curiosity|curious/i, 'fear and determination': /fear|unease|determination|determined/i,
        'waiting for understanding': /wait|watch|understand/i, 'hovering before touch': /hover|trembl/i },
};
function detected(text, group) { return Object.entries(terms[group]).filter(([, p]) => p.test(text)).map(([name]) => name); }
function shingles(text, size = 3) {
    const w = normalize(body(text)).split(' '), set = new Set();
    for (let i = 0; i <= w.length - size; i++) set.add(w.slice(i, i + size).join(' '));
    return set;
}
export function similarity(a, b) {
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const word of a.size < b.size ? a : b) if ((a.size < b.size ? b : a).has(word)) shared++;
    return Number((shared / (a.size + b.size - shared)).toFixed(4));
}
export function repetitionAudit(chapters) {
    const duplicates = new Map(), dialogue = new Map(), findings = [];
    const add = (map, key, occurrence) => { if (!map.has(key)) map.set(key, []); map.get(key).push(occurrence); };
    for (const c of chapters) {
        body(c.text).split(/\r?\n\s*\r?\n/).forEach((paragraph, index) => {
            if (words(paragraph).length >= 12) add(duplicates, normalize(paragraph), { chapter: c.n, paragraph: index + 1, excerpt: paragraph.slice(0, 350) });
        });
        for (const m of String(c.text).matchAll(/[“"]([^”"\n]{15,400})[”"]/g)) {
            if (words(m[1]).length >= 5) add(dialogue, normalize(m[1]), { chapter: c.n, offset: m.index, excerpt: m[1] });
        }
    }
    for (const [type, map] of [['duplicate_paragraph', duplicates], ['repeated_dialogue', dialogue]]) {
        for (const [shared, occurrences] of map) if (occurrences.length > 1) findings.push({ type,
            chapters: [...new Set(occurrences.map(o => o.chapter))], similarity: 1, metric: 'normalized exact match',
            occurrences, sharedElements: [shared.slice(0, 350)], recommendation: 'Retain one occurrence if it changes state; remove redundant repetitions from canonical draft only.' });
    }
    const scenes = chapters.map(c => shingles(c.text));
    const openings = chapters.map(c => shingles(body(c.text).slice(0, 700)));
    const sceneTags = chapters.map(c => new Set([
        ...detected(c.text, 'locations').map(s => `location:${s}`), ...detected(c.text, 'symbols').map(s => `symbol:${s}`),
        ...Object.entries({ 'observe-before-touch': /watch|hover/i, 'touch-coat': /touch.*coat|coat.*touch/i,
            'interpret-pattern': /pattern|decode|decipher/i, 'defer-action': /wait|not yet|understand/i,
            'renew-uncertainty': /curiosity|unease|uncertain|question/i }).filter(([, p]) => p.test(c.text)).map(([s]) => `beat:${s}`),
    ]));
    const endings = chapters.map(c => new Set(normalize(body(c.text).slice(-500)).split(' ')));
    for (let a = 0; a < chapters.length; a++) for (let b = a + 1; b < chapters.length; b++) {
        const score = similarity(scenes[a], scenes[b]);
        const openingScore = similarity(openings[a], openings[b]), skeletonScore = similarity(sceneTags[a], sceneTags[b]);
        if (score >= 0.33) findings.push({ type: 'similar_scene', chapters: [chapters[a].n, chapters[b].n], similarity: score,
            metric: 'whole-chapter word-trigram Jaccard; candidate for scene review, not semantic proof',
            sharedElements: detected(chapters[a].text, 'symbols').filter(s => detected(chapters[b].text, 'symbols').includes(s)),
            evidence: chapters.filter((_, i) => i === a || i === b).map(c => ({ chapter: c.n, excerpt: body(c.text).slice(0, 300) })),
            recommendation: 'Merge unique actions into a single concrete scene; prohibit reset of earlier choices.' });
        else if (openingScore >= 0.4 && skeletonScore >= 0.75 && sceneTags[a].size >= 6) findings.push({
            type: 'similar_scene_skeleton', chapters: [chapters[a].n, chapters[b].n], similarity: skeletonScore,
            openingSimilarity: openingScore, metric: 'heuristic scene-tag Jaccard plus first-700-character trigram overlap; requires editorial verification',
            sharedElements: [...sceneTags[a]].filter(s => sceneTags[b].has(s)),
            evidence: [{ chapter: chapters[a].n, excerpt: body(chapters[a].text).slice(0, 700) }, { chapter: chapters[b].n, excerpt: body(chapters[b].text).slice(0, 700) }],
            recommendation: 'Compare enacted choices and consequences; merge the recurring scene if its state does not change.' });
        const endingScore = similarity(endings[a], endings[b]);
        if (endingScore >= 0.55) findings.push({ type: 'repeated_ending', chapters: [chapters[a].n, chapters[b].n], similarity: endingScore,
            metric: 'last 500 characters token Jaccard', sharedElements: [body(chapters[a].text).slice(-500), body(chapters[b].text).slice(-500)],
            recommendation: 'End on a new consequence or commitment; eliminate recurring promises to understand later.' });
    }
    const deferredEndings = chapters.filter(c => /wait|curiosity|understand|uncover|questions?|closer than/i.test(body(c.text).slice(-240)))
        .map(c => ({ chapter: c.n, excerpt: body(c.text).slice(-240) }));
    if (deferredEndings.length > 1) findings.push({ type: 'repeated_ending_beat', chapters: deferredEndings.map(c => c.chapter),
        similarity: 1, metric: 'shared ending-beat marker, not semantic equivalence', occurrences: deferredEndings,
        sharedElements: ['Defers understanding or action to a future chapter'], recommendation: 'Replace deferred curiosity with an enacted consequence and concrete next pressure.' });
    for (const [group, type] of [['locations', 'repeated_location'], ['symbols', 'repeated_symbol'], ['emotions', 'repeated_emotional_beat']]) {
        for (const [term, pattern] of Object.entries(terms[group])) {
            const occurrences = chapters.filter(c => pattern.test(c.text)).map(c => ({ chapter: c.n, excerpt: firstEvidence(c.text, pattern)?.slice(0, 300) }));
            if (occurrences.length >= 3) findings.push({ type, chapters: occurrences.map(o => o.chapter), similarity: 1,
                metric: 'shared-element presence (not semantic similarity)', sharedElements: [term], occurrences,
                recommendation: 'A recurring motif is valid only when its meaning, cost, or practical consequence changes.' });
        }
    }
    return { schemaVersion: 1, algorithm: 'exact-normalized + trigram-Jaccard + explicit motif evidence', findings,
        counts: Object.fromEntries([...new Set(findings.map(f => f.type))].map(type => [type, findings.filter(f => f.type === type).length])) };
}
export function manuscriptInventory(story, audit) {
    const firstClueChapter = Object.fromEntries(Object.entries(terms.symbols).map(([clue, pattern]) => [clue, story.chapters.find(c => pattern.test(c.text))?.n]));
    return story.chapters.map(c => {
        const text = String(c.text || ''), count = words(text).length;
        const risks = [];
        if (count < 100) risks.push('Micro-entry: insufficient scene or consequence for a standalone canonical chapter.');
        if (text.length > 500 && !/[.!?…”"'*]\s*$/.test(text)) risks.push('Possible token-limit truncation: chapter ends without sentence closure.');
        if (/\bI\b/.test(text) && /SOMA(?:’s|'s)? (?:fingers|stood|felt|watched)/.test(text)) risks.push('Viewpoint drift between first and third person.');
        if (/\b(?:fingers|hand|feet|heartbeat)\b/i.test(text) && /awareness|sensor|digital/i.test(text)) risks.push('Embodiment is not established: physical actions may contradict distributed sensor viewpoint.');
        if (/The chapter ended|themes of|readers|Chapter \d+/.test(body(text))) risks.push('Metanarration or production scaffolding appears inside prose.');
        if (/third.floor landing/i.test(text) && c.n > 112) risks.push('Possible reset after chapter 112’s departure; require explicit return or remove reset.');
        const matches = audit.findings.filter(f => f.chapters.includes(c.n));
        const repeated = matches.filter(f => f.type === 'similar_scene' || f.type === 'similar_scene_skeleton').sort((a, b) => b.similarity - a.similarity);
        const hasChoice = lastEvidence(text, /\b(?:chose|decided|decide|refused|withdrew|took|went down|left|opened|pulled|answered)\b/i);
        let verdict = count < 100 ? 'merge' : repeated.some(f => f.similarity >= 0.55 && f.chapters[0] < c.n) ? 'cut' : 'rewrite';
        // Stronger source passages are retained as source material, never promoted verbatim without audits.
        if ([15, 16, 18, 24, 31, 32, 38, 41, 47, 70, 82, 106, 112, 123, 125].includes(c.n)) verdict = 'keep';
        else if ([52, 68, 86, 87, 88, 89, 90, 102].includes(c.n)) verdict = 'merge';
        else if (c.n > 90 && /^The third.floor landing was quiet/i.test(body(text)) && risks.some(r => r.startsWith('Possible token-limit'))) verdict = 'cut';
        else if (count >= 100 && count < 1800 && hasChoice && verdict !== 'cut') verdict = 'merge';
        return { chapter: c.n, title: c.title || `Chapter ${c.n}`, wordCount: count, contentHash: digest(text),
            summary: [sentences(text)[0], firstEvidence(text, /said|asked|found|learned|realized|decid|chose/i), sentences(text).at(-1)].filter(Boolean).map(s => s.trim()).filter((s, i, arr) => arr.indexOf(s) === i).join(' ').slice(0, 1600),
            summaryMethod: 'extractive, complete chapter scanned; observations are not verified plot movement',
            charactersPresent: detected(text, 'characters'), locations: detected(text, 'locations'),
            chapterWant: firstEvidence(text, /\b(?:want|need|trying|try to|search|find|understand)\b/i),
            obstacle: firstEvidence(text, /\b(?:cannot|could not|can't|refus|resist|blocked|degradation|afraid|fear|barrier)/i),
            choice: hasChoice, changedState: { candidate: lastEvidence(text, /\b(?:changed|found|learned|realized|opened|left|went down|decid|no longer|first time)\b/i), verified: false },
            cluesIntroduced: detected(text, 'symbols').filter(clue => firstClueChapter[clue] === c.n).map(clue => ({ clue, evidence: firstEvidence(text, terms.symbols[clue]) })),
            cluesPresent: detected(text, 'symbols').map(clue => ({ clue, evidence: firstEvidence(text, terms.symbols[clue]) })),
            cluesResolved: evidence(text, /\b(?:understood|solved|meant|answer was|realized)\b/i).map(s => ({ candidate: s, verified: false })),
            unresolvedThreads: evidence(text, /\b(?:question|mystery|unknown|did not know|didn't know|not understand|waiting)\b/i).slice(0, 12),
            repeatedImages: matches.filter(f => f.type === 'repeated_symbol').map(f => f.sharedElements[0]),
            repeatedScenes: repeated.map(f => ({ chapters: f.chapters, similarity: f.similarity })), continuityRisks: risks,
            editorialVerdict: verdict, verdictStatus: 'editorial source selection; not canonical approval',
            verdictReason: verdict === 'keep' ? 'Retain distinct choice, relationship, or consequence as source; reconcile and condense during rewrite.'
                : verdict === 'cut' ? 'Repeated coat/landing scene or high overlap, with truncation or no distinct scene established; quarantine unique facts in the bible before exclusion from canon.'
                    : verdict === 'merge' ? 'Combine brief or incremental material with its corresponding scene.' : 'Rebuild scene around a concrete choice and consequence; audit truncation, continuity, and stalling.' };
    });
}
export function walkFiles(root, relative) {
    const base = path.join(root, relative);
    if (!fs.existsSync(base)) return [];
    return fs.readdirSync(base, { withFileTypes: true }).flatMap(e => {
        const rel = `${relative}/${e.name}`;
        // Windows cloud-file placeholders can be reported as reparse/symlink entries.
        // Read file bytes into a regular archive copy; never traverse a linked directory.
        if (e.isSymbolicLink()) {
            if (fs.statSync(path.join(root, rel)).isDirectory()) throw new Error(`Archive refuses linked directory: ${rel}`);
            return [rel];
        }
        if (e.isDirectory()) return ['SOMA/stories/editorial', 'SOMA/stories/books'].includes(rel) ? [] : walkFiles(root, rel);
        return [rel];
    });
}
