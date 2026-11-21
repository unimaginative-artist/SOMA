import { randomUUID } from 'node:crypto';
import { executionResult } from './ExecutionProtocol.js';

export async function runTestVerification(executor, goal, { signal } = {}) {
    const files = goal.metadata?.verificationRequest?.testFiles;
    const observations = [];
    const finish = (state, stopReason, summary) => executionResult({
        state, done: state === 'completed', stopReason, summary,
        iterations: observations.length, totalIterations: observations.length,
        observations, toolsUsed: observations.length ? ['run_tests'] : [],
        evidence: observations.map(({ receiptId, tool, args, result }) => ({ receiptId, tool, args, result })),
        verification: { passed: state === 'completed', status: state === 'completed' ? 'verified_test_results' : 'not_verified' },
    });
    if (!Array.isArray(files) || !files.length || files.length > 4 || files.some(file => typeof file !== 'string' || !file.trim())) {
        return finish('blocked', 'test_target_required', 'Name one to four existing JavaScript test files. No test was started.');
    }
    for (const file of files) {
        if (signal?.aborted) return finish('cancelled', 'operator_cancelled', 'Test execution cancelled.');
        const call = { tool: 'run_tests', args: { testFile: file, timeout: 60000 } };
        const receiptId = randomUUID();
        executor.jobStore?.appendEvent(goal.id, { type: 'tool_started', ...call, receiptId, timestamp: Date.now() });
        let result;
        try { result = await executor._dispatchTool(call, goal); }
        catch (error) { result = { error: error.message }; }
        const valid = !result?.error && result?.success !== false && typeof result?.passed === 'boolean'
            && Number.isInteger(result.exitCode) && typeof result.output === 'string' && result.output.trim().length > 0
            && result.testFile === file && result.passed === (result.exitCode === 0);
        observations.push({ step: observations.length + 1, goalId: goal.id, observedAt: Date.now(),
            receiptId, ...call, result, outcome: { ok: valid && result.passed } });
        executor.jobStore?.appendEvent(goal.id, { type: 'tool_finished', tool: call.tool, receiptId,
            success: valid && result.passed, timestamp: Date.now() });
        if (signal?.aborted) return finish('cancelled', 'operator_cancelled', 'Test execution cancelled; a late result did not complete the job.');
        if (!valid) return finish('failed', 'test_execution_unverified', `No verified test result for ${file}: ${result?.error || 'missing or inconsistent execution output'}`);
        if (!result.passed) return finish('failed', 'tests_failed', `Test ran and failed: ${file} (exit ${result.exitCode}).\n${result.output.slice(-6000)}\nNo code was changed or repair attempted.`);
    }
    return finish('completed', 'tests_verified', `Tests passed: ${files.join(', ')}.\n${observations.map(obs => obs.result.output.slice(-3000)).join('\n')}\nNo code was changed.`);
}
