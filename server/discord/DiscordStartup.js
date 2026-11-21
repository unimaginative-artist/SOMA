async function createInterface(system) {
    const [{ DiscordArbiter }, { createDiscordConversationAdapter }, { DiscordConversationTelemetry },
        { buildSomaSelfContext }, { default: maxBridge }] = await Promise.all([
        import('../../arbiters/DiscordArbiter.js'), import('./DiscordConversationAdapter.js'),
        import('./DiscordConversationTelemetry.js'), import('../context/SomaSelfContextProvider.js'),
        import('../../core/MaxAgentBridge.js')
    ]);
    const brain = system.quadBrain || system.somArbiter;
    if (!brain?.reason) throw new Error('Discord conversation brain is not ready');
    system.maxBridge ||= maxBridge;
    system.maxAgentBridge ||= system.maxBridge;
    system.discordConversationTelemetry ||= new DiscordConversationTelemetry();
    return new DiscordArbiter({ system, brain: createDiscordConversationAdapter({ system, brain, buildSomaSelfContext }),
        mnemonic: system.mnemonicArbiter, vision: system.visionArbiter || system.visionProcessing || null,
        goalPlanner: system.goalPlanner });
}

// Shared by early boot and the extended loader. Never create two gateway clients.
export function initializeDiscordInterface(system, { create = createInterface } = {}) {
    if (system._discordStartupPromise) return system._discordStartupPromise;
    system.discordStartup = { state: 'loading', startedAt: Date.now(), error: null };
    system._discordStartupPromise = (async () => {
        try {
            const discord = await create(system);
            system.discordArbiter = discord;
            system.discordStartup.state = 'connecting';
            await discord.onInitialize();
            system.discordStartup.state = discord.connected ? 'ready' : 'unconfigured';
            system.discordStartup.finishedAt = Date.now();
            if (discord.connected && system.executionJobStore?.flushOutbox && !discord._outboxTimer) {
                discord._outboxTimer = setInterval(() => system.executionJobStore.flushOutbox(system)
                    .then(() => discord._recoverPendingConversationJobs?.())
                    .catch(error => console.warn(`[DiscordStartup] Result delivery failed: ${error.message}`)), 30000);
                discord._outboxTimer.unref?.();
            }
            console.log(`[DiscordStartup] ${system.discordStartup.state}`);
            return discord;
        } catch (error) {
            system.discordStartup.state = 'failed';
            system.discordStartup.error = String(error.message).slice(0, 300);
            system.discordStartup.finishedAt = Date.now();
            if (system.discordArbiter) system.discordArbiter.lastError = system.discordStartup.error;
            console.warn(`[DiscordStartup] Failed: ${system.discordStartup.error}`);
            return null;
        }
    })();
    return system._discordStartupPromise;
}
