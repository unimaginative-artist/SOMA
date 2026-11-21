const pending = new WeakMap();

export async function initializeTrainingComponent(system, key, create, initialize = instance => instance.initialize()) {
    if (system[key]) return system[key];
    let jobs = pending.get(system);
    if (!jobs) pending.set(system, jobs = new Map());
    if (jobs.has(key)) return jobs.get(key);
    const job = Promise.resolve().then(async () => {
        const instance = await create();
        try {
            await initialize(instance);
            system[key] = instance;
            return instance;
        } catch (error) {
            try { await instance.shutdown?.(); } catch { /* Preserve initialization failure. */ }
            throw error;
        }
    });
    jobs.set(key, job);
    try { return await job; }
    finally { jobs.delete(key); }
}

export function wireTrainingRuntime(system) {
    const trainer = system.ollamaAutoTrainer;
    if (!trainer) return;
    system.ollamaTrainer = trainer; // Compatibility alias, never a different service.
    trainer.wireKnowledgeCurator?.(system.messageBroker);
    trainer.wireNemesisAndBrain?.(system.nemesis, system.quadBrain);
    const promoter = system.trainingCandidatePromoter;
    const prior = system.trainingPromotionSubscription;
    if (prior?.trainer === trainer && prior?.promoter === promoter) return;
    prior?.promoter?.off?.('cycle_complete', prior.handler);
    prior?.trainer?.off?.('shutdown', prior.cleanup);
    const handler = ({ results = [] } = {}) => {
        if (!results.some(item => item?.review?.approved)) return;
        Promise.resolve().then(() => trainer.checkAndTrain()).catch(error =>
            console.warn('Candidate-triggered training check failed:', error.message));
    };
    promoter?.on?.('cycle_complete', handler);
    const cleanup = () => {
        promoter?.off?.('cycle_complete', handler);
        if (system.trainingPromotionSubscription?.handler === handler) delete system.trainingPromotionSubscription;
    };
    trainer.once?.('shutdown', cleanup);
    system.trainingPromotionSubscription = { trainer, promoter, handler, cleanup };
}
