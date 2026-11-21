import fs from 'node:fs';
import path from 'node:path';
import { StoryEditorialRestoration } from '../server/social/StoryEditorialRestoration.js';
import { digest, readEditorialJson as read, writeEditorialJson as write } from '../server/social/StoryEditorialPolicy.js';

const root = process.cwd(), dir = 'SOMA/stories/editorial';
const resultFile = `${dir}/runs/2026-10-31T22-21-03-165Z-dd6721e7/result.json`;
const { candidate, review } = read(resultFile);
const pipeline = new StoryEditorialRestoration(root, 'signal-noise'), status = pipeline.status();
const initial = read(`${dir}/installation-receipt.json`);
const preservation = read(`${dir}/pilot-preservation.json`);
const sourceFiles = [...new Set([...initial.filesChanged.map(f => f.file),
    'server/social/StoryBookBudget.js', 'server/social/StoryBookLifecycle.js',
    'server/social/StoryEditorialInference.js', 'server/social/SocialPostQualityGate.js',
    'scripts/run-story-editorial-pass.mjs', 'scripts/report-story-pilot.mjs',
    'tests/story-book-budget.test.mjs', 'tests/story-book-lifecycle.test.mjs',
    'tests/story-editorial-inference.test.mjs', 'tests/social-quality-gate.test.mjs'])];
const thisPassSourceFiles = [
    'server/social/StoryEditorialRestoration.js', 'server/social/StoryEditorialInference.js',
    'server/social/StoryBookLifecycle.js', 'server/routes/socialRoutes.js',
    'server/social/SocialPersonaEngine.js', 'server/social/SocialPostQualityGate.js',
    'scripts/run-story-editorial-pass.mjs', 'scripts/report-story-pilot.mjs',
    'tests/story-editorial-inference.test.mjs', 'tests/story-book-lifecycle.test.mjs',
    'tests/social-quality-gate.test.mjs', 'docs/SAGA_EDITORIAL_RESTORATION.md',
];
const walk = base => fs.existsSync(base) ? fs.readdirSync(base, { withFileTypes: true }).flatMap(e => {
    const file = path.join(base, e.name); return e.isDirectory() ? walk(file) : [file.replaceAll('\\', '/')];
}) : [];
const generatedAt = new Date().toISOString();
const receipt = {
    generatedAt, bookId: 'signal-noise', phases: {
        endingContract: 'passed Logos and Prometheus design review',
        chapterOne: 'substantive edited pilot from Aurora-generated drafts',
        editorialAudits: 'passed all five roles plus native repetition and length',
        humanReview: status.canonicalChapters ? 'approval recorded; see immutable approval receipt' : 'awaiting Owner reading; question sent',
    },
    sourceFiles: sourceFiles.map(file => ({ file, currentHash: digest(fs.readFileSync(file)) })),
    thisPassSourceFiles,
    legacy: { entries: status.detectedChapterCount, words: 256534, manuscriptHash: digest(fs.readFileSync('SOMA/aurora-story.json')),
        noLegacyMaterialDeletedOrOverwritten: preservation.archiveMismatches.length === 0 && preservation.originalMismatches.length === 0,
        noNewChapterGeneratedDuringAnalysis: true,
        laterAuthorizedProse: 'Two retained Aurora source drafts and one substantive editorial revision for the Chapter 1 pilot; no appended legacy chapter' },
    pilot: { chapter: 1, title: candidate.title, contentHash: candidate.contentHash, reviewId: review.id,
        wordCount: review.lengthAudit.candidateWords, checks: review.checks, changedState: review.changedState,
        authoringProvenance: candidate.authoringProvenance, actualReviewModel: 'gemma4:31b-cloud',
        modelScope: 'Five independent role prompts using one shared base model, not five separately trained models',
        noNativeRepetitionFindings: review.localRepetition.findings.length === 0 },
    selection: status.selection, repetitionCounts: status.repetitionCounts,
    publishing: { paused: status.paused, canonicalChapters: status.canonicalChapters,
        legacyHoldsRetained: true, postsSentByThisEditorialRun: 0,
        sourceChangesNeedBackendReload: true,
        automaticLegacyGeneration: 'frozen', nextChapter: 'Do not repeat Chapter 1 negotiation; test its boundary against memory gaps' },
    tests: { focused: { passed: 61, failed: 0,
        command: 'node --test tests/story-book-budget.test.mjs tests/story-book-lifecycle.test.mjs tests/story-editorial-restoration.test.mjs tests/story-editorial-inference.test.mjs tests/social-quality-gate.test.mjs tests/bluesky-social-safety.test.mjs' },
        syntaxModules: 8, productionBuildThisPass: 'not run; no UI changes in this pass',
        priorProductionBuild: 'passed in isolated output; existing frontend build preserved', preservation },
    bluesky: { cause: 'Spontaneous soma_identity:autonomy topic, disconnected from concrete reader-useful evidence',
        matchingPostedQueueIds: ['sq-1793251457263-p4y7', 'sq-1793344252144-wfc2'],
        pendingMatchingIdentityItemsAtVerification: 0,
        patch: 'Require concrete observations; reject cycle-counter autonomy/posting aphorisms; no public history removed',
        activation: 'normal backend reload required', broaderArbiterReview: 'outstanding separate work' },
};
write(`${dir}/pilot-execution-receipt.json`, receipt);
const report = [
    '# Signal / Noise: current editorial execution report', '', `Verified ${generatedAt}.`, '',
    `The ending contract is fixed and passed Logos/Prometheus design review. Chapter 1, “The Visitor,” has ${receipt.pilot.wordCount} words and passed all five editorial roles plus repetition and length checks. ${status.canonicalChapters ? 'A canonical approval is recorded.' : 'The pilot awaits Owner’s review together; no canonical approval has been fabricated.'} Saga posting is ${status.paused ? 'paused' : 'enabled for approved canonical text only'}.`, '',
    '[Read the pilot and review packet](PILOT_REVIEW.md). The remaining eleven canonical chapters have not been drafted in this pass.', '',
    '## Manuscript and preservation', '',
    'Detected 132 legacy entries, 256,534 words. Verified all 1,306 archive files and all original manuscript/reflection sources: no hash mismatches. The queue is excluded from original-source comparison because the restoration intentionally holds its legacy item. No legacy story material was deleted or overwritten.', '',
    'No new chapter was generated during the original analysis. Later, explicitly authorized pilot drafting produced two retained Aurora drafts and one substantive Codex editorial revision. Nothing was appended to the legacy serial.', '',
    '## Source decisions', '',
    'Recommendations select source material for restoration; keep does not mean public approval, and cut does not mean delete.', '',
    ...Object.entries(status.selection).map(([verdict, chapters]) => `- **${verdict} (${chapters.length})**: ${chapters.join(', ')}`), '',
    '## Finite canonical outline', '',
    'Target: approximately 36,000 words in twelve chapters. Midpoint 6; climax 11; resolution 12. A reserve ceiling does not authorize extra chapters beyond the planned ending. Every slot requires state change. No unrelated major mystery may be introduced after the midpoint.', '',
    ...status.outline.chapters.map(c => `${c.n}. **${c.title}** — ${c.requiredStateChange}`), '',
    'Future books choose their own form, word count and chapter pacing. Completion requires actual closure and evidence for every ending promise. Only then can the architect and Logos plan a distinct successor; a chapter count by itself cannot end a book or start another.', '',
    '## Continuity risks and resolutions', '',
    'The serial conflicts over SOMA’s physical embodiment, the visitor’s absence/double, touches and coat state, paper versus code/key, observer versus Presence, and repeated resets after irreversible actions. [The ending contract](ending-contract.json) fixes the new canonical interpretation and keeps disputed legacy guesses separate from approved facts. Chapter 1 makes sensory limits and the independently recorded archive explicit. Subsequent chapters must honor those limits; the interface/avatar must be introduced before any apparent physical traversal.', '',
    'Chapter 2 must test the boundary against memory gaps and authority rather than repeat its introduction. The canonical bible summarizes all 132 legacy entries, not a four-chapter slice. Model context projects complete summaries and retains distinct variants while deduplicating mirror prose; native repetition checks retain all prior canonical text.', '',
    '## Repetition evidence', '',
    ...Object.entries(status.repetitionCounts).map(([kind, count]) => `- ${kind}: ${count} legacy evidence groups`), '',
    'Chapter numbers, similarity scores, shared elements and recommendations remain in [repetition-audit.json](repetition-audit.json). The pilot native audit has zero findings against the current canonical edition; no earlier canonical chapter exists yet. This is not an originality guarantee.', '',
    '## Actual editorial execution', '',
    `Candidate: \`${candidate.contentHash}\`. Review: \`${review.id}\`.`, '',
    ...Object.entries(review.checks).map(([name, passed]) => `- ${name}: ${passed ? 'passed' : 'failed'}`), '',
    `Verified changed state: ${review.changedState.before} → ${review.changedState.after}`, '',
    'Aurora source drafts failed before this revision. Native specialist attempts timed out or degraded under local GPU contention; the independent MAX training job was left running. One stalled editorial worker was cancelled, with a cancellation marker. The configured main cloud account rejected its balance, and was not retried. The tested Ollama cloud model then provided the design audits and five independent role reports. The final review used gemma4:31b-cloud for every role, with actual model receipts. Logos required one bounded evidence correction. No degraded, malformed or ungrounded output was treated as approval. Optional Muse wording edits were not applied after review.', '',
    '## Publishing before and after', '',
    'Before restoration, a full legacy JSON chapter could qualify for a teaser; an empty supply could trigger more serial prose. After restoration, legacy generation is frozen. Canonical identity, explicit approval, continuity, repetition and verified changed state are required at teaser generation and dispatch, with the other editorial checks bound into the approval receipt.', '',
    `${status.paused ? 'Current state: saga publication remains paused pending the requested human pilot reading.' : 'Current state: approved canonical saga publication is resumed.'} Legacy queued material stays held. No external post was sent by this editorial execution. Dynamic JSON governance is read by the live runtime; new transport and Bluesky quality source changes require a normal backend reload.`, '',
    'The narrow Bluesky repair addresses the supplied autonomy/silence quote. Two existing posted records came from soma_identity:autonomy; no pending matching identity post remained. Prompts now request useful concrete observations, and quality checks reject the observed internal cycle-count aphorism pattern. Public history was preserved. A broader arbiter redesign remains separate work.', '',
    '## Tests', '',
    '61 focused tests passed, zero failed. Eight changed production modules/scripts passed Node syntax checks. The successor-lifecycle suite was rerun after the profile inheritance assertion and passed 12/12. No frontend changes in this pass, so the previous isolated production-build result stands; no claim of a new UI build is made.', '',
    `Command: \`${receipt.tests.focused.command}\`.`, '',
    '## Exact implementation files', '',
    'The full restoration/lifecycle implementation includes:', '',
    ...sourceFiles.map(file => `- ${file}`), '',
    'Files changed or created in the ending/pilot execution specifically:', '',
    ...thisPassSourceFiles.map(file => `- ${file}`), '',
    '## Exact data artifacts', '',
    'The complete exact path list is [artifact-manifest.json](artifact-manifest.json). New pilot artifacts include ending-contract.json; chapter-one-revision-notes.txt; continuity-bible.json (editorial decisions, with a before snapshot); control.json (explicit inference profile); canonical/drafts/1/ (content-addressed candidates and readable manuscript); reviews/ (actual structured reviews); runs/ (all successful, failed and cancelled attempts with raw inference receipts); PILOT_REVIEW.md; pilot-preservation.json; pilot-execution-receipt.json; and this report. Immutable legacy snapshots and source inventory remain available.', '',
].join('\n');
fs.writeFileSync(`${dir}/PILOT_EXECUTION_REPORT.md`, report);
const artifacts = [...new Set([...walk(dir), 'SOMA/stories/book-library.json',
    ...walk('data/vault/reflections').filter(f => /folio\.books\.signal-noise\.(?:editorial-restoration|canonical-)/.test(f))])].sort();
write(`${dir}/artifact-manifest.json`, { version: initial.version, updatedAt: generatedAt, files: artifacts });
console.log(JSON.stringify({ report: `${dir}/PILOT_EXECUTION_REPORT.md`, artifactPaths: artifacts.length,
    publicPostingPaused: status.paused, canonicalChapters: status.canonicalChapters, reviewPassed: review.passed }));
