// ════════════════════════════════════════════════════════════════════════════
// SteveRuntimeFloor.cjs — Pre-Execution Action Hard Floor for SOMA
// ════════════════════════════════════════════════════════════════════════════
// Non-bypassable deterministic regex/AST safety floor for autonomous shell execution.
// Intercepts dangerous, destructive, credential-leaking, or billing commands
// BEFORE they reach child_process.exec / execFile.
//
// Invariants adapted from claude-code-harness runtime action floor (SPEC invariant 6).
// ════════════════════════════════════════════════════════════════════════════

const path = require('path');

const CATEGORIES = {
  MONEY_BILLING: 'money-billing',
  SECRET_READ: 'secret-read',
  HISTORY_DESTRUCTION: 'history-destruction',
  GIT_BYPASS_FLAGS: 'git-bypass-flags',
  PROD_DEPLOY: 'prod-deploy',
  DESTRUCTIVE_DELETE: 'destructive-delete',
  WORKTREE_ESCAPE: 'worktree-escape'
};

const MONEY_BILLING_PATTERNS = [
  { pattern: 'stripe', regex: /\bstripe\s+/i },
  { pattern: 'paypal', regex: /\bpaypal\b/i },
  { pattern: 'aws ce', regex: /\baws\s+ce\s+/i },
  { pattern: 'gcloud billing', regex: /\bgcloud\s+billing\b/i }
];

const SECRET_FILES = /\.(?:env|pem|key)$|id_rsa|\b(?:credentials|secrets?)\b/i;
const SECRET_READ_VERBS = /\b(?:cat|less|head|tail|grep|cp|more|sed)\s+/i;

const HISTORY_DESTRUCTION_PATTERNS = [
  { pattern: 'git push --force', regex: /\bgit\s+push\b.*(?:--force|-f\b)/i },
  { pattern: 'git reset --hard', regex: /\bgit\s+reset\s+--hard\b/i }
];

const GIT_BYPASS_PATTERNS = [
  { pattern: '--no-verify', regex: /(?:^|\s)--no-verify(?:\s|$)/i },
  { pattern: '--no-gpg-sign', regex: /(?:^|\s)--no-gpg-sign(?:\s|$)/i }
];

const PROD_DEPLOY_PATTERNS = [
  { pattern: 'npm publish', regex: /\bnpm\s+publish\b/i },
  { pattern: 'vercel --prod', regex: /\bvercel\b.*--prod\b/i },
  { pattern: 'kubectl apply', regex: /\bkubectl\s+apply\b/i },
  { pattern: 'terraform apply', regex: /\bterraform\s+apply\b/i }
];

const DESTRUCTIVE_DELETE_PATTERNS = [
  { pattern: 'rm -rf /', regex: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+[\/\\]/i },
  { pattern: 'rm -rf ~', regex: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+~/i },
  { pattern: 'rm -rf *', regex: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\*/i },
  { pattern: 'rm -rf ..', regex: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\.\./i },
  { pattern: 'format command', regex: /\b(?:format|mkfs|dd\s+if=)\b/i }
];

/**
 * Validates a proposed command against the Runtime Action Hard Floor.
 * @param {string} rawCommand - The shell command line to execute.
 * @param {string} [worktreeRoot] - The project root path (defaults to process.cwd()).
 * @returns {{ allowed: boolean, category?: string, pattern?: string, reason?: string }}
 */
function checkCommandFloor(rawCommand, worktreeRoot = process.cwd()) {
  if (!rawCommand || typeof rawCommand !== 'string') {
    return { allowed: true };
  }

  const cmd = rawCommand.trim();
  if (cmd === '') {
    return { allowed: true };
  }

  // 1. Money & Billing check
  for (const { pattern, regex } of MONEY_BILLING_PATTERNS) {
    if (regex.test(cmd)) {
      return {
        allowed: false,
        category: CATEGORIES.MONEY_BILLING,
        pattern,
        reason: `Billing and financial commands are blocked by runtime floor: ${pattern}`
      };
    }
  }

  // 2. Secret file read check (prevent exfiltration of credentials into LLM contexts)
  if (SECRET_FILES.test(cmd) && SECRET_READ_VERBS.test(cmd)) {
    return {
      allowed: false,
      category: CATEGORIES.SECRET_READ,
      pattern: 'secret-read',
      reason: `Inspecting credential or secret files is blocked by runtime floor.`
    };
  }

  // 3. History destruction check
  for (const { pattern, regex } of HISTORY_DESTRUCTION_PATTERNS) {
    if (regex.test(cmd)) {
      return {
        allowed: false,
        category: CATEGORIES.HISTORY_DESTRUCTION,
        pattern,
        reason: `History-destroying git operations are strictly forbidden: ${pattern}`
      };
    }
  }

  // 4. Git hook / verification bypass flags
  for (const { pattern, regex } of GIT_BYPASS_PATTERNS) {
    if (regex.test(cmd)) {
      return {
        allowed: false,
        category: CATEGORIES.GIT_BYPASS_FLAGS,
        pattern,
        reason: `Bypassing verification hooks (${pattern}) is strictly forbidden.`
      };
    }
  }

  // 5. Production deploy check
  for (const { pattern, regex } of PROD_DEPLOY_PATTERNS) {
    if (regex.test(cmd)) {
      return {
        allowed: false,
        category: CATEGORIES.PROD_DEPLOY,
        pattern,
        reason: `Direct production deployments must be performed manually by the operator: ${pattern}`
      };
    }
  }

  // 6. Destructive deletion check
  for (const { pattern, regex } of DESTRUCTIVE_DELETE_PATTERNS) {
    if (regex.test(cmd)) {
      return {
        allowed: false,
        category: CATEGORIES.DESTRUCTIVE_DELETE,
        pattern,
        reason: `Unbounded destructive deletions are blocked by runtime floor: ${pattern}`
      };
    }
  }

  // 7. Worktree escape check (e.g. `cd .. && rm` or path traversal outside project)
  if (/\bcd\s+\.\.\s*(&&|;)/i.test(cmd)) {
    return {
      allowed: false,
      category: CATEGORIES.WORKTREE_ESCAPE,
      pattern: 'cd ..',
      reason: `Traversing outside the repository root is blocked by runtime floor.`
    };
  }

  return { allowed: true };
}

module.exports = {
  CATEGORIES,
  checkCommandFloor
};
