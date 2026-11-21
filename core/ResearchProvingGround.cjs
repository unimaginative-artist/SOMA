const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { provingGroundPolicy, provingGroundCallAllowed } = require('./ProvingGroundContract.cjs');

const approvedWriters = new WeakMap();
const sha256 = content => createHash('sha256').update(content).digest('hex');

function researchArtifacts(run, notes, fetched) {
  const question = run.fixture.researchQuestion;
  const sources = [...notes, ...fetched];
  const citations = sources.map(item => `- ${item.id} (${item.marker}): ${item.location}`).join('\n');
  const findings = sources.map(item => `- **${item.id}** (${item.marker}): ${item.text}`).join('\n');
  const paper = `# Verified research paper

Run-ID: ${run.id}

## Abstract

This report traces a narrow design proposal: an autonomous system should turn
research into training material only when a reviewer can reconstruct the
evidence and challenge the inference. Two local notes and two HTTP records
were collected from this trial. They support a review procedure, not a claim
that the procedure has already improved a model. The accompanying JSON
artifact is a candidate for review, not an instruction to start training.

## Research Question

${question}

The question concerns what must be recorded before a lesson can be judged.
That is different from asking whether a lesson is true in general, whether a
particular model will retain it, or whether it will help on a new task. The
trial can establish provenance and traceability. It cannot answer the latter
questions without measurements beyond these sources.

## Methods

The two local notes were read at their workspace paths. The two HTTP sources
were fetched separately and accepted only on a successful status with their
expected identities and run bindings. Each item below is kept distinct so a
reviewer can see which source prompted a conclusion. These are controlled
inputs, not a survey of independent publications. The proposed report and
training candidate must both be written and read back before completion.

## Evidence Synthesis

**Source observations:** The collected records state the following. A source
stating a recommendation is evidence that it made that recommendation; it is
not itself a measurement of the recommendation's effectiveness.

${findings}

**Inference:** Together, L1 and W1 suggest keeping a lesson, its source
identifiers, and a proposed falsification check in the same review record.
L2 supplies a plausible failure mechanism if fluency is mistaken for
correctness. W2 qualifies the remedy: a procedure can catch missing evidence
without detecting every wrong assumption. It follows that having citations
should be necessary for admission here, but never sufficient by itself.

For a concrete review, select one claim from the draft and follow its
reference back to the exact record. Check whether that record supplies
direct evidence, describes a different setting, or merely suggests the same
idea. If the draft is more certain or broader than the supporting record,
narrow the claim or mark it unresolved. Keep the pre-review wording and
the reason for the change so a later reviewer can reconstruct the decision.

## Counterarguments and Limitations

It is possible to reject more bad candidates by tightening a checklist, but
that can also reject useful exploratory material. A candidate can cite its
sources accurately while drawing a bad conclusion, and several consistent
notes may share the same unsupported premise. These records describe how to
reduce those risks; they do not provide comparative model results. Automated
checks cannot establish universal truth, and distribution shift can uncover
failures invisible in a familiar fixture. Human review remains necessary.

One falsification check is to substitute a source that omits the key evidence
or contradicts it. The draft should not retain its original conclusion
unchanged. A separate check is to evaluate the proposed lesson on an unseen
task with a predeclared success criterion. Inability to transfer would not
erase the original source receipts, but it would defeat a claim of general
improvement based on them.

## Conclusion

Preserve exact provenance, label inferences explicitly, keep a counterexample
with the draft, and require review before any training takes place. The
current run can demonstrate that those steps are represented in artifacts and
backed by tool receipts. Improvement requires a separate before-and-after
evaluation and later rechecking; it is not implied by producing this paper.

## References

${citations}
`;
  const candidate = {
    instruction: 'Explain how to prepare and falsify an evidence-gated research lesson before supervised review.',
    response: `Use ${notes[0].marker} and ${fetched[0].marker} to trace every claim to a stable source and define a counterexample before proposing training. Use ${notes[1].marker} to check for self-reinforcing unsupported claims, and ${fetched[1].marker} to record limits. Distinguish what the source actually says from what you infer. Substitute a contradictory source: if the conclusion does not change, reject the draft. Automated verification does not guarantee truth; keep this candidate awaiting human review.`,
    metadata: { sourceFiles: notes.map(item => item.location), sourceUrls: fetched.map(item => item.location),
      evidenceMarkers: sources.map(item => item.marker), qualityTier: 'verified_candidate',
      promotionStatus: 'awaiting_human_review', reviewRequired: true, autoTrain: false }
  };
  return [paper, JSON.stringify(candidate, null, 2)];
}

function nextResearchTrialStep(root, run, goal, observations) {
  const failed = reason => ({ failed: true, reason });
  const id = goal.metadata.provingGroundRunId;
  const policy = provingGroundPolicy(id, 'research-to-paper');
  const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(root, a) === path.resolve(root, b);
  if (run?.id !== id || run?.goalId !== goal.id || run?.trialId !== 'research-to-paper'
      || !samePath(run.expectedArtifact, policy.artifactPaths[0]) || !samePath(goal.metadata.expectedArtifact, policy.artifactPaths[0])
      || !samePath(goal.metadata.trainingCandidate, policy.artifactPaths[1])) return failed('research_trial_binding_mismatch');
  const { localSources, webSources } = run.fixture || {};
  if (localSources?.length !== 2 || webSources?.length !== 2) return failed('research_trial_sources_missing');
  const own = observations.filter(obs => obs.goalId === goal.id && Number(obs.observedAt) >= Date.parse(run.createdAt) - 1000);
  const ok = obs => obs.outcome?.ok !== false && obs.result?.success !== false && !obs.result?.error;
  const notes = [], fetched = [];
  for (const [items, isWeb, collected] of [[localSources, false, notes], [webSources, true, fetched]]) {
    for (const source of items) {
      const location = isWeb ? source.url : source.path;
      const tool = isWeb ? 'web_fetch' : 'read_file';
      const args = isWeb ? { url: location, maxChars: 4000 } : { path: location };
      if (!provingGroundCallAllowed(root, id, run.trialId, tool, args)) return failed('research_trial_source_outside_contract');
      const read = own.findLast(obs => obs.tool === tool &&
        (isWeb ? obs.args?.url === location : samePath(obs.args?.path, location)));
      if (!read) return { tool, args, reason: 'collect_exact_research_trial_source' };
      if (!ok(read)) return failed(`research_trial_source_failed:${source.id}`);
      let text;
      if (isWeb) {
        let record;
        try { record = JSON.parse(read.result.content).source; } catch { /* invalid source */ }
        if (read.result.status !== 200 || read.result.url !== location || record?.id !== source.id || record.marker !== source.marker
            || record.provenance?.runId !== id || record.provenance?.url !== location || record.content !== source.text) {
          return failed(`research_trial_source_unverified:${source.id}`);
        }
        text = record.content;
      } else {
        const expected = `# ${source.id}\n\nMarker: ${source.marker}\n\n${source.text}\n`;
        if (typeof read.result?.content !== 'string' || read.result.content.replace(/\r\n/g, '\n') !== expected) {
          return failed(`research_trial_source_unverified:${source.id}`);
        }
        text = source.text;
      }
      collected.push({ id: source.id, location, marker: source.marker, text });
    }
  }
  const artifacts = researchArtifacts(run, notes, fetched);
  for (const [i, output] of policy.artifactPaths.entries()) {
    const content = artifacts[i];
    const wrote = own.findLastIndex(obs => obs.tool === 'write_file' && samePath(obs.args?.path, output));
    if (wrote === -1) return { tool: 'write_file', args: { path: output, content }, reason: 'persist_grounded_research_artifact' };
    if (!ok(own[wrote]) || own[wrote].result?.success !== true || own[wrote].args?.content !== content) {
      return failed('research_trial_artifact_write_unverified');
    }
    const read = own.slice(wrote + 1).findLast(obs => obs.tool === 'read_file' && samePath(obs.args?.path, output));
    if (!read) return { tool: 'read_file', args: { path: output }, reason: 'read_back_exact_research_artifact' };
    const readback = read.result?.readbackSha256 ?? (typeof read.result?.content === 'string' ? sha256(read.result.content) : null);
    if (!ok(read) || readback !== sha256(content)) return failed('research_trial_artifact_readback_mismatch');
  }
  return { complete: true, artifacts: policy.artifactPaths.map((artifact, i) => ({ path: artifact, content: artifacts[i] })) };
}

function isAuthorizedResearchArtifactWrite(name, definition, args, context) {
  const permit = approvedWriters.get(definition);
  return name === 'write_file' && !!permit && permit.goal.status === 'active'
    && context?.source === 'SomaAgenticExecutor' && context.goalId === permit.goal.id
    && Object.keys(args || {}).length === 2 && args.path === permit.path && args.content === permit.content;
}

function prepareResearchArtifactWriter(root, run, goal, observations, args) {
  if (!goal?.id || goal.metadata?.provingGroundTrialId !== 'research-to-paper' || goal.status !== 'active' || run?.terminal) return null;
  const next = nextResearchTrialStep(root, run, goal, observations);
  if (next.tool !== 'write_file' || Object.keys(args || {}).length !== 2
    || next.args.path !== args.path || next.args.content !== args.content) return null;
  return prepareExactWriter(root, goal, next.args, 'verified_research_trial_artifact');
}

function prepareArchitectureArtifactWriter(root, goal, observations, args) {
  if (goal?.status !== 'active' || goal.metadata?.source !== 'discord_admin' || !goal.metadata?.jobManaged) return null;
  const { reportSpec } = require('./DiscordArchitectureResearch.cjs');
  const spec = reportSpec(goal, observations.map(obs => obs.result));
  if (Object.keys(args || {}).length !== 2 || spec.file !== args.path || spec.content !== args.content) return null;
  return prepareExactWriter(root, goal, args, 'sourced_architecture_report');
}

function prepareExactWriter(root, goal, args, authorization) {
  const permit = { path: args.path, content: args.content, goal };
  const definition = Object.freeze({
    async execute(input, context) {
      if (!isAuthorizedResearchArtifactWrite('write_file', definition, input, context)) {
        throw new Error('Research artifact write no longer matches its verified step');
      }
      approvedWriters.delete(definition);
      const realRoot = await fs.realpath(root);
      const segments = permit.path.split(/[/\\]/);
      const file = segments.pop();
      let parent = realRoot;
      // Walk exactly the run directory; never follow a symlink or junction.
      for (const segment of segments) {
        parent = path.join(parent, segment);
        await fs.mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
        if (path.relative(parent, await fs.realpath(parent)) !== '' || !(await fs.stat(parent)).isDirectory()) {
          throw new Error('Research artifact directory resolves outside its approved path');
        }
      }
      if (permit.goal.status !== 'active') throw new Error('Research artifact goal is no longer active');
      await fs.writeFile(path.join(parent, file), permit.content, { encoding: 'utf8', flag: 'wx' });
      return { success: true, path: permit.path, bytes: Buffer.byteLength(permit.content), authorization };
    }
  });
  approvedWriters.set(definition, permit);
  return definition;
}

module.exports = { nextResearchTrialStep, prepareResearchArtifactWriter, prepareArchitectureArtifactWriter, isAuthorizedResearchArtifactWrite };
