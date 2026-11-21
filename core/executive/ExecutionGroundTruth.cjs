/**
 * ExecutionGroundTruth.cjs
 * 
 * Multi-Factor Ground-Truth Engine for SOMA.
 * Evaluates whether an agent action/plan succeeded in the real world
 * based on empirical indicators rather than naive string matching.
 */

class ExecutionGroundTruth {
  /**
   * Evaluate execution outcome across 4 physical and behavioral dimensions.
   * 
   * @param {Object} params
   * @param {Array} params.executionLogs - Output lines / results from shell or tool executions
   * @param {Object} params.plan - The parsed plan containing requested actions and tool calls
   * @param {Object} [params.userNextTurn] - Optional subsequent user turn for temporal hindsight
   * @param {Object} [params.nemesisVerdict] - Optional adversarial audit verdict
   * @returns {Object} Evaluation summary with boolean success, scalar score (-1.0 to 1.0), and factor breakdown
   */
  static evaluate({ executionLogs = [], plan = {}, userNextTurn = null, nemesisVerdict = null } = {}) {
    // 1. Process & Shell Determinism
    // Checks for non-zero exit codes and critical crash signatures
    const shellClean = executionLogs.every(log => {
      if (!log) return true;
      if (typeof log === 'object') {
        if (log.exitCode !== undefined && log.exitCode !== 0) return false;
        const text = String(log.output || log.result || log.error || '');
        return !/\b(FATAL|UNCAUGHT|TRACEBACK|SEGFAULT|EACCES|SYNTAXERROR|COMMAND_NOT_FOUND)\b/i.test(text);
      }
      if (typeof log === 'string') {
        // Distinguish actual errors from benign outputs like "NO_ERROR_FOUND" or "0 errors"
        if (/\[SHELL\s+".*?"\s+ERROR\]/i.test(log)) return false;
        if (/\[FILE WRITE ERROR/i.test(log)) return false;
        if (/\b(Traceback \(most recent call last\)|Fatal error|Segmentation fault)\b/i.test(log)) return false;
      }
      return true;
    });

    // 2. Plan Completeness
    // Verifies that actions and tool calls promised by the agent actually executed
    const plannedActions = Array.isArray(plan?.actions) ? plan.actions : [];
    const plannedTools = Array.isArray(plan?.toolCalls) ? plan.toolCalls : [];
    const totalPlanned = plannedActions.length + plannedTools.length;

    let planComplete = true;
    if (totalPlanned > 0) {
      planComplete = executionLogs.length >= totalPlanned &&
        executionLogs.every(l => l !== null && l !== undefined);
    }

    // 3. User Temporal Correction (Hindsight)
    // Detects whether the user's subsequent input was an explicit correction
    let userCorrected = false;
    if (userNextTurn && typeof userNextTurn.text === 'string') {
      userCorrected = /\b(no|wrong|don't|not that|revert|undo|stop|broken|fix this|you hallucinated)\b/i.test(userNextTurn.text);
    }

    // 4. Adversarial Audit (Nemesis)
    let nemesisPassed = true;
    if (nemesisVerdict) {
      nemesisPassed = nemesisVerdict.passed !== false && (nemesisVerdict.score === undefined || nemesisVerdict.score >= 0.70);
    }

    const isTrueSuccess = shellClean && planComplete && !userCorrected && nemesisPassed;

    return {
      success: isTrueSuccess,
      score: isTrueSuccess ? 1.0 : -1.0,
      factors: {
        shellClean,
        planComplete,
        userCorrected,
        nemesisPassed
      }
    };
  }
}

module.exports = { ExecutionGroundTruth };
module.exports.default = ExecutionGroundTruth;
