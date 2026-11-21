import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import DistillationArbiter from '../arbiters/DistillationArbiter.js';
import { initializeTrainingComponent, wireTrainingRuntime } from '../server/loaders/training.js';
import { OllamaAutoTrainer } from '../core/OllamaAutoTrainer.js';
import { trainingRuntimeReadiness } from '../core/RuntimeQuiescence.js';

const { LocalModelManager } = createRequire(import.meta.url)('../arbiters/LocalModelManager.cjs');

test('concurrent and repeated boot initializes each training role exactly once', async () => {
    const system = {};
    const counts = {};
    for (const key of ['ollamaAutoTrainer', 'distillationArbiter', 'localModelManager']) {
        const create = () => ({ name: key, async initialize() { counts[key] = (counts[key] || 0) + 1; } });
        const [a, b] = await Promise.all([initializeTrainingComponent(system, key, create), initializeTrainingComponent(system, key, create)]);
        assert.equal(a, b);
        assert.equal(await initializeTrainingComponent(system, key, create), a);
        assert.equal(counts[key], 1);
    }
    wireTrainingRuntime(system);
    assert.equal(system.ollamaTrainer, system.ollamaAutoTrainer);
    assert.notEqual(system.distillationArbiter, system.ollamaTrainer);
    assert.notEqual(system.localModelManager, system.ollamaTrainer);
});

test('partial initialization cleans up and permits a later retry without publishing a broken instance', async () => {
    const system = {};
    let cleaned = 0;
    await assert.rejects(initializeTrainingComponent(system, 'ollamaAutoTrainer', () => ({
        initialize() { throw new Error('fixture dependency unavailable'); }, shutdown() { cleaned++; }
    })), /dependency unavailable/);
    assert.equal(system.ollamaAutoTrainer, undefined);
    assert.equal(cleaned, 1);
    await initializeTrainingComponent(system, 'ollamaAutoTrainer', () => ({ initialize() {} }));
    assert.ok(system.ollamaAutoTrainer);
});

test('promotion subscription is idempotent, captures its owner, and detaches on shutdown', async () => {
    let calls = 0;
    const trainer = Object.assign(new EventEmitter(), { checkAndTrain: async () => { calls++; } });
    const promoter = new EventEmitter();
    const system = { ollamaAutoTrainer: trainer, trainingCandidatePromoter: promoter };
    wireTrainingRuntime(system);
    wireTrainingRuntime(system);
    assert.equal(promoter.listenerCount('cycle_complete'), 1);
    system.ollamaAutoTrainer = { checkAndTrain: () => assert.fail('Wrong owner') };
    promoter.emit('cycle_complete', { results: [{ review: { approved: true } }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    trainer.emit('shutdown');
    assert.equal(promoter.listenerCount('cycle_complete'), 0);
});

test('reviewer is rebound after construction; readiness never calls it verified execution', () => {
    const trainer = new OllamaAutoTrainer({ enabled: false });
    const system = { ollamaAutoTrainer: trainer, quadBrain: {} };
    wireTrainingRuntime(system);
    assert.equal(trainingRuntimeReadiness(system).trainer.promotionReady, false);
    system.nemesis = { evaluateLobeCandidate() {} };
    wireTrainingRuntime(system);
    const status = trainingRuntimeReadiness(system);
    assert.equal(trainer._nemesis, system.nemesis);
    assert.equal(status.trainer.promotionReady, true);
    assert.equal(status.independentlyVerified, false);
});

test('monitoring and broker subscriptions survive repeated binding without duplicate timers/listeners', async () => {
    const trainer = new OllamaAutoTrainer({ enabled: false });
    const handlers = new Set();
    const broker = { subscribe(_topic, handler) { handlers.add(handler); return () => handlers.delete(handler); } };
    trainer.wireKnowledgeCurator(broker);
    trainer.wireKnowledgeCurator(broker);
    assert.equal(handlers.size, 5);
    trainer.startMonitoring();
    const interval = trainer.monitoringInterval;
    const initial = trainer._initialCheckTimeout;
    trainer.startMonitoring();
    assert.equal(trainer.monitoringInterval, interval);
    assert.equal(trainer._initialCheckTimeout, initial);
    await trainer.shutdown();
    assert.equal(handlers.size, 0);
    assert.equal(trainer.monitoringInterval, null);
    assert.equal(trainer._initialCheckTimeout, null);
});

test('missing, failed, or malformed required review cannot fall back to a basic approval', async () => {
    const trainer = new OllamaAutoTrainer({ enabled: false });
    trainer.runLobeEvalSuite = () => assert.fail('Weaker gate must not grant promotion');
    for (const reviewer of [null, { evaluateLobeCandidate: async () => null },
        { evaluateLobeCandidate: async () => { throw new Error('reviewer offline'); } }]) {
        trainer.wireNemesisAndBrain(reviewer, null);
        const verdict = await trainer._reviewLobeCandidate('logos', 'candidate');
        assert.equal(verdict.approved, false);
        assert.equal(verdict.deferred, true);
    }
});

test('valid reviewer compares against currently deployed lobe rather than a fixed original baseline', async () => {
    const trainer = new OllamaAutoTrainer({ enabled: false });
    trainer.wireNemesisAndBrain({ evaluateLobeCandidate: async (_lobe, _candidate, baseline) => {
        assert.equal(baseline, 'current:7b'); return { approved: true };
    } }, { getStatus: () => ({ lobeModels: { LOGOS: 'current:7b' } }) });
    assert.equal((await trainer._reviewLobeCandidate('logos', 'candidate')).approved, true);
});

test('production loader does not assign training aliases to different component types', async () => {
    const source = await fs.readFile(new URL('../server/loaders/extended.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /system\.ollamaTrainer\s*=\s*new DistillationArbiter/);
    assert.doesNotMatch(source, /system\.ollamaAutoTrainer\s*=\s*new LocalModelManager/);
    assert.match(source, /initializeTrainingComponent\(system, 'distillationArbiter'/);
    assert.match(source, /initializeTrainingComponent\(system, 'localModelManager'/);
});

test('distillation subscribes once and detaches through its shutdown hook', async () => {
    const handlers = new Set();
    const distiller = Object.create(DistillationArbiter.prototype);
    distiller.name = 'fixture';
    distiller.messageBroker = { subscribe(_topic, handler) { handlers.add(handler); return () => handlers.delete(handler); } };
    await distiller.initialize();
    await distiller.initialize();
    assert.equal(handlers.size, 1);
    await distiller.onShutdown();
    assert.equal(handlers.size, 0);
});

test('model manager initializes once and releases subscriptions without touching real model services', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-manager-fixture-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const handlers = new Set();
    const manager = Object.create(LocalModelManager.prototype);
    EventEmitter.call(manager);
    Object.assign(manager, { name: 'fixture', storageDir: root, modelfilesDir: path.join(root, 'modelfiles'),
        baseModel: 'fixture', fineTuneThreshold: 10, interactionsSinceFineTune: 0,
        messageBroker: { subscribe(_name, topic) { handlers.add(topic); return () => handlers.delete(topic); } },
        checkOllamaAvailable: async () => true, discoverModels: async () => {}, getLatestSOMAModel: async () => null,
        loadPerformanceStats: async () => {}, savePerformanceStats: async () => {} });
    await manager.initialize();
    await manager.initialize();
    assert.equal(handlers.size, 2);
    await manager.shutdown();
    assert.equal(handlers.size, 0);
});
