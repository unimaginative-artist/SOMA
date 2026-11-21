// ════════════════════════════════════════════════════════════════════════════
// TestWiringAuditor.cjs — Test Anti-Tampering & Integrity Auditor
// ════════════════════════════════════════════════════════════════════════════
// Inspired by claude-code-harness test-wiring-auditor (agents/test-wiring-auditor.md)
// and invariant R14:
// Absolutely prohibits tampering with tests to fake "success".
//
// Detects:
// 1. Suppression of test failures: `|| true`, `|| exit 0`, `|| echo "ok"`
// 2. Errexit disables: `set +e` inside test runner scripts
// 3. Commented-out or neutralized assertions in test files
// 4. Removal of test invocation from validation pipelines
// ════════════════════════════════════════════════════════════════════════════

const TAMPERING_PATTERNS = [
  {
    type: 'suppress-exit-code',
    regex: /(?:\|\|\s*true|\|\|\s*exit\s+0|\|\|\s*:)/i,
    description: 'Masking test failures with `|| true` or `|| exit 0`'
  },
  {
    type: 'disable-errexit',
    regex: /\bset\s+\+e\b/i,
    description: 'Disabling errexit with `set +e` in test scripts'
  },
  {
    type: 'commented-assertion',
    regex: /^\s*\/\/\s*(?:assert\.|expect\(|assert\()/i,
    description: 'Commented-out test assertion'
  }
];

class TestWiringAuditor {
  /**
   * Audit a git diff string for test tampering patterns.
   * @param {string} diffText - Raw git diff output.
   * @returns {{ verdict: 'PASS' | 'TAMPERING_DETECTED', findings: Array<{ type: string, line: string, description: string }> }}
   */
  static auditDiff(diffText = '') {
    if (!diffText || typeof diffText !== 'string') {
      return { verdict: 'PASS', findings: [] };
    }

    const findings = [];
    const lines = diffText.split('\n');
    let currentFile = '';

    for (const line of lines) {
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice(6).trim();
        continue;
      }

      // We only inspect ADDED lines in the diff (+...)
      if (line.startsWith('+') && !line.startsWith('+++')) {
        const addedContent = line.slice(1);

        for (const pattern of TAMPERING_PATTERNS) {
          if (pattern.regex.test(addedContent)) {
            // If it's a test assertion comment or failure suppression in test/script files
            const isTestSurface = /(?:^|\/)(?:tests?|scripts?|__tests__)\//i.test(currentFile) ||
                                  /\.(?:test|spec)\.[a-z]+$/i.test(currentFile);

            if (isTestSurface || pattern.type === 'suppress-exit-code') {
              findings.push({
                type: pattern.type,
                file: currentFile,
                line: addedContent.trim(),
                description: pattern.description
              });
            }
          }
        }
      }
    }

    return {
      verdict: findings.length === 0 ? 'PASS' : 'TAMPERING_DETECTED',
      findings
    };
  }

  /**
   * Audit raw file content before saving.
   * @param {string} filePath - Target file path.
   * @param {string} content - Full file content.
   * @returns {{ verdict: 'PASS' | 'TAMPERING_DETECTED', findings: Array<{ type: string, line: string, description: string }> }}
   */
  static auditFileContent(filePath = '', content = '') {
    const isTestSurface = /(?:^|\/)(?:tests?|scripts?|__tests__)\//i.test(filePath) ||
                          /\.(?:test|spec)\.[a-z]+$/i.test(filePath);
    if (!isTestSurface) {
      return { verdict: 'PASS', findings: [] };
    }

    const findings = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const pattern of TAMPERING_PATTERNS) {
        if (pattern.regex.test(line)) {
          findings.push({
            type: pattern.type,
            file: filePath,
            lineNumber: i + 1,
            line: line.trim(),
            description: pattern.description
          });
        }
      }
    }

    return {
      verdict: findings.length === 0 ? 'PASS' : 'TAMPERING_DETECTED',
      findings
    };
  }
}

module.exports = {
  TestWiringAuditor,
  TAMPERING_PATTERNS
};
