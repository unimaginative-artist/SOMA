import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StoryEditorialRestoration } from '../server/social/StoryEditorialRestoration.js';
import { digest, writeEditorialJson as write, readEditorialJson as read } from '../server/social/StoryEditorialPolicy.js';
import { createLocalEditorialBrain } from '../server/social/StoryEditorialInference.js';

const root = process.cwd(), dir = path.join(root, 'SOMA/stories/editorial');
const mode = process.argv[2] || 'design';
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
const runDir = path.join(dir, 'runs', runId);
fs.mkdirSync(runDir, { recursive: true });
const calls = [];
const longLocal = createLocalEditorialBrain({ model: process.env.SOMA_EDITORIAL_MODEL || 'qwen2.5:7b', onProgress: progress => {
    fs.writeFileSync(path.join(runDir, `partial-${progress.source}.txt`), progress.text);
    console.log(`${progress.source}: ${progress.characters} characters received.`);
}, onResult: record => {
    calls.push({ ...record, response: undefined });
    write(path.join(runDir, `${String(calls.length).padStart(2, '0')}-${record.source}.json`), record, true);
    write(path.join(runDir, 'calls.json'), calls);
    console.log(`Finished ${record.source}: ${record.model}; ${record.promptTokens} input / ${record.outputTokens} output tokens; ${record.durationMs}ms.`);
} });
const brain = { callBrain: async (lane, prompt, options = {}) => {
    const role = String(options.source || '').replace('story_editorial_', '') || lane;
    console.log(`Starting ${role} (${lane}); ${prompt.length} context characters.`);
    if (process.env.SOMA_EDITORIAL_TRANSPORT === 'long-local') return longLocal.callBrain(lane, prompt, options);
    const started = Date.now();
    const response = await fetch('http://127.0.0.1:3001/api/quadbrain/query', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hemisphere: lane, message: prompt, temperature: options.temperature ?? 0.2,
            context: { source: 'user', workload: 'intensive', deepThinking: true, quickResponse: false,
                maxTokens: options.maxTokens || 5000, tools: [], history: [], editorialRole: role } }),
        signal: AbortSignal.timeout(240000),
    });
    const result = await response.json();
    const record = { role, lane, status: response.status, provider: result.provider, model: result.model,
        actualBrain: result.brain, durationMs: Date.now() - started, contextHash: digest(prompt), result };
    calls.push({ ...record, result: undefined });
    write(path.join(runDir, `${String(calls.length).padStart(2, '0')}-${role}.json`), record, true);
    write(path.join(runDir, 'calls.json'), calls);
    if (!response.ok || !result.success || /fallback|degraded/i.test(result.provider || '')) throw new Error(`${role} inference failed: ${result.error || result.provider || response.status}`);
    console.log(`Finished ${role}: ${result.provider}/${result.model || result.brain}; ${Date.now() - started}ms.`);
    return { text: result.response, provider: result.provider, model: result.model };
} };
function parse(text) { return JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); }
try {
    const pipeline = new StoryEditorialRestoration(root, 'signal-noise');
    if (mode === 'design') {
        const bible = read(path.join(dir, 'continuity-bible.json')), contract = read(path.join(dir, 'ending-contract.json'));
        if (!contract) throw new Error('Ending contract missing');
        const reports = {};
        for (const role of ['Logos', 'Prometheus']) {
            const response = await brain.callBrain(role.toUpperCase(), `You are ${role}, an editorial reviewer of a fictional novella. Audit the proposed ending contract against the observed legacy facts below. The contract openly selects one coherent NEW canonical interpretation; it does not claim every contradictory legacy serial variant is true. The rewrite may reconcile source variants, but cannot contradict the approved facts. Check causality, the physical/digital distinction, who can move physical objects, clue payoffs, consent and a finite ending. Do not write chapter prose. Return JSON only: {"role":"${role}","passed":true,"findings":[],"severeContradictions":[],"editingRequirements":[]}. If there is a concrete unresolved contradiction, set passed:false and explain exactly what to change.\nAPPROVED SOURCE FACTS:\n${JSON.stringify(bible.doNotContradictFacts)}\nSOURCE DISPUTES TO RECONCILE:\n${JSON.stringify(bible.disputedFacts)}\nPROPOSED CANONICAL ENDING:\n${JSON.stringify(contract)}`, { source: `story_editorial_design_${role}`, maxTokens: 2600 });
            const report = parse(response.text);
            if (report.role !== role || typeof report.passed !== 'boolean' || !Array.isArray(report.findings) || !Array.isArray(report.severeContradictions)) throw new Error(`Invalid ${role} design report`);
            reports[role] = report;
        }
        write(path.join(runDir, 'design-reports.json'), reports, true);
        console.log(JSON.stringify({ runId, mode, reports }, null, 2));
    } else if (mode === 'rewrite') {
        const contract = read(path.join(dir, 'ending-contract.json'));
        if (pipeline.status().canonicalChapters !== 0) throw new Error('Chapter one is already approved');
        const biblePath = path.join(dir, 'continuity-bible.json'), bible = read(biblePath);
        if (digest(bible.editorialDecisions || null) !== digest(contract)) {
            fs.writeFileSync(path.join(runDir, 'continuity-bible.before.json'), fs.readFileSync(biblePath), { flag: 'wx' });
            bible.editorialDecisions = contract;
            bible.variantPolicy = 'The complete legacy inventory is evidence. Disputed variants are reconciled using editorialDecisions; only doNotContradictFacts are fixed legacy facts. New canonical choices are not retroactive claims about the old serial.';
            write(biblePath, bible);
        }
        const previousDraftHash = process.argv[3];
        const notesArg = process.argv[4] || '';
        const revisionNotes = notesArg.startsWith('@') ? fs.readFileSync(path.resolve(notesArg.slice(1)), 'utf8') : notesArg;
        const result = await pipeline.rewriteChapter(brain, { chapter: 1, previousDraftHash, timeoutMs: 500000,
            revisionNotes });
        write(path.join(runDir, 'result.json'), result, true);
        const draftPath = path.join(dir, 'canonical/drafts/1', `${result.candidate.contentHash}.md`);
        fs.writeFileSync(draftPath, `# ${result.candidate.title}\n\n${result.candidate.text}\n`, { flag: 'wx' });
        console.log(JSON.stringify({ runId, mode, draftPath, contentHash: result.candidate.contentHash, reviewId: result.review.id,
            checks: result.review.checks, passed: result.review.passed, changedState: result.review.changedState }, null, 2));
    } else if (mode === 'review') {
        const input = path.resolve(process.argv[3] || '');
        const raw = fs.readFileSync(input, 'utf8');
        const text = raw.replace(/^#\s+[^\r\n]+\r?\n\s*/, '').trim();
        const title = raw.match(/^#\s+([^\r\n]+)/)?.[1] || 'The Visitor';
        const candidate = { n: 1, title, text, contentHash: digest(text),
            contextHash: (await import('../server/social/StoryEditorialPolicy.js')).contextDigest(root, 1, 'signal-noise'),
            canonical: false, status: 'draft', sourceChapters: pipeline.context(1).slot.retainSources,
            summary: 'A monitored system answers a visitor, admits what it cannot observe, stops its own unconsented collection, and negotiates a visible withdrawal control. The visitor records the refusal and offers SOMA a question at the next meeting.',
            authoringProvenance: { source: 'Aurora-generated source drafts with substantive Codex editorial revision',
                auroraDraftHashes: fs.readdirSync(path.join(dir, 'canonical/drafts/1')).filter(f => f.endsWith('.json')).map(f => f.replace('.json', '')) },
            createdAt: new Date().toISOString() };
        const target = path.join(dir, `canonical/drafts/1/${candidate.contentHash}.json`);
        if (!fs.existsSync(target)) write(target, candidate, true);
        const review = await pipeline.reviewChapter(brain, candidate, { timeoutMs: 500000 });
        write(path.join(runDir, 'result.json'), { candidate, review }, true);
        const draftPath = path.join(dir, `canonical/drafts/1/${candidate.contentHash}.md`);
        if (!fs.existsSync(draftPath)) fs.writeFileSync(draftPath, `# ${title}\n\n${text}\n`, { flag: 'wx' });
        console.log(JSON.stringify({ runId, mode, draftPath, contentHash: candidate.contentHash, reviewId: review.id,
            checks: review.checks, passed: review.passed, changedState: review.changedState,
            findings: Object.fromEntries(Object.entries(review.reports).map(([role, report]) => [role, report.findings])) }, null, 2));
    } else throw new Error('Usage: node scripts/run-story-editorial-pass.mjs design|rewrite|review [draft path or previous hash] [revisionNotes]');
} catch (error) {
    write(path.join(runDir, 'failure.json'), { runId, mode, error: error.message, calls }, true);
    console.error(JSON.stringify({ runId, mode, error: error.message, runDir }));
    process.exitCode = 1;
}
