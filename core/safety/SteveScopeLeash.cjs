// ════════════════════════════════════════════════════════════════════════════
// SteveScopeLeash.cjs — In-Run Scope Leasher for SOMA
// ════════════════════════════════════════════════════════════════════════════
// Auto-infers declared file scope from task descriptions and briefs,
// verifies write targets against the inferred scope to prevent uncontrolled
// multi-file repository drift, and detects promised-but-dropped scope.
//
// Invariants adapted from claude-code-harness scopeleash (SPEC invariant 6).
// ════════════════════════════════════════════════════════════════════════════

const path = require('path');

// Repository top-level directories under which declared file paths may start
const KNOWN_TOP_DIRS = 'arbiters|core|server|src|scripts|tests|frontend|data|config|templates';

// Regex to capture repo-relative file paths like `arbiters/SteveArbiter.cjs` or `server/routes/socialRoutes.js`
const PATH_TOKEN_RE = new RegExp(
  `(?:^|[^A-Za-z0-9._/-])((?:${KNOWN_TOP_DIRS})/[A-Za-z0-9._/-]*\\.[A-Za-z0-9]+)`,
  'gi'
);

/**
 * Normalizes a file path to slash form, trimming whitespace and leading ./
 */
function normalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  let cleaned = p.trim().replace(/\\/g, '/');
  cleaned = cleaned.replace(/^\.\//, '');
  cleaned = path.posix.normalize(cleaned);
  return cleaned;
}

/**
 * Makes a path relative to worktreeRoot and normalizes it.
 */
function relToRoot(targetPath, worktreeRoot = process.cwd()) {
  if (!targetPath) return '';
  let normalizedTarget = normalizePath(targetPath);
  let normalizedRoot = normalizePath(worktreeRoot);

  if (path.isAbsolute(targetPath)) {
    const rel = path.relative(worktreeRoot, targetPath);
    return normalizePath(rel);
  }

  if (normalizedRoot && normalizedTarget.startsWith(normalizedRoot + '/')) {
    return normalizedTarget.slice(normalizedRoot.length + 1);
  }

  return normalizedTarget;
}

/**
 * Auto-infers declared file scope from task description and optional context without manual configuration.
 * @param {string} taskText - Description or plan text.
 * @param {string[]|string} [explicitTargets] - Optional explicit files passed in.
 * @returns {string[]} Array of normalized relative file paths.
 */
function inferScopeFromTask(taskText = '', explicitTargets = []) {
  const seen = new Set();

  // 1. Process explicit targets if provided
  const targets = Array.isArray(explicitTargets) ? explicitTargets : [explicitTargets];
  for (const t of targets) {
    const norm = normalizePath(t);
    if (norm) seen.add(norm);
  }

  // 2. Mine path tokens from task text
  if (taskText && typeof taskText === 'string') {
    const matches = taskText.matchAll(PATH_TOKEN_RE);
    for (const match of matches) {
      const norm = normalizePath(match[1]);
      if (norm) seen.add(norm);
    }
  }

  const result = Array.from(seen);
  result.sort();
  return result;
}

/**
 * Checks whether targetPath is within the declared scope.
 * If scope is null or empty, returns allowed: true (unleashed / unscoped general task).
 * If scope contains entries, targetPath must match an entry or be within an entry directory.
 * @param {string} targetPath - Proposed file path to write or edit.
 * @param {string[]} scope - Inferred allowed scope.
 * @param {string} [worktreeRoot] - Root path.
 * @returns {{ allowed: boolean, target: string, scope?: string[], reason?: string }}
 */
function checkWriteScope(targetPath, scope = [], worktreeRoot = process.cwd()) {
  const target = relToRoot(targetPath, worktreeRoot);
  if (!target) {
    return { allowed: false, target, reason: 'Invalid or empty target path' };
  }

  // Unscoped task: permissive mode
  if (!Array.isArray(scope) || scope.length === 0) {
    return { allowed: true, target };
  }

  const targetLower = target.toLowerCase();

  for (const entry of scope) {
    const e = normalizePath(entry).toLowerCase();
    if (!e) continue;

    // Direct file match
    const cleanEntry = e.replace(/\/+$/, '');
    if (targetLower === cleanEntry) {
      return { allowed: true, target };
    }

    // Directory match (target is within entry directory)
    if (targetLower.startsWith(cleanEntry + '/')) {
      return { allowed: true, target };
    }
  }

  return {
    allowed: false,
    target,
    scope,
    reason: `Target file "${target}" is out of declared task scope [${scope.join(', ')}]`
  };
}

/**
 * Detects declared scope entries that were never touched (dropped work).
 * @param {string[]} scope - Declared scope.
 * @param {string[]} touched - Array of touched file paths.
 * @returns {string[]} List of dropped files.
 */
function auditDroppedScope(scope = [], touched = []) {
  if (!Array.isArray(scope) || scope.length === 0) return [];
  const touchedSet = new Set(touched.map(t => normalizePath(t).toLowerCase()));
  const dropped = [];

  for (const s of scope) {
    const norm = normalizePath(s);
    if (!norm) continue;
    if (!touchedSet.has(norm.toLowerCase())) {
      dropped.push(norm);
    }
  }

  dropped.sort();
  return dropped;
}

module.exports = {
  normalizePath,
  relToRoot,
  inferScopeFromTask,
  checkWriteScope,
  auditDroppedScope
};
