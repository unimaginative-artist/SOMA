const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('node:crypto');
const { LearningEvidenceLedger, fileSnapshot, binding, digest, executionProblem } = require('./LearningEvidenceLedger.cjs');
const { normalizeGoalContract } = require('./LearningSpine.cjs');
const { compileEvidencePreflight, isTerminal, normalizeStatus, STATUS } = require('./GoalLifecycle.cjs');
const { reportSpec, safeReportFile } = require('./DiscordComparisonReport.cjs');
const architecture = require('./DiscordArchitectureResearch.cjs');

const DEFAULT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'goal',
  'task', 'soma', 'system', 'review', 'analyze', 'improve'
]);

function normalizeText(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function overlapScore(a = '', b = '') {
  const left = new Set(normalizeText(a).filter(w => !DEFAULT_STOPWORDS.has(w)));
  const right = new Set(normalizeText(b).filter(w => !DEFAULT_STOPWORDS.has(w)));
  if (!left.size || !right.size) return 0;
  let hits = 0;
  for (const word of left) if (right.has(word)) hits++;
  return hits / Math.min(left.size, right.size);
}

function buildQualityReport(goalData = {}, existingGoals = []) {
  const issues = [];
  const warnings = [];
  const contract = normalizeGoalContract(goalData);
  const title = String(goalData.title || '').trim();
  const description = String(goalData.description || '').trim();
  const category = String(goalData.category || '').trim();
  const successCriteria = Array.isArray(goalData.successCriteria)
    ? goalData.successCriteria.filter(Boolean)
    : Array.isArray(goalData.metadata?.successCriteria)
      ? goalData.metadata.successCriteria.filter(Boolean)
      : contract.successCriteria;
  const verification = goalData.verification || goalData.metadata?.verification || contract.verification;

  if (!title) issues.push('Missing title');
  if (!category) issues.push('Missing category');
  if (title && title.length < 12) warnings.push('Title is very short');
  if (!description || description.length < 40) warnings.push('Description should explain why the goal matters');
  if (!successCriteria.length) warnings.push('No success criteria provided');
  if (!verification) warnings.push('No verification method provided');

  const duplicate = existingGoals.find(g => {
    // Use the shared lifecycle rather than a second, incomplete terminal list.
    // Abandoned experiments are history, not active execution reservations.
    if (!g || isTerminal(g.status) || [STATUS.BROKEN, STATUS.DEFERRED, 'cancelled'].includes(normalizeStatus(g.status))) return false;
    return overlapScore(`${title} ${description}`, `${g.title || ''} ${g.description || ''}`) >= 0.62;
  });
  if (duplicate) issues.push(`Likely duplicate of active goal "${duplicate.title}"`);

  const score = Math.max(0, Math.min(100, 100 - issues.length * 35 - warnings.length * 10));
  return {
    approved: issues.length === 0,
    score,
    issues,
    warnings,
    duplicateGoalId: duplicate?.id || null,
    successCriteria,
    verification,
    contract
  };
}

function safeResolve(repoRoot, target) {
  const resolved = path.resolve(repoRoot, target || '');
  const relative = path.relative(path.resolve(repoRoot), resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Path outside workspace: ${target}`);
  if (fs.existsSync(resolved)) {
    const realRelative = path.relative(fs.realpathSync(repoRoot), fs.realpathSync(resolved));
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw new Error(`Evidence link outside workspace: ${target}`);
  }
  return resolved;
}

function normalizeContractPath(value = '') {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

function canonicalContractPath(repoRoot, value) {
  let resolved = path.resolve(repoRoot, normalizeContractPath(value).replace(/\/\*+$/, ''));
  const suffix = [];
  while (!fs.existsSync(resolved) && path.dirname(resolved) !== resolved) {
    suffix.unshift(path.basename(resolved));
    resolved = path.dirname(resolved);
  }
  // Resolve existing parent links too, so a symlink inside a permitted folder
  // cannot disguise a receipt for an outside write.
  const canonical = path.join(fs.realpathSync(resolved), ...suffix);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function contractPathAllows(candidate, allowed = [], repoRoot = process.cwd()) {
  if (!candidate) return true;
  let value;
  try { value = canonicalContractPath(repoRoot, candidate); } catch { return false; }
  return allowed.some(item => {
    if (!item) return false;
    try {
      const scope = canonicalContractPath(repoRoot, item);
      const relative = path.relative(scope, value);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    } catch { return false; }
  });
}

function runCommand(command, repoRoot) {
  const [shell, shellFlag] = process.platform === 'win32' ? ['cmd.exe', '/c'] : ['/bin/sh', '-c'];
  const windows = process.platform === 'win32';
  const args = windows ? ['/d', '/s', '/c', `"${command}"`] : [shellFlag, command];
  const { NODE_TEST_CONTEXT: inheritedTestContext, ...verificationEnv } = process.env;
  try {
    const output = execFileSync(shell, args, {
      cwd: repoRoot,
      timeout: 120000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: windows,
      env: verificationEnv,
      encoding: 'utf8'
    });
    return { command, passed: true, exitCode: 0, output: String(output || '').slice(-2000) };
  } catch (error) {
    return {
      command,
      passed: false,
      exitCode: Number.isInteger(error.status) ? error.status : null,
      output: String((error.stdout || '') + (error.stderr || '') || error.message).slice(-2000)
    };
  }
}

function recordVerifiedAssessment(goal, result, assessment, options) {
  const identity = binding(goal, result);
  if (options.initialBinding && digest(identity) !== digest(options.initialBinding)) return null;
  const physical = assessment.checks.filter(check => check.independentlyObserved === true);
  if (!identity.goalId || executionProblem(result) || assessment.passed !== true ||
      assessment.poseidon?.state !== 'TRUE' || !physical.length ||
      assessment.checks.some(check => check.passed !== true) ||
      result.verification || result.successCriteria) return null;
  if (assessment.checks.some(check => check.type === 'executable_proof') &&
      !physical.some(check => check.type === 'command' && check.passed === true)) return null;
  const repoRoot = fs.realpathSync(options.repoRoot || process.cwd());
  const snapshots = physical.filter(check => check.file).map(check => {
    const current = fileSnapshot(repoRoot, check.file);
    if (!check.snapshot || current.file !== check.snapshot.file || current.sha256 !== check.snapshot.sha256) {
      throw new Error('Physical evidence changed during verification');
    }
    return current;
  });
  const proofHash = digest({ checks: assessment.checks, snapshots });
  const ledger = new LearningEvidenceLedger({ root: repoRoot, learningDir: options.learningDir || process.env.SOMA_LEARNING_DIR });
  return ledger._withDb(true, db => db.transaction(() => {
    const existing = db.prepare(`SELECT payload FROM verifications WHERE
      goal_id = ? AND execution_id = ? AND input_hash = ? AND proof_hash = ?`)
      .get(identity.goalId, identity.executionId, identity.inputHash, proofHash);
    if (existing) return JSON.parse(existing.payload);
    const receipt = {
      ...assessment, ...identity, id: `verification_${randomUUID()}`,
      authority: 'goal-quality-gate-v2', snapshots, repoRoot,
      proofHash, issuedAt: new Date().toISOString()
    };
    receipt.receiptId = receipt.id;
    db.prepare('INSERT INTO verifications VALUES (?, ?, ?, ?, ?, ?)').run(
      receipt.id, identity.goalId, identity.executionId, identity.inputHash,
      proofHash, JSON.stringify(receipt));
    return receipt;
  }).immediate());
}

async function verifyGoal(goal = {}, result = {}, options = {}) {
  const initialBinding = binding(goal, result);
  const repoRoot = options.repoRoot || process.cwd();
  const metadata = goal.metadata || {};
  const contract = metadata.goalContract || normalizeGoalContract(goal);
  const verification = result.verification || metadata.verification || goal.verification || contract.verification || null;
  const evidence = result.evidence || metadata.evidence || {};
  const scopedEvidence = evidence.completionEvidence && evidence.completionEvidence.goalId === goal.id
    ? evidence.completionEvidence
    : null;
  const checks = [];
  const preflight = compileEvidencePreflight(goal);
  const strictContract = preflight.strict === true;
  if (metadata.discordComparisonReport) {
    let passed = false;
    let output = 'Missing or mismatched current-revision tool evidence';
    let snapshot = null;
    let reportFile = null;
    try {
      const spec = reportSpec(goal);
      const check = scopedEvidence?.checks?.find(item => item.type === 'comparison_readback' && item.passed === true && item.path === spec.file && item.receiptId);
      if (scopedEvidence?.passed === true && scopedEvidence.conversationRevision === spec.revision && check
          && evidence.toolsUsed?.includes('write_file') && evidence.toolsUsed?.includes('read_file')) {
        const file = safeReportFile(repoRoot, spec.file);
        const bytes = fs.readFileSync(file);
        snapshot = fileSnapshot(repoRoot, spec.file);
        reportFile = spec.file;
        passed = bytes.toString('utf8') === spec.content && snapshot.sha256 === createHash('sha256').update(bytes).digest('hex');
        output = passed ? 'Exact current-revision report independently verified' : 'The report bytes do not match the saved inputs and revision';
      }
    } catch (error) { output = error.message; }
    checks.push({ type: 'contains', label: 'Exact current-revision report', file: reportFile, snapshot, independentlyObserved: true, passed, output });
  }
  if (metadata.domain === 'soma_architecture') {
    let passed = false;
    let output = 'Missing goal-bound source or readback receipts';
    let snapshot = null;
    let file = null;
    try {
      const receipts = scopedEvidence?.checks?.filter(item => item.type === 'primary_source');
      const spec = architecture.reportSpec(goal, receipts);
      const readback = scopedEvidence?.checks?.find(item => item.type === 'architecture_report_readback' && item.tool === 'read_file'
        && item.passed === true && item.path === spec.file && item.sha256 === spec.sha256 && item.receiptId);
      if (scopedEvidence?.passed === true && readback && architecture.TOOLS.every(tool => evidence.toolsUsed?.includes(tool))) {
        file = spec.file;
        safeReportFile(repoRoot, file);
        snapshot = fileSnapshot(repoRoot, file);
        passed = snapshot.sha256 === spec.sha256;
        output = passed ? 'Three source receipts and exact saved comparison independently checked' : 'Saved comparison differs from the sourced report';
      }
    } catch (error) { output = error.message; }
    checks.push({ type: 'contains', label: 'Sourced architecture report', file, snapshot, independentlyObserved: true, passed, output });
  }

  const criteria = result.successCriteria || metadata.successCriteria || goal.successCriteria || contract.successCriteria || [];
  for (let index = 0; index < criteria.length; index++) {
    const criterion = criteria[index];
    const scopedCriterion = scopedEvidence?.criterionCoverage?.[index];
    const hasExplicitEvidence = Boolean(evidence[String(criterion)]);
    const hasCompletionText = Boolean(result.summary || result.result || result.output || result.message);
    const hasStopReason = Boolean(result.stopReason || result.reason);
    checks.push({
      type: 'success_criterion',
      label: String(criterion),
      passed: Boolean(
        result.force ||
        scopedCriterion?.passed === true ||
        (!scopedEvidence && (
          hasExplicitEvidence ||
          (!strictContract && hasCompletionText) ||
          (verification?.allowStopReason && hasStopReason)
        ))
      ),
      receiptIds: scopedCriterion?.requirements?.flatMap(item => item.receiptIds || []) || []
    });
  }

  if (strictContract) {
    const allowedTools = Array.isArray(preflight.allowedTools) ? preflight.allowedTools.filter(Boolean) : [];
    const allowedWritePaths = Array.isArray(preflight.allowedWritePaths) ? preflight.allowedWritePaths.filter(Boolean) : [];
    const expectedArtifacts = Array.isArray(preflight.filesExist) ? preflight.filesExist.filter(Boolean) : [];
    checks.push({
      type: 'delegation_contract',
      label: contract.kind === 'child' ? 'Strict child-goal execution contract' : 'Strict autonomous execution contract',
      passed: Boolean(
        (contract.kind !== 'child' || contract.parentGoalId) &&
        criteria.length &&
        allowedTools.length &&
        allowedWritePaths.length &&
        expectedArtifacts.length &&
        preflight.maxSteps
      ),
      output: contract.kind === 'child'
        ? 'Child goals require parent identity, criteria, allowed tools/write paths, expected artifacts, and a step budget'
        : 'Strict autonomous goals require criteria, allowed tools/write paths, expected artifacts, and a step budget'
    });

    const toolsUsed = Array.isArray(evidence.toolsUsed)
      ? evidence.toolsUsed
      : Array.isArray(result.toolsUsed)
        ? result.toolsUsed
        : [];
    const disallowedTools = toolsUsed.filter(tool => !allowedTools.includes(tool));
    checks.push({
      type: 'delegation_tool_scope',
      label: 'Delegated tool scope',
      passed: disallowedTools.length === 0,
      output: disallowedTools.length ? `Disallowed tools used: ${disallowedTools.join(', ')}` : 'All observed tools were contracted'
    });

    const mutationTools = new Set([
      'write_file', 'workspace_write', 'workspace_mkdir', 'workspace_move',
      'workspace_trash', 'modify_code', 'pulse_stage_code', 'architecture_reorg_apply'
    ]);
    const touchedPaths = (scopedEvidence?.checks || [])
      .filter(item => mutationTools.has(item?.tool))
      .map(item => item.path)
      .filter(Boolean);
    const directPaths = [
      result.path, result.file, result.filepath,
      evidence.path, evidence.file, evidence.filepath
    ].filter(Boolean);
    const disallowedPaths = [...new Set([...touchedPaths, ...directPaths])]
      .filter(item => !contractPathAllows(item, allowedWritePaths, repoRoot));
    checks.push({
      type: 'delegation_path_scope',
      label: 'Delegated write-path scope',
      passed: disallowedPaths.length === 0,
      output: disallowedPaths.length ? `Writes outside contract: ${disallowedPaths.join(', ')}` : 'All observed writes were contracted'
    });

    const iterations = Number(result.iterations ?? evidence.iterations ?? 0);
    const withinSteps = !iterations || !preflight.maxSteps || iterations <= preflight.maxSteps;
    const withinDeadline = !preflight.deadlineAt || Date.now() <= preflight.deadlineAt;
    checks.push({
      type: 'execution_budget',
      label: 'Delegated execution budget',
      passed: withinSteps && withinDeadline,
      output: !withinSteps
        ? `Step budget exceeded: ${iterations}/${preflight.maxSteps}`
        : !withinDeadline
          ? `Contract deadline expired at ${new Date(preflight.deadlineAt).toISOString()}`
          : 'Execution remained inside contracted budget'
    });

    const failedExecutionFacts = (scopedEvidence?.checks || []).filter(item =>
      ['tests', 'syntax', 'delegation_artifact', 'sandbox_stage', 'code_modification', 'architecture_reorganization'].includes(item?.type) &&
      item.passed === false);
    checks.push({
      type: 'blocking_execution_receipts',
      label: 'No failed required execution receipts',
      passed: failedExecutionFacts.length === 0,
      output: failedExecutionFacts.length
        ? `Failed receipts: ${failedExecutionFacts.map(item => `${item.type}:${item.tool || 'unknown'}`).join(', ')}`
        : 'No failed test, syntax, code-change, stage, or delegation receipts'
    });
  }

  const requiredEvidence = verification?.evidenceRequired || metadata.evidenceRequired || contract.evidenceRequired || [];
  for (const key of requiredEvidence) {
    const value = result[key] ?? evidence[key] ?? metadata[key];
    const scopedPassed = scopedEvidence?.requiredChecks?.find(check => check.key === key)?.passed === true;
    const passed = Boolean(
      result.force ||
      scopedPassed ||
      value ||
      (key === 'summary' && (result.summary || result.result || result.output || result.message)) ||
      (verification?.allowStopReason && (result.stopReason || result.reason))
    );
    checks.push({
      type: 'evidence_required',
      label: String(key),
      passed,
      output: passed ? 'Evidence present' : `Missing required evidence: ${key}`
    });
  }

  const artifactValue = result.artifact || evidence.artifact || result.file || result.filepath || result.path || evidence.file || evidence.filepath || evidence.path;
  if (['code', 'research'].includes(preflight.profile) && artifactValue) {
    let artifactPath = null;
    let artifactContent = '';
    try {
      artifactPath = safeResolve(repoRoot, artifactValue);
      const bytes = fs.readFileSync(artifactPath);
      artifactContent = bytes.toString('utf8');
      const snapshot = fileSnapshot(repoRoot, artifactValue);
      if (snapshot.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new Error('Artifact changed during readback');
      checks.push({ type: 'artifact_readback', file: artifactValue, snapshot, independentlyObserved: true, passed: artifactContent.trim().length > 0, output: 'Artifact exists and is non-empty' });
    } catch (error) {
      checks.push({ type: 'artifact_readback', file: artifactValue, passed: false, output: error.message });
    }
    if (preflight.profile === 'research') {
      const sources = Array.isArray(result.sources) ? result.sources :
        Array.isArray(evidence.sources) ? evidence.sources :
        Array.isArray(goal?.metadata?.sources) ? goal.metadata.sources :
        Array.isArray(goal?.metadata?.research?.sources) ? goal.metadata.research.sources :
        Array.isArray(goal?.metadata?.researchPlan?.sources) ? goal.metadata.researchPlan.sources :
        Array.isArray(goal?.metadata?.benchmarkTests) ? goal.metadata.benchmarkTests :
        Array.isArray(goal?.metadata?.testFiles) ? goal.metadata.testFiles : [];
      const sourceCount = sources.length + (artifactContent.match(/https?:\/\/\S+/g) || []).length;
      checks.push({ type: 'source_trail', label: 'Research source trail', passed: sourceCount > 0, output: `${sourceCount} source reference(s)` });
    }
  }

  if (preflight.profile === 'memory') {
    const memoryReceipt = scopedEvidence?.checks?.some(check => check?.passed && /memory|recall|receipt/i.test(`${check.type || ''} ${check.tool || ''}`)) ||
      checks.some(check => check.passed && /memory|receipt/i.test(`${check.type || ''} ${check.label || ''}`)) ||
      Boolean(result.receipt || evidence.receipt);
    checks.push({ type: 'memory_receipt', label: 'Memory write/readback receipt', passed: memoryReceipt, output: memoryReceipt ? 'Memory receipt present' : 'Missing memory write and retrieval evidence' });
  }

  if (verification?.commands && Array.isArray(verification.commands)) {
    for (const command of verification.commands) checks.push({ type: 'command', independentlyObserved: true, ...runCommand(command, repoRoot) });
  }

  if (verification?.filesExist && Array.isArray(verification.filesExist)) {
    for (const file of verification.filesExist) {
      let passed = false;
      let output = '';
      let snapshot = null;
      try {
        passed = fs.existsSync(safeResolve(repoRoot, file));
        if (passed) snapshot = fileSnapshot(repoRoot, file);
      } catch (error) {
        passed = false;
        output = error.message;
      }
      checks.push({ type: 'file_exists', file, snapshot, independentlyObserved: true, passed, output });
    }
  }

  if (verification?.contains && Array.isArray(verification.contains)) {
    for (const item of verification.contains) {
      const file = item.file;
      const text = item.text;
      let passed = false;
      let output = '';
      let snapshot = null;
      try {
        const bytes = fs.readFileSync(safeResolve(repoRoot, file));
        const content = bytes.toString('utf8');
        snapshot = fileSnapshot(repoRoot, file);
        if (snapshot.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new Error('Evidence changed during readback');
        passed = content.includes(text);
      } catch (error) {
        output = error.message;
      }
      checks.push({ type: 'contains', file, text, snapshot, independentlyObserved: true, passed, output });
    }
  }

  const toolsUsed = Array.isArray(evidence.toolsUsed) ? evidence.toolsUsed : Array.isArray(result.toolsUsed) ? result.toolsUsed : [];
  const writtenPath = result.file || result.filepath || result.path || evidence.file || evidence.filepath || evidence.path || '';
  const codeTouched = Boolean(
    result.codeTouched === true ||
    evidence.codeTouched === true ||
    toolsUsed.some(tool => ['modify_code', 'pulse_stage_code'].includes(tool)) ||
    (toolsUsed.includes('write_file') && /\.(?:js|cjs|mjs|ts)$/i.test(String(writtenPath)))
  );
  const requiresExecutableProof = Boolean(preflight.requiresExecutableProof || verification?.requiresExecutableProof || metadata.requiresExecutableProof || codeTouched);
  if (requiresExecutableProof) {
    const commandPassed = checks.some(check => check.type === 'command' && check.passed);
    const syntaxPassed = Boolean(result.verifySyntax || evidence.verifySyntax || checks.some(check => check.type === 'syntax' && check.passed));
    const testsPassed = Boolean(result.runTests || evidence.runTests || evidence.shellVerification || commandPassed);
    const fullCodeProofRequired = Boolean(
      verification?.requiresCodeChange ||
      metadata.requiresCodeChange ||
      contract.requiresCodeChange
    );
    const executablePassed = fullCodeProofRequired
      ? testsPassed && syntaxPassed
      : testsPassed || (verification?.allowSyntaxOnly && syntaxPassed);
    checks.push({
      type: 'executable_proof',
      label: 'Executable verification proof',
      passed: Boolean(result.force || executablePassed),
      output: executablePassed
        ? fullCodeProofRequired ? 'Passing tests and syntax/build proof present' : 'Executable proof present'
        : fullCodeProofRequired
          ? 'Missing executable proof: implementation missions require both passing tests and syntax/build verification'
          : 'Missing executable proof: run tests, build, syntax check plus explicit allowed syntax-only verification, or configured verification command'
    });
  }

  const requiresCodeChange = Boolean(
    verification?.requiresCodeChange ||
    metadata.requiresCodeChange ||
    contract.requiresCodeChange
  );
  if (requiresCodeChange) {
    const changeReceipts = (scopedEvidence?.checks || []).filter(item =>
      ['code_modification', 'sandbox_stage', 'architecture_reorganization'].includes(item?.type) &&
      item.passed === true);
    checks.push({
      type: 'code_change_proof',
      label: 'Governed source-code change proof',
      passed: Boolean(result.force || changeReceipts.length > 0),
      receiptIds: changeReceipts.map(item => item.receiptId).filter(Boolean),
      output: changeReceipts.length
        ? `${changeReceipts.length} governed source change receipt(s)`
        : 'Missing governed code modification, sandbox stage, or architecture reorganization receipt'
    });
  }

  if (!checks.length) {
    const hasEvidence = Boolean(result.result || result.summary || result.completedBy || result.force);
    checks.push({
      type: 'evidence',
      label: 'Completion evidence supplied',
      passed: hasEvidence,
      output: hasEvidence ? 'Result/evidence present' : 'No verifier or evidence supplied'
    });
  }

  const passed = checks.every(check => check.passed);
  
  // ----------------------------------------------------
  // POSEIDON PROTOCOL VERIFICATION
  // ----------------------------------------------------
  let poseidonVerdict = null;
  let poseidonError = null;
  
  if (!result.force) {
    try {
        const { Poseidon } = await import('./Poseidon.js');
        const poseidon = new Poseidon();
        
        const claim = `Goal Completed: ${goal.title}`;
        
        // A true falsification test must be a physical verification, not just text or success criteria assertions
        const validPhysicalTestTypes = ['command', 'file_exists', 'contains', 'syntax', 'executable_proof', 'artifact_readback'];
        const physicalChecks = checks.filter(c => c.passed && validPhysicalTestTypes.includes(c.type));
        
        const falsificationTest = physicalChecks.length > 0 
            ? `Physical checks passed: ${physicalChecks.map(c => c.type).join(', ')}` 
            : null;
            
        poseidonVerdict = await poseidon.verify(claim, {
            falsificationTest: falsificationTest,
            testResult: passed
        });
        
        if (poseidonVerdict) {
            checks.push({
                type: 'poseidon_protocol',
                label: 'Poseidon Ternary Certification',
                passed: poseidonVerdict.state === 'TRUE',
                output: poseidonVerdict.reason
            });
        }
    } catch (e) {
        poseidonError = e;
        console.error("Poseidon Verification Error:", e);
    }
  }

  if (strictContract && !result.force && (!poseidonVerdict || poseidonError)) {
    checks.push({
      type: 'poseidon_protocol',
      label: 'Poseidon Ternary Certification',
      passed: false,
      output: poseidonError?.message || 'Poseidon returned no verdict for a fail-closed child goal'
    });
  }

  const finalPassed = checks.every(check => check.passed) &&
    (!poseidonVerdict || poseidonVerdict.state === 'TRUE') &&
    (!strictContract || result.force || Boolean(poseidonVerdict && !poseidonError));

  const assessment = {
    passed: finalPassed,
    checkedAt: Date.now(),
    checks,
    score: checks.length ? Math.round((checks.filter(c => c.passed).length / checks.length) * 100) : 0,
    poseidon: poseidonVerdict
  };
  // Completion acknowledgement and eligibility for learning are distinct.
  // Never mint a receipt from force, summary text, or executor-supplied booleans.
  try {
    const receipt = recordVerifiedAssessment(goal, result, assessment, { ...options, repoRoot, initialBinding });
    if (receipt) return receipt;
    return { ...assessment, learningEligible: false };
  } catch (error) {
    return { ...assessment, learningEligible: false, learningError: error.message };
  }
}

module.exports = {
  buildQualityReport,
  verifyGoal,
  overlapScore
};
