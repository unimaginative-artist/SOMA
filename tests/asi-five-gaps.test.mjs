import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { CuriosityMind } from '../core/CuriosityMind.js';
import { ProceduralMemory } from '../core/ProceduralMemory.js';
import { SkillCompiler } from '../core/SkillCompiler.js';
import { ProcedureLearningStore } from '../core/ProcedureLearningStore.js';
import { SomaBeingKernel } from '../core/SomaBeingKernel.js';
import { CanonicalStateProjector } from '../core/CanonicalStateProjector.js';
import { SelfEvolutionDirector } from '../core/SelfEvolutionDirector.js';

const require = createRequire(import.meta.url);
const CrossDomainSynthesisArbiter = require('../arbiters/CrossDomainSynthesisArbiter.cjs');

test('Gap 1: CuriosityMind calibrates, verifies, and falsifies beliefs in a closed loop', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-gap1-'));
    try {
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

        const b1 = mind._addBelief({
            statement: 'Octopus arm ganglia process local tactile signals independently.',
            about: 'world',
            confidence: 0.6,
            evidence: ['https://example.org/octopus-1'],
            threadId: 'thread-octo'
        });
        assert.equal(b1.status, 'active');

        mind.calibrateBelief({ id: b1.id, supports: true, evidence: ['https://example.org/octopus-2'] });
        mind.calibrateBelief({ id: b1.id, supports: true, evidence: ['https://example.org/octopus-3'] });
        assert.equal(b1.status, 'verified');
        assert.ok(b1.confidence > 0.65);

        const b2 = mind._addBelief({
            statement: 'Squid skin chromatophores rely solely on central brain motor impulses.',
            about: 'world',
            confidence: 0.45,
            evidence: ['https://example.org/squid-1'],
            threadId: 'thread-squid'
        });
        mind.calibrateBelief({
            id: b2.id,
            supports: false,
            delta: 0.25,
            reason: 'Measured autonomous skin light-sensing opsins in isolated tissue.'
        });
        assert.equal(b2.status, 'falsified');

        const summary = mind.getCalibrationSummary();
        assert.equal(summary.verified, 1);
        assert.equal(summary.falsified, 1);
        assert.ok(summary.testedRatio > 0);

        // Semantic antonym contradiction (no "not" or "never" words)
        const b3 = mind._addBelief({
            statement: 'Rising energy prices accelerate renewable energy adoption across utilities.',
            about: 'world',
            confidence: 0.42,
            evidence: ['https://example.org/energy-1']
        });
        mind._addBelief({
            statement: 'Rising energy prices slow renewable energy adoption across utilities.',
            about: 'world',
            confidence: 0.65,
            evidence: ['https://example.org/energy-2']
        });
        assert.equal(b3.status, 'falsified');

        // Empirical execution outcome calibration
        const b4 = mind._addBelief({
            statement: 'ProactivePresence broker envelope formatting in core/ProactivePresence.js works cleanly.',
            about: 'self',
            confidence: 0.6,
            evidence: ['core/ProactivePresence.js']
        });
        const calibrated = mind.calibrateFromExecutionOutcome({
            goal: { title: 'Verify ProactivePresence broker envelope', metadata: { suspectedFile: 'core/ProactivePresence.js' } },
            passed: true,
            summary: 'All 10 broker envelope tests passed'
        });
        assert.equal(calibrated.length, 1);
        assert.ok(b4.confirmations >= 1);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Gap 2: Verified agentic procedures compile into active System-1 skills and synthesize deterministic tool steps', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-gap2-'));
    try {
        const proceduralMemory = await new ProceduralMemory({
            statePath: path.join(dir, 'procedural-memory.json')
        }).initialize();
        const skillCompiler = await new SkillCompiler({
            proceduralMemory,
            registryPath: path.join(dir, 'skill-registry.json'),
            skillDir: path.join(dir, 'skills')
        }).initialize();
        const procStore = new ProcedureLearningStore({
            root: dir,
            proceduresDir: path.join(dir, 'procedures')
        });

        for (let i = 0; i < 3; i++) {
            await proceduralMemory.recordCase({
                source: 'soma_agentic_executor',
                sourceId: `job-${i}`,
                domain: 'engineering',
                task: 'Inspect and verify Discord notification delivery module syntax',
                tools: ['read_file', 'modify_code', 'verify_syntax', 'run_tests'],
                verified: true,
                success: true,
                durationMs: 1200
            });
        }
        procStore.recordProcedure({
            taskType: 'engineering',
            taskDescription: 'Inspect and verify Discord notification delivery module syntax',
            orderedToolSequence: ['read_file', 'modify_code', 'verify_syntax', 'run_tests'],
            confidence: 0.96
        });

        const compiled = await skillCompiler.compileEligible();
        assert.equal(compiled.length, 1);
        assert.equal(compiled[0].status, 'active');
        assert.equal(skillCompiler.getStatus().active, 1);

        const recommendations = skillCompiler.recommend({
            task: 'Verify Discord notification delivery module syntax and tests',
            domain: 'engineering'
        });
        assert.equal(recommendations.length, 1);
        assert.deepEqual(recommendations[0].execution.tools.map(t => t.tool), ['read_file', 'modify_code', 'verify_syntax', 'run_tests']);

        // Deterministic step 1: read_file bound from goal file reference (0 LLM calls)
        const goal = {
            title: 'Verify Discord notification delivery module syntax and tests',
            description: 'Inspect server/discord/DiscordNotificationDelivery.js and run tests/discord-notification-delivery.test.mjs',
            metadata: { benchmarkTests: ['tests/discord-notification-delivery.test.mjs'] }
        };
        const step1 = skillCompiler.synthesizeNextStep(recommendations[0], goal, []);
        assert.equal(step1.tool, 'read_file');
        assert.equal(step1.args.path, 'server/discord/DiscordNotificationDelivery.js');

        // Deterministic step 3: verify_syntax after modify_code
        const obsAfterModify = [
            { tool: 'read_file', args: { path: 'server/discord/DiscordNotificationDelivery.js' }, outcome: { ok: true }, result: { content: 'export const x = 1;' } },
            { tool: 'modify_code', args: { filepath: 'server/discord/DiscordNotificationDelivery.js' }, outcome: { ok: true }, result: { success: true, filepath: 'server/discord/DiscordNotificationDelivery.js' } }
        ];
        const step3 = skillCompiler.synthesizeNextStep(recommendations[0], goal, obsAfterModify);
        assert.equal(step3.tool, 'verify_syntax');
        assert.equal(step3.args.filepath, 'server/discord/DiscordNotificationDelivery.js');

        // Deterministic step 4: run_tests after verify_syntax
        const obsAfterSyntax = [
            ...obsAfterModify,
            { tool: 'verify_syntax', args: { filepath: 'server/discord/DiscordNotificationDelivery.js' }, outcome: { ok: true }, result: { valid: true } }
        ];
        const step4 = skillCompiler.synthesizeNextStep(recommendations[0], goal, obsAfterSyntax);
        assert.equal(step4.tool, 'run_tests');
        assert.equal(step4.args.testFile, 'tests/discord-notification-delivery.test.mjs');

        const proven = procStore.getProvenProcedure('engineering');
        assert.deepEqual(proven.orderedToolSequence, ['read_file', 'modify_code', 'verify_syntax', 'run_tests']);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Gap 3: SomaBeingKernel and CanonicalStateProjector reconcile unified Global Workspace with salience competition', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-gap3-'));
    try {
        const published = new Map();
        const stateGateway = {
            publish: async (ns, key, value, meta) => {
                published.set(`${ns}:${key}`, { value, meta });
            },
            get: () => null
        };
        const curiosityMind = {
            getStatus: () => ({
                drives: { curiosity: 0.72, selfInquiry: 0.2, social: 0.1 },
                wonders: [
                    { id: 'w1', question: 'How can SOMA compile verified procedures into skills?', domain: 'systems_engineering', score: 0.91 }
                ],
                calibration: { totalBeliefs: 2, verified: 1, falsified: 0, active: 1, testedRatio: 0.5, avgConfidence: 0.74 }
            })
        };
        const goalPlanner = {
            getActiveGoals: async () => ([
                { id: 'g1', title: 'Close 5 ASI architecture gaps', status: 'in_progress', priority: 90, progress: 60 }
            ])
        };

        const system = { stateGateway, curiosityMind, goalPlanner };
        const kernel = await new SomaBeingKernel({
            statePath: path.join(dir, 'being-kernel.json'),
            eventPath: path.join(dir, 'being-events.jsonl'),
            reconcileIntervalMs: 60_000
        }).initialize(system);
        system.beingKernel = kernel;

        const projector = new CanonicalStateProjector({ system, intervalMs: 60_000 });
        await projector.refresh();

        kernel.stop();
        assert.ok(kernel.state.globalWorkspace);
        assert.equal(kernel.state.globalWorkspace.topSalienceItems.length, 2);
        assert.equal(kernel.state.globalWorkspace.topSalienceItems[0].kind, 'commitment');
        assert.equal(kernel.state.globalWorkspace.topSalienceItems[1].kind, 'curiosity_wonder');
        assert.ok(published.has('curiosity:mind_summary'));
        assert.ok(published.has('workspace:global_workspace'));
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Gap 4: Background synthesis yields compute during active chat or ASI cycles and throttles stimulus spam', async () => {
    const synth = new CrossDomainSynthesisArbiter({ autoStart: false });
    global.__SOMA_ASI_CYCLE_ACTIVE = true;
    try {
        const deferred = await synth.runSynthesisCycle();
        assert.equal(deferred.ok, false);
        assert.equal(deferred.skipped, true);
        assert.equal(deferred.reason, 'deferred_for_higher_priority_compute');
    } finally {
        global.__SOMA_ASI_CYCLE_ACTIVE = false;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-gap4-'));
    try {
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
        const r1 = mind.stimulate({ question: 'First synthesis hypothesis about network latency', source: 'CrossDomainSynthesisArbiter' });
        const r2 = mind.stimulate({ question: 'Second synthesis hypothesis about memory indexing', source: 'CrossDomainSynthesisArbiter' });
        const r3 = mind.stimulate({ question: 'Third synthesis hypothesis about oil and rates', source: 'CrossDomainSynthesisArbiter' });
        assert.equal(r1.stimulated, true);
        assert.equal(r2.stimulated, true);
        assert.equal(r3.stimulated, false);
        assert.equal(r3.reason, 'synthesis_stimulus_saturated');
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Gap 5: CuriosityMind self-inquiry bug diagnosis feeds SelfEvolutionDirector diagnostics ledger', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-gap5-'));
    try {
        const director = await new SelfEvolutionDirector({
            root: dir
        }).initialize({});

        const mind = await new CuriosityMind({
            autoStart: false,
            system: {
                selfEvolutionDirector: director,
                goalPlanner: {
                    missionDirector: {
                        governor: {
                            submitProposal: (proposal) => ({ proposalId: 'prop-123', deduped: false, proposal })
                        }
                    }
                }
            },
            paths: {
                state: path.join(dir, 'mind.json'),
                journal: path.join(dir, 'journal.jsonl'),
                training: path.join(dir, 'training.jsonl'),
                launcherLog: path.join(dir, 'launcher.log'),
                presence: path.join(dir, 'presence.json')
            }
        }).initialize();

        const submitted = mind._proposeRepair(
            {
                key: 'test_bug_anomaly',
                question: 'Why did proactive presence drop broker envelopes?',
                evidence: ['MessageBroker spreads top-level properties'],
                refs: [{ file: 'core/ProactivePresence.js', line: 12 }]
            },
            {
                file: 'core/ProactivePresence.js',
                line: 12,
                confidence: 0.88,
                suggestedFix: 'Include both top-level spread and payload wrapper'
            },
            'ProactivePresence published raw objects without a payload wrapper.'
        );

        assert.equal(submitted.proposalId, 'prop-123');
        const status = director.getStatus();
        assert.equal(status.selfInquiryDiagnostics.length, 1);
        assert.equal(status.selfInquiryDiagnostics[0].file, 'core/ProactivePresence.js');
        assert.equal(status.selfInquiryDiagnostics[0].proposalId, 'prop-123');
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
