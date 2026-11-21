import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import deepSeekGateway from '../server/core/DeepSeekGateway.js';
import { runReaProject } from './ReaProjectRunner.js';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const slash = value => String(value).replace(/\\/g, '/');

const PATCH_INSTRUCTIONS = 'You are SOMA repairing a disposable copy of a local app. Return exactly one JSON object with analysis (string), patches (array of {path,oldSha256,content}), and testFile (string). Change only an existing source file. Preserve exports and interfaces. Never propose commands, new files, network calls, or edits to the original target.';

export async function defaultPropose({ system, message, files, evidence, fetchImpl = fetch }) {
    const userMessage = JSON.stringify({ task: message, reaEvidenceId: evidence.evidence_id,
        reaFindings: JSON.stringify(evidence.normalized_result || {}).slice(0, 1800), files });
    let localError;
    try {
        const response = await fetchImpl('http://127.0.0.1:11434/api/generate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(120000),
            body: JSON.stringify({ model: process.env.SOMA_REA_CODER_MODEL || 'qwen2.5-coder:7b',
                system: PATCH_INSTRUCTIONS, prompt: userMessage, format: 'json', stream: false,
                options: { temperature: 0, num_predict: 2400, num_ctx: 8192 } })
        });
        if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
        const payload = await response.json();
        if (typeof payload.response !== 'string' || !payload.response.trim()) throw new Error('Ollama returned no patch proposal');
        return payload.response;
    } catch (error) {
        localError = error;
    }
    const apiKey = system?.quadBrain?.deepSeekApiKey || process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error(`Local coder unavailable: ${localError.message}; DeepSeek coding model is unavailable`);
    let completion;
    try { completion = await deepSeekGateway.complete({
        apiKey, model: 'deepseek-chat', priority: 'human', actor: 'SOMA', action: 'rea_staged_patch',
        maxTokens: 1800, temperature: 0, timeoutMs: 60000, responseFormat: { type: 'json_object' },
        messages: [
            { role: 'system', content: PATCH_INSTRUCTIONS },
            { role: 'user', content: userMessage }
        ]
    }); } catch (error) { throw new Error(`Local coder unavailable: ${localError.message}; DeepSeek: ${error.message}`); }
    return completion.data?.choices?.[0]?.message?.content || '';
}

/** A bounded alternative to the free-form executor for small, already-tested code. */
export async function attemptReaPatch({ system, message, evidence, projectDir, sourceFiles,
    propose = defaultPropose, runProject = runReaProject } = {}) {
    const source = [...sourceFiles.keys()].filter(file => /\.(?:js|cjs|mjs)$/i.test(file)
        && !/\.(?:test|spec)\.(?:js|cjs|mjs)$/i.test(file)).slice(0, 3);
    const tests = [...sourceFiles.keys()].filter(file => /\.(?:test|spec)\.(?:js|cjs|mjs)$/i.test(file)).slice(0, 3);
    if (!source.length || !tests.length) return { completed: false, reason: 'small_source_and_existing_test_required' };
    const files = {};
    for (const file of [...source, ...tests]) {
        const content = await fs.readFile(path.join(projectDir, file), 'utf8');
        if (content.length > 6000) return { completed: false, reason: 'source_too_large_for_bounded_patch' };
        files[slash(file)] = { content, sha256: sha256(content) };
    }
    const testFile = slash(tests[0]);
    const baseline = await runProject({ projectDir, testFile });
    if (baseline.passed || !/\bnot ok\b|# fail\s+[1-9]/i.test(baseline.output || '')) {
        return { completed: false, reason: baseline.passed ? 'existing_test_already_passes' : 'baseline_failed_without_test_assertion', baseline };
    }
    let proposal;
    try {
        const raw = await propose({ system, message, files, evidence });
        proposal = typeof raw === 'string' ? JSON.parse(raw.trim()) : raw;
    } catch (error) {
        return { completed: false, reason: `patch_proposal_unusable: ${error.message}`, baseline };
    }
    if (!proposal || typeof proposal.analysis !== 'string' || proposal.analysis.trim().length < 20
        || !Array.isArray(proposal.patches) || proposal.patches.length < 1 || proposal.patches.length > 3
        || proposal.testFile !== testFile) {
        return { completed: false, reason: 'patch_proposal_contract_failed', baseline };
    }
    const changes = [];
    const seen = new Set();
    for (const patch of proposal.patches) {
        const file = slash(patch?.path || '');
        const old = files[file];
        if (!source.map(slash).includes(file) || !old || seen.has(file)
            || patch.oldSha256 !== old.sha256 || typeof patch.content !== 'string'
            || patch.content.length > 20000 || !patch.content.trim() || patch.content === old.content) {
            return { completed: false, reason: 'patch_scope_or_hash_failed', baseline };
        }
        seen.add(file);
        changes.push({ file, fullPath: path.join(projectDir, file), before: old.content, after: patch.content });
    }
    try {
        for (const change of changes) await fs.writeFile(change.fullPath, change.after, 'utf8');
        const candidate = await runProject({ projectDir, testFile });
        if (!candidate.passed) return { completed: false, reason: 'candidate_test_failed', baseline, candidate };
        const analysisPath = path.join(projectDir, 'analysis.md');
        const analysis = `# REA-guided repair\n\nREA evidence: ${evidence.evidence_id}\n\n${proposal.analysis.trim()}\n\n` +
            `Changed source: ${changes.map(c => slash(c.file)).join(', ')}\n\n` +
            `Baseline Docker receipt: ${baseline.receiptId}\nCandidate Docker receipt: ${candidate.receiptId}\n`;
        await fs.writeFile(analysisPath, analysis, 'utf8');
        return { completed: true, baseline, candidate, analysisPath, changedFiles: changes.map(c => c.file) };
    } finally {
        // Keep only a passing candidate. Failed or interrupted edits are restored
        // exactly; the original application was never touched.
        const analysisExists = await fs.stat(path.join(projectDir, 'analysis.md')).then(() => true).catch(() => false);
        if (!analysisExists) for (const change of changes) await fs.writeFile(change.fullPath, change.before, 'utf8');
    }
}
