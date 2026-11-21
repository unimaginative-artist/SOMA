import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chapterWritingContract, criticalWritingConstraints, writingPromptContext, personaCall } from './StoryEditorialRestoration.js';
import { contextDigest, digest, readEditorialJson as read, writeEditorialJson as write } from './StoryEditorialPolicy.js';
import { words } from './StoryManuscriptAudit.js';
import { captureWritingExamples } from './StoryWritingDataset.js';

export function validateScenePlan(plan, { count, chapter, midpoint }) {
    if (plan?.role !== 'Prometheus' || !Array.isArray(plan.scenes) || plan.scenes.length !== count) throw new Error('Prometheus must return the requested finite scene plan');
    for (const [i, scene] of plan.scenes.entries()) {
        if (scene.n !== i + 1 || !['title', 'location', 'want', 'obstacle', 'interaction', 'choice', 'consequence',
            'stateBefore', 'stateAfter', 'threadMovement', 'ending'].every(k => typeof scene[k] === 'string' && scene[k].trim().length >= 8)
            || scene.stateBefore.trim() === scene.stateAfter.trim() || !Array.isArray(scene.characters) || !scene.characters.length
            || typeof scene.introducesMajorMystery !== 'boolean') throw new Error(`Invalid scene contract ${i + 1}`);
        if (chapter > midpoint && scene.introducesMajorMystery && scene.resolvesExistingThread !== true) throw new Error('Scene plan introduces an unrelated mystery after midpoint');
    }
    return plan;
}

export async function runStoryWritingWorkshop(pipeline, brain, { chapter, maxRevisions = 2, timeoutMs = 120000,
    holdout = false, storyGroup, sceneCount, reviewerBrain = brain, revisionNotes = '', learningRoot = pipeline.root } = {}) {
    if (!Number.isSafeInteger(maxRevisions) || maxRevisions < 0 || maxRevisions > 3) throw new Error('Choose zero to three revision rounds');
    if (read(path.join(pipeline.dir, 'control.json'))?.editorialWorkPaused) throw new Error('Editorial model work is paused by the operator for training');
    const n = Number(chapter), context = pipeline.context(n), contextHash = contextDigest(pipeline.root, n, pipeline.bookId);
    if (read(path.join(pipeline.dir, 'canonical/manifest.json'))?.chapters.some(c => c.n >= n)) throw new Error('Do not replace approved canon; use a new edition');
    const targetWords = context.wordBudget?.targetWords || 3000;
    const count = sceneCount ?? Math.max(2, Math.min(8, Math.round(targetWords / 750)));
    if (!Number.isSafeInteger(count) || count < 2 || count > 8) throw new Error('Choose two to eight planned scenes');
    const runId = randomUUID(), dir = path.join(pipeline.dir, 'workshop-runs', runId);
    const lock = path.join(pipeline.dir, `workshop-${n}.lock`);
    fs.mkdirSync(pipeline.dir, { recursive: true });
    try { fs.mkdirSync(lock); } catch { throw new Error('This chapter already has an active writing workshop'); }
    const rounds = [], calls = [], state = { runId, bookId: pipeline.bookId, chapter: n, status: 'planning',
        contextHash, holdout, targetWords, maxRevisions, startedAt: new Date().toISOString(),
        authoringProvenance: 'Aurora model-generated scenes and revisions; Codex supplies orchestration, not replacement prose' };
    const persist = () => write(path.join(dir, 'status.json'), { ...state, calls: calls.length, rounds: rounds.length });
    const current = () => { if (contextHash !== contextDigest(pipeline.root, n, pipeline.bookId)) throw new Error('Story context changed during workshop'); };
    const capture = base => ({ callBrain: async (lane, prompt, options) => {
        current();
        if (!base || typeof base.callBrain !== 'function') throw new Error('Workshop requires an explicit callBrain editorial transport');
        const call = { id: randomUUID(), lane, role: options.editorialRole, task: options.editorialTask || 'chapter-audit', prompt,
            options, startedAt: new Date().toISOString() };
        try {
            const result = await base.callBrain(lane, prompt, options);
            call.model = result?.model || 'unreported'; call.provider = result?.provider || 'unreported'; call.result = result;
            return result;
        } catch (error) { call.error = error.message; throw error; }
        finally { calls.push(call); write(path.join(dir, 'calls', `${call.id}.json`), call, true); persist(); }
    } });
    const writer = capture(brain), reviewers = capture(reviewerBrain);
    let assignment = '', plan;
    try {
        persist();
        const constraints = criticalWritingConstraints(context), planRules = constraints;
        assignment = 'Write this existing chapter only. Preserve approved facts and finish the required state change.\n'
            + JSON.stringify({ context: writingPromptContext(context) })
            + '\nFINAL AUTHORITY: The selected editorial decisions and chapter contract outrank contradictory discarded serial passages. The source is not a style model.\n'
            + JSON.stringify({ contract: chapterWritingContract(context), constraints, revisionNotes });
        let planFeedback = '';
        for (let planningRound = 0; planningRound <= maxRevisions; planningRound++) {
        state.planningRound = planningRound; persist();
        plan = validateScenePlan(await personaCall(writer, 'Prometheus', 'Role: Prometheus. Plan connected concrete scenes for this chapter, not prose and not an unrelated story. '
            + `Return JSON {role:"Prometheus",scenes:[{n,title,location,characters:[],want,obstacle,interaction,choice,consequence,stateBefore,stateAfter,threadMovement,ending,introducesMajorMystery:false,resolvesExistingThread:false}]}. Exactly ${count} scenes, consecutive numbers from 1. `
            + 'Give each scene a different job and consequence. The next scene starts from the preceding consequence; do not replay an earlier negotiation or reset a decision. Respect the midpoint restriction.\n'
            + assignment + planFeedback + '\nFINAL REMINDER: Follow the controlling contract and constraints, not the legacy’s discarded mystical intimacy, private memories or unexplained secrets. A plain truthful spoken or written answer can carry the scene; do not substitute lighting effects or a processing log as evidence of emotion. Start with a practical question or visible problem, and make the consequence change an action or a permission. Return only the planned scene JSON.',
            timeoutMs, { task: 'scene-plan', maxTokens: 6500 }), { count, chapter: n, midpoint: context.outline.midpoint });
        plan.scenes = plan.scenes.map((scene, i) => {
            const target = Math.floor(targetWords / count) + (i < targetWords % count ? 1 : 0);
            return { ...scene, targetWords: target, minWords: Math.floor(target * 0.75), maxWords: Math.ceil(target * 1.25) };
        });
        write(path.join(dir, `planning-${planningRound}/scene-plan.json`), plan, true);
        const planReview = await personaCall(reviewers, 'Logos', 'Role: Logos. Audit this scene plan against the complete supplied continuity. No fiction prose. '
            + 'Return JSON {role:"Logos",passed:true,preservesFacts:true,chapterProgression:true,causalSequence:true,noLateMystery:true,findings:[],evidence:[{scene:1,reason:"specific reason"}]}. '
            + 'Reject impossible sensory knowledge, unintroduced bodies, repeated scenes or consequences that vanish between scenes.\n'
            + assignment + '\nSCENE PLAN:\n' + JSON.stringify(plan)
            + '\nCONTROLLING CONSTRAINTS:\n' + JSON.stringify(planRules)
            + '\nFor every listed constraint also return ruleAudits:[{id,passed,quote,reason}], quoting a literal scene-plan field. Examine the strongest potential violation. A private childhood memory or a secret recording channel without established access is a contradiction, not a clever plot advance. Processing latency is not evidence of emotion. Set the relevant rule false. Do not assume the plan deserves approval.', timeoutMs, { task: 'plan-audit' });
        write(path.join(dir, `planning-${planningRound}/plan-review.json`), planReview, true);
        const planFields = plan.scenes.map(s => Object.values(s).filter(v => typeof v === 'string').join('\n')).join('\n');
        const ruleChecks = !planRules.length || (Array.isArray(planReview.ruleAudits) && planRules.every(r => planReview.ruleAudits.some(a => a.id === r.id
            && a.passed === true && typeof a.quote === 'string' && a.quote.length >= 12 && planFields.includes(a.quote)
            && typeof a.reason === 'string' && a.reason.length >= 12)));
        const accepted = planReview.role === 'Logos' && planReview.passed === true && ['preservesFacts', 'chapterProgression', 'causalSequence', 'noLateMystery'].every(k => planReview[k] === true)
            && ruleChecks
            && Array.isArray(planReview.findings) && !planReview.findings.length && Array.isArray(planReview.evidence) && planReview.evidence.length
            && !planReview.evidence.some(e => !plan.scenes.some(s => s.n === e.scene) || typeof e.reason !== 'string' || e.reason.length < 12);
        if (accepted) { write(path.join(dir, 'scene-plan.json'), plan, true); write(path.join(dir, 'plan-review.json'), planReview, true); break; }
        if (planningRound === maxRevisions) throw new Error('Scene plan failed Logos after bounded replanning; retained for review');
        planFeedback = '\nPREVIOUS REJECTED PLAN:\n' + JSON.stringify(plan) + '\nLOGOS FEEDBACK: Revise this same chapter plan to fix these findings. Remove an unsupported premise instead of inventing a new source, sensor, memory, permission or record to justify it. Change the failing action, not merely its explanation.\n' + JSON.stringify(planReview);
        }
        /* All failed plans and reviewer claims remain in their planning-round directories. */
        if (!plan) throw new Error('Scene plan missing');
        let feedback = null;
        for (let round = 0; round <= maxRevisions; round++) {
            state.status = round ? 'revising' : 'drafting'; state.currentRound = round; persist();
            const scenes = [];
            for (const scene of plan.scenes) {
                const previous = rounds.at(-1)?.scenes.find(s => s.n === scene.n);
                const prompt = 'Role: Aurora. Write ONE complete concrete fiction scene in JSON {text,summary}. You are the sole prose author. '
                    + 'Follow this scene contract, not a generic philosophy essay. Include meaningful interaction, a want, an obstacle and a consequential choice. '
                    + `Write ${scene.targetWords} actual words, acceptable ${scene.minWords}-${scene.maxWords}. Develop action and dialogue; never pad with repeated descriptions. `
                    + 'Do not add a heading or restate the preceding scene. End on the specified consequence. Keep POV, physical agency, scene geography and time consistent.\n'
                    + assignment + '\nFULL SCENE PLAN:\n' + JSON.stringify(plan)
                    + '\nALREADY WRITTEN SCENES IN THIS VERSION:\n' + JSON.stringify(scenes.map(s => ({ n: s.n, text: s.text })))
                    + (previous ? '\nPRIOR VERSION OF THIS SCENE:\n' + previous.text + '\nCHAPTER AUDIT FEEDBACK TO APPLY:\n' + JSON.stringify(feedback) : '')
                    + '\nCONTROLLING SCENE CONTRACT:\n' + JSON.stringify(scene)
                    + '\nMANDATORY KNOWLEDGE, PERMISSION AND PROSE CONSTRAINTS:\n' + JSON.stringify(constraints);
                const result = await personaCall(writer, 'Aurora', prompt, timeoutMs,
                    { task: round ? 'revise-scene' : 'write-scene', maxTokens: Math.min(10000, scene.targetWords * 3 + 500) });
                if (typeof result.text !== 'string' || words(result.text).length < 80 || typeof result.summary !== 'string') throw new Error(`Aurora returned incomplete scene ${scene.n}`);
                const authorCall = calls.at(-1), wordCount = words(result.text).length;
                const drafted = { n: scene.n, text: result.text.trim(), summary: result.summary, wordCount,
                    targetWords: scene.targetWords, minWords: scene.minWords, maxWords: scene.maxWords,
                    lengthPassed: wordCount >= scene.minWords && wordCount <= scene.maxWords, prompt,
                    callId: authorCall.id, model: authorCall.model, provider: authorCall.provider };
                scenes.push(drafted);
                write(path.join(dir, `round-${round}/scene-${scene.n}.json`), drafted, true);
            }
            current();
            const text = scenes.map(s => s.text).join('\n\n---\n\n');
            const candidate = { n, title: context.slot.title, text, summary: scenes.map(s => s.summary).join(' '),
                contentHash: digest(text), contextHash, canonical: false, status: 'draft', sourceChapters: context.slot.retainSources,
                requiredRuleAudits: constraints,
                authoringProvenance: { source: state.authoringProvenance, workshopRun: runId, round,
                    authorCalls: scenes.map(s => ({ id: s.callId, model: s.model, provider: s.provider })) },
                sceneDrafts: scenes.map(({ n, text, targetWords, minWords, maxWords }) => ({ n, text, targetWords, minWords, maxWords })),
                createdAt: new Date().toISOString() };
            const draftPath = path.join(pipeline.dir, `canonical/drafts/${n}/${candidate.contentHash}.json`);
            if (!fs.existsSync(draftPath)) write(draftPath, candidate, true);
            const md = draftPath.replace(/\.json$/, '.md');
            if (!fs.existsSync(md)) fs.writeFileSync(md, `# ${candidate.title}\n\n${text}\n`, { flag: 'wx' });
            const entry = { round, scenes, candidate }; rounds.push(entry);
            state.status = 'auditing'; persist();
            entry.review = await pipeline.reviewChapter(reviewers, candidate, { timeoutMs });
            write(path.join(dir, `round-${round}/review.json`), entry.review, true);
            if (entry.review.passed) break;
            feedback = { failedChecks: Object.entries(entry.review.checks).filter(([, passed]) => !passed).map(([name]) => name),
                reports: entry.review.reports, repetition: entry.review.localRepetition, length: entry.review.lengthAudit,
                sceneLengths: scenes.map(({ n, wordCount, minWords, maxWords }) => ({ n, wordCount, minWords, maxWords })),
                instruction: 'Revise the same planned scene, preserve facts and cumulative consequences. Apply specific critiques, not just synonyms. Resolve chapter length through developed action, never repeated padding.' };
        }
        current();
        const last = rounds.at(-1);
        state.status = last.review.passed ? 'awaiting_human_review' : 'revision_limit_reached';
        state.finishedAt = new Date().toISOString();
        state.learningExamples = captureWritingExamples(learningRoot, { storyGroup: storyGroup || pipeline.bookId,
            holdout, assignment, plan, rounds, runId });
        const result = { ...state, candidate: last.candidate, review: last.review, plan,
            rounds: rounds.map(r => ({ round: r.round, contentHash: r.candidate.contentHash, reviewId: r.review?.id, passed: r.review?.passed })),
            models: [...new Set(calls.map(c => c.model).filter(Boolean))],
            distinctModelReview: calls.filter(c => c.task === 'chapter-audit').some(c => !last.candidate.authoringProvenance.authorCalls.some(a => a.model === c.model)),
            noAutomaticApproval: true, noAutomaticPublication: true };
        write(path.join(dir, 'result.json'), result, true); persist();
        return result;
    } catch (error) {
        state.status = 'failed'; state.error = error.message; state.finishedAt = new Date().toISOString(); persist();
        throw error;
    } finally { fs.rmdirSync(lock); }
}
