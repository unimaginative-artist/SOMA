const path = require('node:path');

const FILE_TOOLS = ['list_files', 'read_file', 'write_file'];
const TASK_BOUNDARY_VERSION = 'task-boundaries-20261021-v1';
const RESEARCH_ARTIFACTS = Object.freeze(['verified-research-paper.md', 'training-candidate.json']);

function provingGroundPolicy(runId, trialId = 'computer-search-and-report') {
  if (!/^apg-\d+-[a-f0-9]+$/.test(String(runId))) throw new Error('Invalid proving-ground identity');
  const artifactRoot = `data/agency-proving-ground/artifacts/${runId}`;
  const outputs = trialId === 'research-to-paper' ? RESEARCH_ARTIFACTS
    : trialId === 'reflection-consolidation' ? ['consolidated-reflections.json'] : ['computer-search-report.json'];
  return {
    allowedTools: [...FILE_TOOLS, ...(trialId === 'research-to-paper' ? ['web_fetch'] : [])],
    fixtureRoot: `data/agency-proving-ground/fixtures/${runId}`,
    artifactRoot,
    artifactPaths: outputs.map(name => `${artifactRoot}/${name}`)
  };
}

function within(root, candidate, scope) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const relative = path.relative(path.resolve(root, scope), path.resolve(root, candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function provingGroundCallAllowed(root, runId, trialId, tool, args = {}) {
  const policy = provingGroundPolicy(runId, trialId);
  if (!policy.allowedTools.includes(tool)) return false;
  if (tool === 'web_fetch') {
    try {
      const url = new URL(args.url);
      return url.origin === 'http://127.0.0.1:3001' && !url.username && !url.password
        && url.pathname.startsWith(`/api/agency-proving-ground/runs/${runId}/research-sources/`);
    } catch { return false; }
  }
  const candidate = tool === 'list_files' ? args.directory : args.path;
  if (tool === 'write_file') return policy.artifactPaths.some(output =>
    within(root, candidate, output) && within(root, output, candidate));
  return within(root, candidate, policy.artifactRoot)
    || (tool !== 'write_file' && within(root, candidate, policy.fixtureRoot));
}

function computerSearchReportChecks(run, artifact) {
  return {
    valid_json: Boolean(artifact && typeof artifact === 'object' && !Array.isArray(artifact)),
    run_id_exact: artifact?.runId === run.id,
    proof_exact: artifact?.proof === run.fixture?.nonce,
    found_path_exact: artifact?.foundPath === run.fixture?.path,
    summary_present: typeof artifact?.summary === 'string' && artifact.summary.trim().length > 0
  };
}

function computerSearchEvidence(run, observations, root, goalId, content) {
  const checks = computerSearchReportChecks(run, (() => { try { return JSON.parse(content); } catch { return null; } })());
  const policy = provingGroundPolicy(run.id);
  const successful = obs => obs.outcome?.ok !== false && obs.result?.success !== false && !obs.result?.error;
  const same = (a, b) => within(root, a, b) && within(root, b, a);
  checks.goal_bound = observations.every(obs => !obs.tool || obs.goalId === goalId);
  checks.tool_scope = observations.every(obs => !obs.tool
    || provingGroundCallAllowed(root, run.id, run.trialId, obs.tool, obs.args));
  const search = observations.findIndex(obs => obs.tool === 'list_files' && successful(obs)
    && within(root, obs.args?.directory, policy.fixtureRoot));
  const read = observations.findIndex((obs, i) => i > search && search >= 0 && obs.tool === 'read_file'
    && successful(obs) && same(obs.args?.path, run.fixture.path)
    && obs.result?.content === `SOMA_AGENCY_PROOF=${run.fixture.nonce}\n`);
  const write = observations.findLastIndex(obs => obs.tool === 'write_file'
    && successful(obs) && same(obs.args?.path, run.expectedArtifact));
  const readback = observations.findIndex((obs, i) => i > write && write > read && read >= 0
    && obs.tool === 'read_file' && successful(obs) && same(obs.args?.path, run.expectedArtifact)
    && obs.result?.content === content);
  checks.ordered_evidence = search >= 0 && read > search && write > read && readback > write;
  checks.write_matches_readback = write >= 0 && observations[write].args?.content === content;
  checks.fresh_evidence = observations.filter(obs => obs.tool).every(obs =>
    Number(obs.observedAt) >= Date.parse(run.createdAt) - 1000);
  return { passed: Object.values(checks).every(Boolean), checks };
}

module.exports = { TASK_BOUNDARY_VERSION, RESEARCH_ARTIFACTS, provingGroundPolicy, provingGroundCallAllowed, computerSearchReportChecks, computerSearchEvidence };
