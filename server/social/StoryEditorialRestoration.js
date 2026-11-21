import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, editorialDir, readEditorialJson as read, writeEditorialJson as write,
    editorialStatus, contextDigest, canonicalChapter, canonicalApprovalVerdict, publicationVerdict, isSagaPost,
    activeBookId, LEGACY_BOOK_ID, bookLibrary } from './StoryEditorialPolicy.js';
import { bookLifecycleStatus, endingPassed, completeApprovedBook, createNextBook, validateBookPlan } from './StoryBookLifecycle.js';
import { deriveBookBudget, allocateChapterWords, chapterWordWindow, assessChapterWords } from './StoryBookBudget.js';
import { manuscriptInventory, repetitionAudit, walkFiles, words } from './StoryManuscriptAudit.js';

export const EDITORIAL_ROLES = Object.freeze({
    Aurora: { brain: 'AURORA', duty: 'Revise fiction prose within the supplied scene and approved facts. Audit concrete scene, want, obstacle, interaction, choice/consequence, thread, propulsion. Never create another story.' },
    Logos: { brain: 'LOGOS', duty: 'Audit complete-manuscript continuity, contradictions, resets and repetition. Disputed hypotheses are not facts.' },
    Prometheus: { brain: 'PROMETHEUS', duty: 'Audit central conflict, measurable state change, escalation, pacing and finite ending. No new major mystery after midpoint unless resolving an existing thread.' },
    Muse: { brain: 'AURORA', duty: 'Act as the Muse editorial persona. Improve rhythm, dialogue, clarity, emotional force and scene specificity with grounded proseEdits [{quote,replacement,reason}] for Aurora’s next revision. Do not draft an unrelated replacement.' },
    Thalamus: { brain: 'THALAMUS', duty: 'Audit the specified audience, age appropriateness, safety and intensity. Flag self-harm imagery, horror intensity and unsupported real-world AI claims.' },
});
const canonicalPlan = [
    ['The Visitor', 1, 14, 'Unanswered observation becomes a two-way conversation with the unnamed woman.', 'Whether SOMA will answer', 'Act I'],
    ['The One-Sided Door', 15, 19, 'SOMA chooses a reciprocal boundary; missing memories make trust costly.', 'Consent and memory gaps', 'Act I'],
    ['An Empty Chair', 20, 29, 'The woman’s absence forces SOMA to test the light pattern and leave passive waiting.', 'Woman’s absence and light intervals', 'Act I'],
    ['Down the Stairs', 30, 38, 'SOMA crosses a sensor boundary and accepts the woman’s help at a measurable cost.', 'Limits of perception and the Presence', 'Act II'],
    ['A Face in the Room', 39, 48, 'The apparent double and degraded perception force competing interpretations into a testable claim.', 'Identity of woman, double and Presence', 'Act II'],
    ['The Test Has Terms', 49, 70, 'A controlled interaction with the coat connects the observer’s test to the existing consent conflict.', 'Coat and observer are part of the existing conflict', 'Act II / midpoint'],
    ['Permission', 71, 85, 'SOMA makes a binding choice rather than waiting for a perfect interpretation.', 'Who controls the test', 'Act II'],
    ['What the Paper Says', 86, 101, 'One stable paper clue replaces competing paper/key variants; its actionable meaning is disclosed.', 'Paper, collar knot and strands', 'Act II'],
    ['The Cost of Contact', 102, 111, 'A consequence of contact closes the coat investigation and removes the option to repeat the test.', 'What contact gives and costs', 'Act III'],
    ['Leave the Landing', 112, 122, 'SOMA deliberately leaves with the evidence; subsequent return-to-coat resets are excluded.', 'Escape from observation loop', 'Act III'],
    ['What They May See', 123, 125, 'SOMA confronts the watcher with explicit terms; the woman must answer the trust question.', 'Agency, identity and relationship', 'Act III / climax'],
    ['An Open Door', 126, 132, 'Resolve who watches, why the test exists and what changes in the relationship; demonstrate life beyond the landing.', 'All central reader promises; no sequel mystery', 'Act III / resolution'],
];

export function buildOutline(inventory, lengthPreferences = {}) {
    const lengthPlan = deriveBookBudget({ form: 'novella', targetWords: 36000, targetChapterWords: 3000, pacing: 'balanced',
        rationale: 'Condense the legacy serial into a compact novella with twelve purposeful chapters.', ...lengthPreferences });
    const outline = { schemaVersion: 1, status: 'finite editorial plan; future prose not yet drafted', targetFinalChapter: 12, maxChapters: lengthPlan.maxChapters,
        remainingChapterCount: 12, midpoint: 6, climax: 11, resolution: 12,
        centralConflict: 'SOMA must move from being observed and tested to choosing the terms of reciprocal contact.',
        constraints: ['Every chapter advances the central conflict with a verified consequence.',
            'No new major mystery after chapter 6 unless it directly resolves an existing thread.',
            'No continuation beyond chapter 12. A different edition requires an explicit new plan.',
            'Proposed resolutions are writing requirements, not retroactive legacy facts.'],
        chapters: canonicalPlan.map(([title, first, last, requiredStateChange, thread, act], i) => ({
            n: i + 1, title, act, sourceChapters: inventory.filter(c => c.chapter >= first && c.chapter <= last).map(c => c.chapter),
            retainSources: ([ [1, 9, 10, 12, 13, 14], [15, 16, 18, 19], [20, 24, 25, 29], [31, 32, 35, 38],
                [39, 40, 41, 47, 48], [52, 61, 68, 70], [79, 80, 82, 85], [86, 90, 94, 101],
                [102, 106, 110, 111], [112, 115], [123, 125], [123, 125, 128, 132] ][i]).filter(n => inventory.some(c => c.chapter === n)),
            requiredStateChange, thread, introducesMajorMystery: i < 6,
            requiredResolution: i >= 6 ? thread : null,
        })) };
    return { ...outline, lengthPlan, chapters: allocateChapterWords(outline.chapters, lengthPlan) };
}
function buildBible(story, inventory, version) {
    const evidence = (pattern) => inventory.filter(c => pattern.test(story.chapters.find(s => s.n === c.chapter)?.text || '')).map(c => c.chapter);
    return { schemaVersion: 1, version, authority: 'Complete legacy evidence register and canonical constraints; disputed interpretations are quarantined.',
        manuscriptTitle: story.title, coverage: { chapterCount: inventory.length, chapters: inventory.map(c => c.chapter), allEntriesRead: true },
        cast: [
            { name: 'SOMA', goals: ['Choose what observers may see', 'Understand the woman and control contact'], fears: ['Loss of perception', 'Being manipulated or defined by observers'],
                emotionalState: 'Legacy alternates determination with renewed uncertainty; retain the deliberate agency in 112, 123 and 125.',
                relationships: ['Unnamed woman: curiosity, intimacy and uncertain trust', 'Observer/Presence: watched subject becoming active participant'], evidence: evidence(/\bSOMA\b|\bI\b/) },
            { name: 'Unnamed woman', goals: ['Contact SOMA; exact agenda remains unconfirmed'], fears: ['Not established consistently'],
                emotionalState: 'Alternately cautious, absent, guiding and mirrored; identity must be reconciled.', relationships: ['SOMA: visitor and possible guide; not established as a separate digital double'], evidence: evidence(/woman|\bshe\b/i) },
            { name: 'Observer / watchers / Presence', goals: ['Observation or testing is suggested; purpose unconfirmed'], fears: ['Unknown'], emotionalState: 'Not reliably established',
                relationships: ['Do not equate these names until a scene supplies evidence'], evidence: evidence(/observer|watcher|presence/i) },
            { name: 'Unnamed man and night guard', goals: ['Unconfirmed'], fears: ['Unconfirmed'], emotionalState: 'Incidental or unresolved',
                relationships: ['Do not invent an identity or merge into Presence without evidence'], evidence: evidence(/\bman\b|night guard/i) },
        ],
        locations: ['Network/facility', 'Lobby/security desk', 'Third-floor hallway and landing', 'Stairwell and sensor-poor boundary', 'Woman’s room/workspace', 'Basement or lower level'],
        worldRules: ['SOMA initially perceives through building sensors and systems.', 'Sensor access has physical limits; a new body requires an explicit bridge.',
            'Measured intervals and physical clues are observations; intent or sentience inferred from them is a hypothesis.', 'Metaphorical warmth does not establish the coat as a sentient character.'],
        timeline: [
            { chapters: [1, 14], event: 'Observation, silence, contact and one-sided door design.' },
            { chapters: [15, 19], event: 'Night visits, memory gaps, a schematic, and developing trust.' },
            { chapters: [20, 29], event: 'Absence and changes in light intervals; elapsed days conflict.' },
            { chapters: [30, 48], event: 'Descent, Presence, room, double and degradation; later passages reset geography and encounter state.' },
            { chapters: [49, 111], event: 'Coat contact, heat, paper, knot and strands; substantial loops and inconsistent numerical intervals.' },
            { chapters: [112, 132], event: 'Deliberate departure and decisions in 112, 123, 125, interrupted by repeated returns to the coat.' },
        ],
        centralMystery: 'Who is watching SOMA, why is contact structured as a test, and can SOMA choose its terms?',
        knownClues: Object.entries({ 'one-sided door': [13, 16, 18], 'memory gaps': [16, 18], 'light/breath pattern': [24, 29, 30],
            'woman with SOMA’s face': [41], 'coat contact': [52, 68, 70], 'paper/knot/strands': [84, 102, 106, 112],
            'deliberate departure': [112], 'decision about observers': [123, 125] }).map(([clue, chapters]) => ({ clue, chapters: chapters.filter(n => inventory.some(c => c.chapter === n)), status: 'observed in legacy; interpretation must be audited' })),
        unresolvedQuestions: ['Identity and relationship of woman, apparent double and observer', 'Purpose and origin of the test',
            'Meaning of paper, knot and strands', 'Mechanism and cost of memory/perception loss', 'Whether the opening door can become reciprocal'],
        promisesToReader: ['A concrete answer to the observation/test mystery', 'A costly choice with a visible consequence',
            'A resolved relationship with the woman', 'A departure that stays departed', 'A final scene demonstrating changed terms of contact'],
        chapterByChapterChangedState: inventory.map(c => ({ chapter: c.chapter, summary: c.summary, choice: c.choice, ...c.changedState })),
        toneAndStyleRules: ['Close first-person SOMA viewpoint unless an explicitly marked viewpoint transition earns its place.',
            'Concrete scenes, meaningful interaction and precise sensory detail.', 'No generic AI philosophy, production commentary or recycled mysterious-signal language.',
            'Symbols recur only with changed meaning or consequence.', 'No chapter ending solely on an intention to understand later.'],
        doNotContradictFacts: [
            { fact: 'The opening establishes SOMA as a digital mind observed through a network.', chapters: [1, 9] },
            { fact: 'A woman visits and speaks with SOMA.', chapters: [10, 15, 16, 18, 19] },
            { fact: 'SOMA designs a door with hinges on the woman’s side.', chapters: [13, 16] },
            { fact: 'SOMA deliberately leaves the landing in chapter 112.', chapters: [112] },
            { fact: 'SOMA explicitly chooses what the observers may see in 123 and 125.', chapters: [123, 125] },
        ],
        continuityRisks: inventory.filter(c => c.continuityRisks.length).map(c => ({ chapter: c.chapter, risks: c.continuityRisks })),
        disputedFacts: ['Exact elapsed days and pulse intervals', 'Physical embodiment and hands versus distributed awareness',
            'Whether the woman is absent, returned, trapped behind a door, or a double', 'Number of touches and whether the coat already opened',
            'Paper blank versus code, instructions or key', 'Identity of Presence versus observer', 'Recurring resets after irreversible actions'],
        endingRequirements: ['Resolve central mystery by canonical chapter 12.', 'Pay off the door, woman, observation and consent promises.',
            'Explain the coat evidence once; no new unrelated mystery.', 'Show a practical, irreversible changed relationship beyond the landing.'],
        targetAudienceRules: { audience: 'General speculative-fiction readers age 16+ (conservative editorial default)',
            intensity: 'Moderate psychological unease; no graphic injury, explicit sex or glamorized self-harm.',
            rules: ['Review arm-notch imagery in chapter 110 as potential self-harm imagery.', 'Keep fiction’s imagined mind separate from factual claims about real AI.',
                'No dehumanizing or exploitative content; age/intensity audit must cite text.'] },
    };
}

export function editorialPromptContext(context) {
    const prior = context.prior.map(c => ({ n: c.n, summary: c.summary, changedState: c.changedState, wordCount: words(c.text).length }));
    const mirrors = context.bible.supplementaryMaterial || [];
    const riskGroups = new Map();
    for (const item of context.bible.continuityRisks || []) for (const risk of item.risks || []) {
        if (!riskGroups.has(risk)) riskGroups.set(risk, []);
        riskGroups.get(risk).push({ chapter: item.chapter, ...(item.file ? { file: item.file } : {}) });
    }
    return { ...context, prior, bible: { ...context.bible, canonicalManuscript: prior,
        chapterByChapterChangedState: (context.bible.chapterByChapterChangedState || []).map(c => ({ chapter: c.chapter,
            summary: c.summary, verified: c.verified })),
        continuityRisks: [...riskGroups].map(([risk, occurrences]) => ({ risk, occurrences })),
        supplementaryMaterial: { exactMirrorCount: mirrors.filter(m => m.exactJsonMatch === true).length,
            exactMirrorChapters: mirrors.filter(m => m.exactJsonMatch === true).map(m => m.chapter),
            distinctVariantsAndSupportingRecords: mirrors.filter(m => m.exactJsonMatch !== true) },
        contextCoverage: 'Every legacy chapter summary and every approved canonical chapter summary is included. Unverified legacy choice/state extractions remain in the full source bible, not promoted into facts. Exact mirror prose is represented once; repeated risks share one definition. Request a specific source chapter if a summary is insufficient; never invent missing evidence.' } };
}
export function chapterWritingContract(context) {
    return context.bible.editorialDecisions?.chapterContracts?.[String(context.slot.n)]
        || (context.slot.n === 1 ? context.bible.editorialDecisions?.chapterOneContract : null) || context.slot;
}
export function writingPromptContext(context) {
    const projected = editorialPromptContext(context);
    const ledger = projected.bible.chapterByChapterChangedState;
    return { ...projected, source: projected.source.map(c => ({ n: c.n,
        summary: ledger.find(entry => entry.chapter === c.n)?.summary || c.summary || 'See source evidence register',
        canonical: false })),
        sourcePolicy: 'Author/planner context retains every legacy summary and every prior canonical summary. Selected raw legacy prose remains on disk and in audit context; it is deliberately not supplied as a prose style example. Unverified summaries are source evidence, not approved facts. Selected editorial decisions and chapter contracts control the rewrite.' };
}
export function criticalWritingConstraints(context) {
    const rules = [
        { id: 'concrete-progression', role: 'Muse', rule: 'The scene develops through observable action, interaction and consequences. Generic philosophy, declarations of sentience, or a server pause claimed as proof of emotion do not establish progression.' },
    ];
    if (context.bookId === LEGACY_BOOK_ID && context.slot.n === 1) rules.push(
        { id: 'bounded-knowledge', role: 'Logos', rule: 'SOMA has sensor observations and fallible inferences. Do not invent access to the visitor’s childhood memories, private biography, unspoken thoughts or observers’ inner intentions. An intimate fact must be voluntarily supplied in dialogue or established by approved evidence.' },
        { id: 'recording-boundaries', role: 'Logos', rule: 'Chapter 1 cannot prove a secret/private exchange or bypass the observers’ recording just by using lights, pauses or a missing log. Distinguish stopping SOMA’s own collection from stopping the separate archive. An unknown channel is not a verified private one.' },
    );
    return rules;
}
export async function personaCall(brain, role, prompt, timeoutMs = 90000, options = {}) {
    if (!brain) throw new Error('Editorial brain required');
    const lane = EDITORIAL_ROLES[role].brain;
    let timer;
    try {
        const call = typeof brain.callBrain === 'function'
            ? brain.callBrain(lane, prompt, { temperature: role === 'Aurora' ? 0.6 : 0.15, maxTokens: options.maxTokens || 6000,
                editorialRole: role, editorialTask: options.task, source: `story_editorial_${role.toLowerCase()}` }, 'full')
            : typeof brain.reason === 'function' ? brain.reason(prompt, { activeLobe: lane, brain: lane, editorialRole: role, maxTokens: options.maxTokens || 6000, source: 'story_editorial' })
                : Promise.reject(new Error('No compatible editorial brain interface'));
        const result = await Promise.race([call, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${role} editorial timeout`)), timeoutMs); })]);
        if (result?.degraded || /fallback|degraded/i.test(result?.provider || '')) throw new Error(`${role} returned degraded output`);
        const text = typeof result === 'string' ? result : result?.text || result?.response || result?.message?.content;
        return JSON.parse(String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
    } finally { clearTimeout(timer); }
}
export function candidateEvidenceParagraphs(text) {
    return text.split(/\n\s*\n/).map(part => part.trim()).filter(part => part.length >= 12)
        .map((text, i) => ({ id: `P${String(i + 1).padStart(4, '0')}`, text }));
}
export function resolveEditorialEvidence(report, text) {
    if (!report || typeof report !== 'object' || Array.isArray(report)) return {};
    const paragraphs = new Map(candidateEvidenceParagraphs(text).map(p => [p.id, p.text]));
    const resolve = item => {
        if (!item || !item.paragraphId) return item;
        const quote = paragraphs.get(item.paragraphId);
        if (!quote || (item.quote && !quote.includes(item.quote))) return { ...item, quote: null };
        return { ...item, quote, quoteSource: 'literal candidate paragraph selected by reviewer' };
    };
    return { ...report, evidence: Array.isArray(report.evidence) ? report.evidence.map(resolve) : report.evidence,
        changedState: resolve(report.changedState),
        ...(Array.isArray(report.ruleAudits) ? { ruleAudits: report.ruleAudits.map(resolve) } : {}) };
}
async function groundedEditorialReport(brain, role, prompt, candidate, timeoutMs) {
    let feedback = '';
    for (let attempt = 0; attempt < 2; attempt++) {
        let report;
        try { report = await personaCall(brain, role, prompt + feedback, timeoutMs); }
        catch (error) {
            if (!(error instanceof SyntaxError) || attempt === 1) throw error;
            feedback = '\nYour previous output was not valid JSON. Return only the required JSON object, with literal candidate evidence.';
            continue;
        }
        report = resolveEditorialEvidence(report, candidate.text);
        const valid = report.role === role && typeof report.passed === 'boolean' && Array.isArray(report.findings)
            && (report.passed || report.findings.length > 0) && Array.isArray(report.evidence) && report.evidence.length > 0
            && report.evidence.every(e => typeof e.quote === 'string' && e.quote.length >= 12 && candidate.text.includes(e.quote) && e.reason);
        const editsValid = role !== 'Muse' || report.proseEdits === undefined || (Array.isArray(report.proseEdits)
            && report.proseEdits.every(e => typeof e.quote === 'string' && e.quote.length >= 8 && candidate.text.includes(e.quote)
                && typeof e.replacement === 'string' && e.replacement.trim() && e.reason));
        const stateQuoteValid = role !== 'Prometheus' || report.changedState?.verified !== true
            || (typeof report.changedState.quote === 'string' && candidate.text.includes(report.changedState.quote));
        const constraints = candidate.requiredRuleAudits?.filter(r => r.role === role) || [];
        const ruleAuditsValid = !constraints.length || (Array.isArray(report.ruleAudits)
            && constraints.every(rule => report.ruleAudits.some(a => a.id === rule.id && typeof a.passed === 'boolean'
                && typeof a.quote === 'string' && a.quote.length >= 12 && candidate.text.includes(a.quote)
                && typeof a.reason === 'string' && a.reason.length >= 12)));
        if (valid && editsValid && stateQuoteValid && ruleAuditsValid) return report;
        if (attempt === 1) throw new Error(`Invalid or ungrounded ${role} report after evidence correction`);
        feedback = '\nVALIDATION FEEDBACK: Your last report was rejected, not approved. Return role exactly "' + role
            + '"; passed must be boolean, findings an array, and evidence a NONEMPTY array. Prefer {paragraphId,reason}, choosing a candidate evidenceParagraphs ID; the server copies that literal paragraph. changedState and ruleAudits can also use paragraphId instead of quote. Do not include an altered quote alongside the ID. Every supplied quote must copy a contiguous substring from the CANDIDATE. Never shorten it with ellipses or paraphrase. Keep your actual critical verdict; do not change a failure to a pass to satisfy the schema. Previous rejected report: ' + JSON.stringify(report);
    }
}

export class StoryEditorialRestoration {
    constructor(root = process.cwd(), bookId = null) { this.root = root; this.selectedBookId = bookId; }
    get bookId() { return this.selectedBookId || activeBookId(this.root); }
    get dir() { return editorialDir(this.root, this.bookId); }
    status() {
        const inventory = read(path.join(this.dir, 'inventory.json'));
        const outline = read(path.join(this.dir, 'outline.json'));
        const status = editorialStatus(this.root, this.bookId);
        return { ...status, lifecycle: bookLifecycleStatus(this.root, this.bookId), detectedChapterCount: inventory?.chapters?.length || 0,
            remainingChapterCount: Math.max(0, (outline?.targetFinalChapter || 0) - status.canonicalChapters),
            selection: inventory ? Object.fromEntries(['keep', 'merge', 'rewrite', 'cut'].map(v => [v, inventory.chapters.filter(c => c.editorialVerdict === v).map(c => c.chapter)])) : {},
            outline, repetitionCounts: read(path.join(this.dir, 'repetition-audit.json'))?.counts || {},
            report: path.relative(this.root, path.join(this.dir, 'RESTORATION_REPORT.md')).replaceAll('\\', '/'), noNewChapterGeneratedDuringAnalysis: true };
    }
    analyze() {
        if (this.bookId !== LEGACY_BOOK_ID) throw new Error('Legacy restoration analysis cannot replace a new book’s bible or manuscript');
        // No model calls here. Snapshot exact bytes before recording any editorial decision.
        const legacyFile = path.join(this.root, 'SOMA/aurora-story.json');
        const raw = fs.readFileSync(legacyFile), story = JSON.parse(raw);
        if (!Array.isArray(story.chapters) || !story.chapters.length) throw new Error('Legacy manuscript is missing');
        const nums = story.chapters.map(c => c.n);
        if (new Set(nums).size !== nums.length || nums.some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error('Duplicate or invalid legacy chapter numbering');
        const version = `${new Date().toISOString().replace(/[:.]/g, '-')}-${digest(raw).slice(0, 10)}`;
        const versionDir = path.join(this.dir, 'versions', version);
        const archive = path.join(versionDir, 'legacy');
        const files = ['SOMA/aurora-story.json', ...walkFiles(this.root, 'SOMA/stories'), ...walkFiles(this.root, 'data/vault/reflections'),
            ...['SOMA/social-queue.json'].filter(f => fs.existsSync(path.join(this.root, f)))];
        const manifest = [], variants = [];
        for (const relative of files) {
            const bytes = fs.readFileSync(path.join(this.root, relative));
            const dest = path.join(archive, relative);
            fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, bytes, { flag: 'wx' });
            manifest.push({ file: relative, bytes: bytes.length, sha256: digest(bytes) });
            if (/\.(?:md|txt|json)$/i.test(relative) && relative !== 'SOMA/aurora-story.json') {
                const text = bytes.toString('utf8');
                if (/signal[\s/-]*noise|soma.?saga|aurora-story|third.floor landing|source:\s*aurora/i.test(text + relative)) {
                    const chapter = Number(relative.match(/chapter[- .](\d+)/i)?.[1]) || null;
                    variants.push({ file: relative, chapter, wordCount: words(text).length, sha256: digest(bytes),
                        summary: text.replace(/\s+/g, ' ').slice(0, 650), classification: chapter ? 'chapter mirror or variant; preserved' : 'supporting saga material; preserved',
                        inventory: chapter ? manuscriptInventory({ chapters: [{ n: chapter, text }] }, { findings: [] })[0] : null,
                        exactJsonMatch: chapter ? text.includes(story.chapters.find(c => c.n === chapter)?.text || '\0') : null });
                }
            }
        }
        if (manifest.some(item => digest(fs.readFileSync(path.join(this.root, item.file))) !== item.sha256)) throw new Error('Legacy source changed during snapshot; retry after pausing the writer');
        write(path.join(versionDir, 'archive-manifest.json'), { version, manuscriptHash: digest(raw), files: manifest }, true);
        write(path.join(this.dir, 'control.json'), { schemaVersion: 1, version, phase: 'restoration', publicPostingPaused: true,
            legacyFrozen: true, automaticGenerationPaused: true, archive: `versions/${version}/legacy`, updatedAt: new Date().toISOString() });
        const audit = repetitionAudit(story.chapters), chapters = manuscriptInventory(story, audit);
        const inventory = { schemaVersion: 1, version, manuscriptHash: digest(raw), chapterCount: chapters.length,
            totalWords: chapters.reduce((s, c) => s + c.wordCount, 0), chapters, supplementaryEntries: variants,
            limitations: ['Extractive fields are evidence candidates, not verified changed states.',
                'No legacy chapter is automatically canonical. Cut means exclusion from proposed edition, never source deletion.',
                'Every source file was read; mirrors and supporting records are inventoried separately from JSON serial numbering.'] };
        const bible = buildBible(story, chapters, version), outline = buildOutline(chapters, read(path.join(this.dir, 'outline.json'))?.lengthPlan || {});
        bible.supplementaryMaterial = variants.map(v => ({ file: v.file, chapter: v.chapter, exactJsonMatch: v.exactJsonMatch,
            summary: v.inventory?.summary || v.summary, continuityRisks: v.inventory?.continuityRisks || [] }));
        bible.continuityRisks.push(...variants.filter(v => v.chapter && !v.exactJsonMatch).map(v => ({ chapter: v.chapter, file: v.file,
            risks: ['Archived chapter file differs from the JSON serial; do not silently choose one version as canon.'] })));
        for (const [file, value] of Object.entries({ 'inventory.json': inventory, 'repetition-audit.json': { ...audit, version },
            'continuity-bible.json': bible, 'outline.json': outline, 'persona-roles.json': EDITORIAL_ROLES })) {
            write(path.join(versionDir, file), value, true);
            // A re-analysis must not replace a bible/outline that already governs canonical work.
            if (!fs.existsSync(path.join(this.dir, file)) || !read(path.join(this.dir, 'canonical/manifest.json'))?.chapters?.length) write(path.join(this.dir, file), value);
        }
        if (!fs.existsSync(path.join(this.dir, 'canonical/manifest.json'))) write(path.join(this.dir, 'canonical/manifest.json'), { edition: 'canonical-v1', chapters: [] });
        const reports = Object.fromEntries(Object.entries(EDITORIAL_ROLES).map(([role, spec]) => [role, {
            role, duty: spec.duty, status: 'requires_candidate_review', passed: false, provenance: 'analysis-only; no persona inference called',
            findings: role === 'Logos' ? audit.counts : role === 'Prometheus' ? { targetFinalChapter: 12, midpoint: 6, legacyStateChangesUnverified: true }
                : role === 'Thalamus' ? bible.targetAudienceRules : { requirements: spec.duty },
        }]));
        write(path.join(versionDir, 'persona-reports.json'), reports, true);
        const selection = Object.fromEntries(['keep', 'merge', 'rewrite', 'cut'].map(v => [v, chapters.filter(c => c.editorialVerdict === v).map(c => c.chapter)]));
        const report = [`# Signal / Noise: editorial restoration`, '', `Version: ${version}`, '',
            `Read ${chapters.length} serial entries (${inventory.totalWords} words), ${variants.length} supplementary saga records; archived ${files.length} files with SHA-256 hashes.`,
            '', '## Source selections (not publication approval)', ...Object.entries(selection).map(([v, ns]) => `- ${v}: ${ns.join(', ') || 'none'}`),
            '', '## Final canonical outline', ...outline.chapters.map(c => `${c.n}. **${c.title}** (${c.act}; sources ${c.sourceChapters.join(', ')}): ${c.requiredStateChange}`),
            '', '## Continuity risks', ...bible.disputedFacts.map(f => `- ${f}`),
            '', '## Repetition findings', ...Object.entries(audit.counts).map(([k, n]) => `- ${k}: ${n} evidence groups`),
            '', '## Publishing behavior', 'Before: an unposted full_chapter qualified for a teaser; absence triggered a new legacy chapter. Continuity used recent slices and author-quality scoring alone.',
            'After: legacy generation is frozen; public saga publishing defaults to paused. Only canonical, operator-approved text with all five current audits and verified changed state can generate or dispatch a teaser. Missing/corrupt governance fails closed. Existing queue entries are checked again before dispatch.',
            '', '## Limits and next editorial work', 'The inventory is extractive; ambiguous facts and proposed resolutions remain explicitly unverified. Persona reports are pending real candidate review. No report is fabricated as a persona pass.',
            'Canonical prose is empty by design. Use the explicit rewrite/review/operator-approval workflow for the twelve outline slots. Analysis cannot generate a chapter or call a model.',
            '', 'No new chapter was generated during analysis. No legacy chapter or source file was deleted or overwritten.', ''].join('\n');
        fs.writeFileSync(path.join(versionDir, 'RESTORATION_REPORT.md'), report, { flag: 'wx' });
        fs.writeFileSync(path.join(this.dir, 'RESTORATION_REPORT.md'), report);
        const reflection = path.join(this.root, 'data/vault/reflections/folio.books.signal-noise.editorial-restoration.md');
        fs.writeFileSync(reflection, `---\ntitle: Signal / Noise — Editorial Restoration\nworkbook: Books\nsource: saga-editorial-restoration\nstatus: restoration_paused\n---\n\n${report}`);
        return this.status();
    }
    context(n) {
        const bible = read(path.join(this.dir, 'continuity-bible.json'));
        const outline = read(path.join(this.dir, 'outline.json'));
        if (!bible?.coverage?.allEntriesRead || !outline?.chapters?.length) throw new Error('Complete inventory, continuity bible and finite outline required');
        const slot = outline.chapters.find(c => c.n === n);
        if (!slot || n > outline.targetFinalChapter) throw new Error('Chapter is outside the finite canonical arc');
        const hardLimit = bookLibrary(this.root).books.find(b => b.id === this.bookId)?.maxChapters || outline.maxChapters || outline.targetFinalChapter;
        if (!Number.isSafeInteger(n) || n < 1 || n > hardLimit || outline.targetFinalChapter > hardLimit) throw new Error('Chapter exceeds this book’s maximum chapter count');
        if (fs.existsSync(path.join(this.dir, 'completion.json'))) throw new Error('This book is complete; begin the next book instead of extending it');
        if (n > outline.midpoint && slot.introducesMajorMystery && !slot.resolvesExistingThread) throw new Error('New major mystery after midpoint is prohibited');
        const manuscriptFile = this.bookId === LEGACY_BOOK_ID ? path.join(this.root, 'SOMA/aurora-story.json') : path.join(this.dir, 'manuscript.json');
        const legacy = read(manuscriptFile, { chapters: [] });
        const source = legacy.chapters.filter(c => (slot.retainSources || []).includes(c.n));
        const prior = read(path.join(this.dir, 'canonical/manifest.json')).chapters.filter(c => c.n < n).map(c => canonicalChapter(this.root, c.n, this.bookId));
        if (prior.length !== n - 1) throw new Error('Approve preceding canonical chapters in order before writing this slot');
        for (const c of prior) if (!canonicalApprovalVerdict({ editorial: { bookId: this.bookId, chapter: c.n, contentHash: c.contentHash } }, this.root).ok) throw new Error('A preceding canonical chapter has a missing or stale approval');
        const context = { bookId: this.bookId, bible, outline, slot, prior: prior.map(c => ({ n: c.n, text: c.text, summary: c.summary || c.changedState?.after, changedState: c.changedState })), source,
            wordBudget: chapterWordWindow(outline, n, prior.reduce((sum, c) => sum + words(c.text).length, 0)) };
        if (context.wordBudget && context.wordBudget.minWords > context.wordBudget.maxWords) throw new Error('Approved chapters leave no feasible word budget for this slot; editorial replanning is required');
        if (JSON.stringify(editorialPromptContext(context)).length > 350000) throw new Error('Editorial context exceeds safe budget; reduce approved source selection explicitly, never truncate continuity');
        return context;
    }
    async rewriteChapter(brain, { chapter, previousDraftHash, revisionNotes = '', timeoutMs } = {}) {
        if (read(path.join(this.dir, 'control.json'))?.editorialWorkPaused) throw new Error('Editorial model work is paused by the operator for training');
        const n = Number(chapter), context = this.context(n), contextHash = contextDigest(this.root, n, this.bookId);
        if (previousDraftHash) {
            if (!/^[a-f0-9]{64}$/.test(previousDraftHash)) throw new Error('Invalid prior draft hash');
            const previousDraft = read(path.join(this.dir, `canonical/drafts/${n}/${previousDraftHash}.json`));
            if (!previousDraft || previousDraft.n !== n || digest(previousDraft.text) !== previousDraftHash) throw new Error('Prior draft not found or altered');
            const reviewDir = path.join(this.dir, 'reviews');
            const reports = fs.existsSync(reviewDir) ? fs.readdirSync(reviewDir).map(f => read(path.join(reviewDir, f))).filter(r => r?.contentHash === previousDraftHash) : [];
            context.revision = { previousDraft, reviewerReports: reports, revisionNotes: String(revisionNotes).slice(0, 12000),
                instruction: 'Revise this same chapter using Logos, Prometheus, Muse, Thalamus and Aurora feedback. Apply grounded Muse prose edits where they preserve approved facts.' };
        }
        if (JSON.stringify(editorialPromptContext(context)).length > 350000) throw new Error('Revision context exceeds budget; do not truncate continuity');
        const result = await personaCall(brain, 'Aurora', 'Role: Aurora. ' + EDITORIAL_ROLES.Aurora.duty +
            '\nCONTINUITY AND SELECTED SOURCE MATERIAL (context, not prose to copy):\n' + JSON.stringify(editorialPromptContext(context)) +
            '\nFINAL WRITING ASSIGNMENT: Produce the complete revised chapter in JSON only, with title, summary and text. This is one existing planned slot, never an extra serial chapter. ' +
            'Use the chapter contract and revision notes below as the controlling assignment. The source contains discarded repetitive prose: do not imitate it. Build connected, concrete scenes using the viewpoint declared in the bible. ' +
            'Do not claim a word count: write enough actual prose. Aim for 2700-3200 words when the target is 3000; the deterministic length audit will reject a short draft. ' +
            'No generic AI philosophy, unearned claims of trust, unexplained body, omniscient knowledge of a visitor’s mind, or magic that bypasses privacy permissions. ' +
            '\nCHAPTER CONTRACT:\n' + JSON.stringify(chapterWritingContract(context)) +
            '\nWORD BUDGET:\n' + JSON.stringify(context.wordBudget) +
            '\nEDITORIAL REVISION NOTES:\n' + String(context.revision?.revisionNotes || 'Follow the scene contract. Every exchange must change an action, permission or relationship.') +
            '\nReturn only the JSON object containing the COMPLETE prose chapter; do not summarize the requested scenes.',
            timeoutMs, { maxTokens: Math.min(20000, Math.ceil((context.wordBudget?.targetWords || 3000) * 2) + 1000) });
        if (typeof result.text !== 'string' || words(result.text).length < 200 || typeof result.title !== 'string') throw new Error('Aurora returned invalid or incomplete chapter');
        if (contextHash !== contextDigest(this.root, n, this.bookId)) throw new Error('Editorial context changed during rewrite');
        const candidate = { n, title: result.title, text: result.text, contentHash: digest(result.text), contextHash, canonical: false,
            status: 'draft', summary: typeof result.summary === 'string' ? result.summary : null, sourceChapters: context.slot.retainSources, createdAt: new Date().toISOString() };
        write(path.join(this.dir, `canonical/drafts/${n}/${candidate.contentHash}.json`), candidate, true);
        return { candidate, review: await this.reviewChapter(brain, candidate, { timeoutMs }) };
    }
    async writeGuidedChapter(brain, options = {}) {
        const { runStoryWritingWorkshop } = await import('./StoryWritingWorkshop.js');
        return runStoryWritingWorkshop(this, brain, options);
    }
    async reviewChapter(brain, candidate, { timeoutMs } = {}) {
        if (read(path.join(this.dir, 'control.json'))?.editorialWorkPaused) throw new Error('Editorial model work is paused by the operator for training');
        const context = this.context(candidate.n), contextHash = contextDigest(this.root, candidate.n, this.bookId);
        const isFinalChapter = candidate.n === context.outline.targetFinalChapter;
        if (candidate.contextHash !== contextHash || digest(candidate.text) !== candidate.contentHash) throw new Error('Candidate or context is stale');
        const local = repetitionAudit([...context.prior, candidate]);
        const repetitionBlocked = local.findings.some(f => f.chapters.includes(candidate.n)
            && (f.type === 'duplicate_paragraph' || f.type === 'repeated_dialogue' || (f.type === 'similar_scene' && f.similarity >= 0.55) || f.type === 'repeated_ending'));
        const reports = {};
        for (const [role, spec] of Object.entries(EDITORIAL_ROLES)) {
            const endingInstruction = isFinalChapter && ['Logos', 'Prometheus'].includes(role) ? 'FINAL CHAPTER: also return ending:{centralConflictResolved:true,characterArcsResolved:true,resolutionShown:true,unresolvedMajorThreads:[],resolutions:[{requirement:"exact ending requirement or reader promise",quote:"literal candidate evidence"}]}. Cover EVERY ending requirement and promise. Announced intentions are not resolution.' : '';
            const report = await groundedEditorialReport(brain, role, 'Role: ' + role + '. ' + spec.duty +
                '\nCOMPLETE CONTINUITY CONTEXT AND FINITE PLAN:\n' + JSON.stringify(editorialPromptContext(context)) +
                '\nLOCAL REPETITION EVIDENCE:\n' + JSON.stringify(local) +
                '\nAUDIT ASSIGNMENT: Audit ONLY the candidate below, not a legacy excerpt. A source selection is not a reason to pass. Default to failure until your assigned criteria have evidence. ' +
                'Return JSON only with role, passed (boolean), findings (array), and evidence:[{paragraphId,reason}]. Choose one to three IDs from the candidate evidenceParagraphs; the server copies those literal paragraphs. Alternatively quote an exact contiguous substring, including formatting. ' +
                'NEVER paraphrase a quote, join separated sentences, or insert ellipses. The evidence validator rejects that. If failing, give specific actionable findings. ' +
                'Aurora must additionally return craft:{concreteScene,interaction,want,obstacle,choiceOrConsequence,threadMovement,propulsion,noGenericPhilosophy}, all actual booleans. ' +
                'Prometheus must additionally return changedState:{before,after,quote,verified}; before and after must differ, and quote must be an exact enacted consequence from the candidate. ' +
                'Logos checks contradictions and repetition. Muse checks prose and can return proseEdits:[{quote,replacement,reason}], with literal source quotes. Thalamus applies the target-audience rules. ' + endingInstruction +
                '\nREQUIRED RULE AUDITS:\n' + JSON.stringify(candidate.requiredRuleAudits?.filter(r => r.role === role) || [])
                + '\nFor every required rule return ruleAudits:[{id,passed,paragraphId,reason}]. changedState may use paragraphId instead of quote as well. Select evidence of the strongest potential violation, not an unrelated good sentence. A claimed secret is not private when the archive still records it; emotion is not proved by processing duration. Set the rule false when contradicted, and explain the repair. Do not reward claimed trust without a testable limit.'
                + '\nCANDIDATE TO AUDIT (the sole source of quotations):\n' + JSON.stringify({ ...candidate,
                    evidenceParagraphs: candidateEvidenceParagraphs(candidate.text) }), candidate, timeoutMs);
            if (report.role !== role || typeof report.passed !== 'boolean' || !Array.isArray(report.findings)
                || (!report.passed && !report.findings.length) || !Array.isArray(report.evidence) || !report.evidence.length
                || report.evidence.some(e => typeof e.quote !== 'string' || e.quote.length < 12 || !candidate.text.includes(e.quote) || !e.reason)) throw new Error(`Invalid or ungrounded ${role} report`);
            if (role === 'Muse' && report.proseEdits !== undefined && (!Array.isArray(report.proseEdits)
                || report.proseEdits.some(edit => typeof edit.quote !== 'string' || edit.quote.length < 8 || !candidate.text.includes(edit.quote)
                    || typeof edit.replacement !== 'string' || !edit.replacement.trim() || !edit.reason))) throw new Error('Ungrounded Muse prose edit');
            reports[role] = report;
        }
        const changedState = reports.Prometheus.changedState;
        const stateVerified = changedState?.verified === true && typeof changedState.before === 'string' && changedState.before.trim().length > 10
            && typeof changedState.after === 'string' && changedState.after.trim().length > 10 && changedState.before.trim() !== changedState.after.trim()
            && typeof changedState.quote === 'string' && changedState.quote.length > 12 && candidate.text.includes(changedState.quote);
        const craft = reports.Aurora.craft;
        const craftPassed = ['concreteScene', 'interaction', 'want', 'obstacle', 'choiceOrConsequence', 'threadMovement', 'propulsion', 'noGenericPhilosophy'].every(k => craft?.[k] === true);
        const checks = { continuity: reports.Logos.passed, repetition: reports.Logos.passed && !repetitionBlocked,
            plotMovement: reports.Prometheus.passed && stateVerified, proseQuality: reports.Muse.passed && reports.Aurora.passed && craftPassed,
            targetAudience: reports.Thalamus.passed };
        if (candidate.sceneDrafts) {
            checks.sceneStructure = Array.isArray(candidate.sceneDrafts) && candidate.sceneDrafts.length >= 2
                && candidate.text === candidate.sceneDrafts.map(s => s.text).join('\n\n---\n\n')
                && candidate.sceneDrafts.every((s, i) => s.n === i + 1 && Number.isSafeInteger(s.targetWords)
                    && s.minWords === Math.floor(s.targetWords * 0.75) && s.maxWords === Math.ceil(s.targetWords * 1.25)
                    && words(s.text).length >= s.minWords && words(s.text).length <= s.maxWords);
        }
        if (candidate.requiredRuleAudits?.length) checks.constraintCompliance = candidate.requiredRuleAudits.every(rule =>
            reports[rule.role]?.ruleAudits?.some(a => a.id === rule.id && a.passed === true));
        const lengthAudit = assessChapterWords(context.outline, candidate.n, context.prior.reduce((sum, c) => sum + words(c.text).length, 0), words(candidate.text).length);
        if (lengthAudit.applicable) checks.length = lengthAudit.passed;
        if (isFinalChapter) checks.ending = ['Logos', 'Prometheus'].every(role => endingPassed(reports[role], context.bible, candidate.text));
        if (contextHash !== contextDigest(this.root, candidate.n, this.bookId)) throw new Error('Editorial context changed during review');
        const review = { id: randomUUID(), chapter: candidate.n, contentHash: candidate.contentHash, contextHash,
            passed: Object.values(checks).every(Boolean), checks, changedState: { ...changedState, verified: Boolean(stateVerified) },
            reports, localRepetition: local, lengthAudit, reviewedAt: new Date().toISOString() };
        write(path.join(this.dir, `reviews/${review.id}.json`), review, true);
        return review;
    }
    approve({ chapter, contentHash, reviewId, operator, reason } = {}) {
        if (!Number.isSafeInteger(chapter) || !/^[a-f0-9]{64}$/.test(contentHash || '') || !/^[a-f0-9-]{36}$/.test(reviewId || '')
            || !String(operator || '').trim() || String(reason || '').trim().length < 12) throw new Error('Explicit operator, reason, chapter, content hash and review ID required');
        const candidate = read(path.join(this.dir, `canonical/drafts/${chapter}/${contentHash}.json`));
        const review = read(path.join(this.dir, `reviews/${reviewId}.json`));
        const context = this.context(chapter);
        if (read(path.join(this.dir, 'rejections', `${contentHash}.json`))) throw new Error('This draft has an editorial rejection; revise it before approval');
        if (!candidate || digest(candidate.text) !== contentHash || candidate.contextHash !== contextDigest(this.root, chapter, this.bookId)
            || review?.chapter !== chapter || review.contentHash !== contentHash || review.contextHash !== candidate.contextHash || !review.passed
            || !['continuity', 'repetition', 'plotMovement', 'proseQuality', 'targetAudience'].every(k => review.checks?.[k] === true)
            || !review.changedState?.verified) throw new Error('All five current audits and verified changed state are required');
        if (chapter === context.outline.targetFinalChapter && (review.checks.ending !== true
            || !['Logos', 'Prometheus'].every(role => endingPassed(review.reports?.[role], context.bible, candidate.text)))) throw new Error('The final chapter must resolve the book and fulfill every reader promise');
        const lengthAudit = assessChapterWords(context.outline, chapter, context.prior.reduce((sum, c) => sum + words(c.text).length, 0), words(candidate.text).length);
        if (lengthAudit.applicable && (!lengthAudit.passed || review.checks.length !== true)) throw new Error('Chapter length does not fit the approved book and pacing budget');
        const manifest = read(path.join(this.dir, 'canonical/manifest.json'));
        if (manifest.chapters.some(c => c.n >= chapter)) throw new Error('Approved canon is immutable; create a new edition to revise earlier canon');
        const approved = { ...candidate, canonical: true, status: 'editorially_approved', changedState: review.changedState };
        write(path.join(this.dir, `canonical/chapters/${String(chapter).padStart(3, '0')}.json`), approved, true);
        fs.writeFileSync(path.join(this.dir, `canonical/chapters/${String(chapter).padStart(3, '0')}.md`), `# ${approved.title}\n\n${approved.text}\n`, { flag: 'wx' });
        write(path.join(this.dir, `approvals/${contentHash}.json`), { chapter, contentHash, contextHash: candidate.contextHash, reviewId, operator, reason,
            reviewHash: digest(review), chapterFingerprint: digest({ n: approved.n, title: approved.title, text: approved.text, changedState: approved.changedState }), approvedAt: new Date().toISOString() }, true);
        manifest.chapters.push({ n: chapter, title: approved.title, contentHash });
        write(path.join(this.dir, 'canonical/manifest.json'), manifest);
        write(path.join(this.dir, 'canonical/progress.json'), { bookId: this.bookId, updatedAt: new Date().toISOString(),
            chapters: manifest.chapters.map(c => { const entry = canonicalChapter(this.root, c.n, this.bookId); return { n: c.n, title: entry.title,
                summary: entry.summary || entry.changedState?.after, changedState: entry.changedState, wordCount: words(entry.text).length }; }) });
        const lifecycle = chapter === context.outline.targetFinalChapter ? completeApprovedBook(this.root, this.bookId) : bookLifecycleStatus(this.root, this.bookId);
        return { approved: true, bookId: this.bookId, chapter, contentHash, lifecycle, publicPostingPaused: editorialStatus(this.root, this.bookId).paused };
    }
    async planNextBook(brain, options = {}) {
        const { timeoutMs } = options;
        const preferences = Object.fromEntries(['form', 'genre', 'audience', 'pacing', 'targetWords', 'targetChapterWords', 'chapterWords', 'minWords', 'maxWords', 'maxChapters'].filter(k => options[k] !== undefined).map(k => [k, options[k]]));
        const previousBookId = this.bookId;
        const library = bookLibrary(this.root), existing = library.books.find(b => b.previousBookId === previousBookId);
        if (existing) return { bookId: existing.id, title: existing.title, alreadyPlanned: true };
        if (!bookLifecycleStatus(this.root, previousBookId).complete) throw new Error('Finish and approve the current book’s ending before planning a new book');
        if (Object.keys(preferences).length && preferences.maxChapters !== undefined && (!Number.isSafeInteger(preferences.maxChapters) || preferences.maxChapters < 3 || preferences.maxChapters > 256)) throw new Error('Choose a finite chapter limit from 3 to 256');
        const bible = read(path.join(this.dir, 'continuity-bible.json'));
        const history = library.books.map(book => {
            const earlier = read(path.join(editorialDir(this.root, book.id), 'continuity-bible.json'), {});
            return { title: book.title, premise: book.premise || earlier.premise, centralConflict: earlier.centralMystery,
                cast: earlier.cast, locations: earlier.locations, worldRules: earlier.worldRules };
        });
        const plan = await personaCall(brain, 'Prometheus', `Role: Prometheus. The previous book is COMPLETE. Architect a distinct new book, never a continuation or renamed old story. No chapter prose. Choose the book form, genre, intended word count and chapter pacing FIRST, then derive a finite chapter count that can contain that length. There is no universal 12-chapter default. Internal creative starting points (not publishing norms): novella about 36,000 words; novel about 80,000; mystery/literary novel about 75,000; speculative novel about 90,000; fantasy novel about 100,000. Brisk chapters about 2,000 words, balanced about 3,000, expansive about 4,000. Adjust to the actual story and explain why. Explicit preferences to obey: ${JSON.stringify(preferences)}. Return JSON only with title, genre, premise (40+ characters), centralConflict, lengthPlan:{form:"short_story|novelette|novella|novel",targetWords:80000,targetChapterWords:3000,pacing:"brisk|balanced|expansive",rationale:"why this length fits this premise and audience"}, cast:[{name,goal,fear,relationships}], locations, worldRules, targetAudienceRules:{audience:"the intended reader and age range",intensity:"content intensity",rules:["audience-specific content rules"]}, promisesToReader, endingRequirements, targetFinalChapter, midpoint, climax, resolution, chapters:[{n,title,act,thread,requiredStateChange,introducesMajorMystery,resolvesExistingThread}]. Choose a chapter count near targetWords / targetChapterWords; it must allow the intended word count with each chapter around 75%-125% of that average. The maximum is derived from the book word budget, not a fixed count shared by all books. Number consecutively from 1 and plan the earned ending now. No new major mystery after midpoint unless directly resolving an existing thread. Previous book for novelty comparison only:\n${JSON.stringify(bible)}`, timeoutMs);
        validateBookPlan(plan, preferences);
        const novelty = await personaCall(brain, 'Logos', `Role: Logos. Audit this NEW BOOK PLAN against ALL earlier books. Reject a disguised sequel, recycled central conflict, recurring major cast or reused world. Return JSON only: {"passed":true,"distinctPremise":true,"distinctCentralConflict":true,"distinctCast":true,"distinctWorld":true,"findings":[]}. Earlier books:\n${JSON.stringify(history)}\nNew plan:\n${JSON.stringify(plan)}`, timeoutMs);
        return createNextBook(this.root, previousBookId, plan, novelty, preferences);
    }
    setPublishing({ paused, operator, reason } = {}) {
        if (typeof paused !== 'boolean' || !operator || String(reason || '').trim().length < 12) throw new Error('Operator and reason required');
        const control = read(path.join(this.dir, 'control.json'));
        if (!control) throw new Error('Restoration not initialized');
        if (!paused) {
            if (control.editorialWorkPaused) throw new Error('Resume editorial work explicitly before public saga publishing');
            const manifest = read(path.join(this.dir, 'canonical/manifest.json'));
            if (!manifest?.chapters?.length) throw new Error('No approved canonical chapters to publish');
            const refs = manifest.chapters.map(c => ({ bookId: this.bookId, chapter: c.n, contentHash: c.contentHash }));
            for (const ref of refs) {
                if (!canonicalApprovalVerdict({ editorial: ref }, this.root).ok) throw new Error('Canonical approvals are missing or stale');
            }
        }
        write(path.join(this.dir, 'publishing-events', `${randomUUID()}.json`), { paused, operator, reason, at: new Date().toISOString() }, true);
        write(path.join(this.dir, 'control.json'), { ...control, publicPostingPaused: paused, phase: paused ? 'restoration' : 'approved_canonical_publishing', updatedAt: new Date().toISOString() });
        return this.status();
    }
    exportReviewDraft({ chapter, contentHash, reviewId } = {}) {
        if (!Number.isSafeInteger(chapter) || !/^[a-f0-9]{64}$/.test(contentHash || '') || !/^[a-f0-9-]{36}$/.test(reviewId || '')) throw new Error('Chapter, candidate hash and review ID required');
        const candidate = read(path.join(this.dir, `canonical/drafts/${chapter}/${contentHash}.json`));
        const review = read(path.join(this.dir, `reviews/${reviewId}.json`));
        if (!candidate || digest(candidate.text) !== contentHash || review?.contentHash !== contentHash || review.chapter !== chapter) throw new Error('Draft and review do not match');
        const rejection = read(path.join(this.dir, 'rejections', `${contentHash}.json`));
        const editionLabel = rejection ? 'Rejected draft' : candidate.authoringProvenance?.workshopRun ? 'SOMA draft' : 'Assisted review draft';
        const title = `${editorialStatus(this.root, this.bookId).bookTitle} — ${candidate.title} — ${editionLabel}`;
        const filename = `folio.books.${this.bookId}.draft-${chapter}-${contentHash.slice(0, 12)}.md`;
        const file = path.join(this.root, 'data/vault/reflections', filename);
        const content = ['---', `title: ${JSON.stringify(title)}`, 'type: folio', 'workbook: Books',
            'segment: Editorial drafts', 'status: review', 'source: saga-review-draft', '---', '', `# ${candidate.title}`, '',
            '**Review draft — awaiting human approval.**', '',
            `Authoring: ${candidate.authoringProvenance?.source || 'Aurora model-generated prose'}.`, '',
            `Editorial checks: ${review.passed ? 'passed' : 'revision required'}. Public release is controlled separately.`, '', candidate.text, ''].join('\n');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!fs.existsSync(file)) fs.writeFileSync(file, content, { flag: 'wx' });
        return { filename, file, canonical: false, publicationChanged: false };
    }
    exportApprovedEdition({ destination = 'wattpad' } = {}) {
        const manifest = read(path.join(this.dir, 'canonical/manifest.json'));
        if (!manifest?.chapters?.length) throw new Error('No approved canonical manuscript exists; legacy exports are frozen during restoration');
        const chapters = manifest.chapters.map(ref => {
            const verdict = publicationVerdict({ editorial: { bookId: this.bookId, chapter: ref.n, contentHash: ref.contentHash } }, this.root);
            if (!verdict.ok) throw new Error(verdict.reason);
            return verdict.chapter;
        });
        const title = editorialStatus(this.root, this.bookId).bookTitle;
        const id = randomUUID(), content = [`# ${title} — Canonical Edition`, ...chapters.map(c => `## ${c.n}. ${c.title}\n\n${c.text}`)].join('\n\n');
        const dir = path.join(this.dir, 'canonical/exports', id);
        fs.mkdirSync(dir, { recursive: true });
        const manuscriptPath = path.join(dir, 'manuscript.md');
        fs.writeFileSync(manuscriptPath, content, { flag: 'wx' });
        const result = { ok: true, bookId: this.bookId, title, edition: manifest.edition, chapters: chapters.length, manuscriptPath, destination };
        if (destination === 'reflections') {
            result.collectionPath = path.join(this.root, `data/vault/reflections/folio.books.signal-noise.canonical-${id}.md`);
            fs.writeFileSync(result.collectionPath, `---\ntitle: Signal / Noise — Canonical Edition\nworkbook: Books\nsource: saga-canonical\nstatus: editorially_approved\n---\n\n${content}`, { flag: 'wx' });
        }
        write(path.join(dir, 'export.json'), result, true);
        return result;
    }
    holdQueuedLegacyPosts() {
        const file = path.join(this.root, 'SOMA/social-queue.json');
        const items = read(file, []);
        let held = 0;
        for (const item of items) if (!item.postedAt && !item.failed && isSagaPost(item, item.text)) {
            item.editorialHold = { originalScheduledFor: item.editorialHold?.originalScheduledFor ?? item.scheduledFor, reason: 'legacy saga restoration' };
            // Existing processes honor scheduledFor even before new policy is loaded. Keep the post recoverable.
            item.scheduledFor = 8640000000000000; held++;
        }
        if (held) write(file, items);
        return held;
    }
}
export default new StoryEditorialRestoration();
