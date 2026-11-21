import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseQwenAuditVerdict } from '../core/QwenAuditGate.js';
import { CuriosityMind } from '../core/CuriosityMind.js';
import { ProceduralMemory } from '../core/ProceduralMemory.js';
import { SkillCompiler } from '../core/SkillCompiler.js';
import {
    governedRsiRepairAuthorization,
    goalSearchPattern,
    requiredSelfEvolutionDiagnostic
} from '../core/SomaAgenticExecutor.js';
import { GOVERNED_RSI_REPAIR_INTERNAL } from '../core/SelfModificationProtocol.js';
import { ProactiveCouncilArbiter } from '../arbiters/ProactiveCouncilArbiter.js';

test('Outcome 1: QwenAuditGate parses Markdown-formatted APPROVE and REJECT verdicts reliably', () => {
    const boldApprove = parseQwenAuditVerdict('**VERDICT:** APPROVE\n**RISK:** LOW\n**REASON:** Benign diagnostic log update');
    assert.equal(boldApprove.approved, true);
    assert.equal(boldApprove.verdict, 'APPROVE');
    assert.equal(boldApprove.risk, 'LOW');
    assert.match(boldApprove.reason, /Benign diagnostic/i);

    const inlineBold = parseQwenAuditVerdict('VERDICT: **APPROVE**\nRISK: `MEDIUM`\nREASON: Safe bounded report write.');
    assert.equal(inlineBold.approved, true);
    assert.equal(inlineBold.risk, 'MEDIUM');

    const boldReject = parseQwenAuditVerdict('**VERDICT:** REJECT\n**RISK:** CRITICAL\n**REASON:** Attempted write outside workspace');
    assert.equal(boldReject.approved, false);
    assert.equal(boldReject.verdict, 'REJECT');
    assert.equal(boldReject.risk, 'CRITICAL');
});

test('Outcome 2: CuriosityMind falls back to live web hits when Aperture returns irrelevant cached pages', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rsi-out2-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const mind = await new CuriosityMind({
        autoStart: false,
        paths: {
            state: path.join(dir, 'mind.json'),
            journal: path.join(dir, 'journal.jsonl'),
            training: path.join(dir, 'training.jsonl'),
            launcherLog: path.join(dir, 'launcher.log'),
            presence: path.join(dir, 'presence.json')
        }
    }).initialize();

    let webCalled = 0;
    mind._aperture = async (route) => {
        if (route === '/settings') return { success: true, settings: { permissions: { networkAccess: true } } };
        if (route.startsWith('/portal/search')) {
            return {
                success: true,
                results: [
                    { url: 'https://github.com/example/llm-systems-reliability-lab', title: 'LLM systems reliability lab', snippet: 'Random cached entry', source: 'web_search_duckduckgo' }
                ]
            };
        }
        return { success: true };
    };
    mind._webResults = async () => {
        webCalled++;
        return [
            { title: 'SQLite', url: 'https://en.wikipedia.org/wiki/SQLite', snippet: 'SQLite WAL write-ahead logging atomic durability', via: 'wikipedia', from: 'web' }
        ];
    };

    const hits = await mind._search('sqlite wal mode guarantee atomic durability across power');
    assert.equal(webCalled, 1);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].url, 'https://en.wikipedia.org/wiki/SQLite');

    const b1 = mind._addBelief({ statement: 'Cache warmups accelerate cold-start latency.', about: 'world', confidence: 0.4 });
    mind._addBelief({ statement: 'Cache warmups slow cold-start latency.', about: 'world', confidence: 0.65 });
    assert.equal(b1.status, 'falsified');
});

test('Outcome 3: SkillCompiler promotes proven procedures to active and binds next steps deterministically', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-rsi-out3-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const proceduralMemory = await new ProceduralMemory({ statePath: path.join(dir, 'proc.json') }).initialize();
    const compiler = await new SkillCompiler({
        proceduralMemory,
        registryPath: path.join(dir, 'skills.json'),
        skillDir: path.join(dir, 'skills')
    }).initialize();

    for (let i = 0; i < 3; i++) {
        await proceduralMemory.recordCase({
            source: 'soma_agentic_executor',
            sourceId: `run-${i}`,
            domain: 'engineering',
            task: 'Repair CuriosityMind search fallback and verify syntax',
            tools: ['read_file', 'modify_code', 'verify_syntax', 'run_tests'],
            verified: true,
            success: true,
            durationMs: 900
        });
    }
    const compiled = await compiler.compileEligible();
    assert.equal(compiled.length, 1);
    assert.equal(compiled[0].status, 'active');

    const step = compiler.synthesizeNextStep(compiled[0], {
        title: 'Repair CuriosityMind search fallback',
        description: 'Inspect core/CuriosityMind.js and run tests/rsi-outcome-benchmarks.test.mjs'
    }, []);
    assert.equal(step.tool, 'read_file');
    assert.equal(step.args.path, 'core/CuriosityMind.js');
});

test('Outcome 4: ASIKernel diagnosticOnly writes authorize cleanly and goalSearchPattern stays focused', async () => {
    const pattern = goalSearchPattern({ title: 'Diagnose high heap allocation in MnemonicArbiter', description: 'Inspect memory leak' });
    assert.equal(pattern.includes('|export|function|class'), false);
    assert.match(pattern, /MnemonicArbiter/i);

    const goal = {
        id: 'diag-goal-1',
        title: 'Self-evolution cycle: improve planning',
        metadata: {
            source: 'ASIKernel',
            selfEvolution: true,
            missionDirectorApproved: true,
            diagnosticOnly: true,
            expectedArtifact: 'data/self-evolution/diagnostics/planning-cycle-test-missing.md',
            baselineScore: 0.7
        }
    };
    const observations = [
        { tool: 'run_tests', args: { testFile: 'tests/work-governor.test.cjs' }, result: { passed: true, output: 'pass 5' } }
    ];
    const diagCall = requiredSelfEvolutionDiagnostic(goal, observations);
    assert.ok(diagCall && diagCall.tool === 'write_file');
    const token = await governedRsiRepairAuthorization(goal, diagCall, null, observations);
    assert.equal(token, GOVERNED_RSI_REPAIR_INTERNAL);
});

test('Outcome 5: ProactiveCouncilArbiter downgrades unscoped optimization slogans into completable diagnoses', async t => {
    const council = new ProactiveCouncilArbiter({ name: 'TestCouncil' });
    t.after(() => council.shutdown());
    const raw = JSON.stringify([
        { title: "Optimize SOMA's memory management", description: 'Make memory faster overall', category: 'optimization', priority: 75 },
        { title: 'Fix search bug', description: 'Patch core/CuriosityMind.js to handle redirects', category: 'engineering', priority: 80 }
    ]);
    const parsed = council._parseProposals(raw, { activeGoals: [], trackRecord: { recentFailures: [] } });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].category, 'research');
    assert.match(parsed[0].title, /^Diagnose:/);
    assert.equal(parsed[1].category, 'engineering');
    assert.equal(parsed[1].title, 'Fix search bug');
});
