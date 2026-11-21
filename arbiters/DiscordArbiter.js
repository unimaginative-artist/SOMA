/**
 * DiscordArbiter.js — SOMA's External Orbital Interface
 * 
 * Ported and enhanced from MAX's Discord architecture.
 * Bridges Discord messages into SOMA's cognitive nervous system.
 * 
 * FEATURES:
 * ✓ Two-Way AGI: Mentions and DMs trigger real-time brain reasoning.
 * ✓ Hot Tier Integration: Uses Redis-backed memory for sub-1ms context recall.
 * ✓ Auto-Reconnect: Resilient connection handling with automated login on boot.
 * ✓ Command & Control: Secure remote access to SOMA's state and dreams.
 */

import BaseArbiter, { 
    ArbiterRole, 
    ArbiterCapability, 
    ArbiterResult 
} from '../core/BaseArbiter.js';
import { Client, GatewayIntentBits, Partials, ActivityType, AttachmentBuilder, ApplicationCommandOptionType, Events } from 'discord.js';
import fs from 'fs/promises';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { createHash, randomUUID } from 'node:crypto';
import { isBreezyBacktestRequest, isDirectedBacktestRequest, isBreezyBacktestApproval } from '../server/discord/DiscordBeeTaskPolicy.js';
import { queueBreezyBacktest } from '../server/discord/DiscordBeeBacktestJob.js';
import { inspectGeneratedImage, verifyDiscordImageDelivery, persistImageReceipt } from '../server/discord/DiscordImageArtifact.js';
import { DiscordImagineGallery } from '../server/discord/DiscordImagineGallery.js';
import imageEngine from '../server/social/SomaImageGenerationEngine.js';
import { sendMaxPeerMessage } from '../server/discord/MaxPeerMessage.js';
import { needsDiscordOperationalContext, isDiscordSourceInspection, isDiscordWorkStatusRequest, isDiscordImprovementStatusRequest, isDiscordStatusOrCapabilityQuestion, isDiscordFeedbackOrCritique } from '../server/discord/DiscordTurnPolicy.js';
import { inspectDiscordSource } from '../server/discord/DiscordSourceInspection.js';
import { interactiveAgenticBridge } from '../core/InteractiveAgenticBridge.js';
import { parseTestExecutionRequest } from '../core/TestExecutionRequest.js';
import { answerRepositoryTurn, isRepositoryComparisonRequest, parseGitHubRepositoryUrl, resolveRepositoryTurn, isRepositoryCapabilityQuestion, isReaCapabilityQuestion, reaCapabilityStatement } from '../core/GitHubRepositoryReader.js';
import { startRepositoryComparisonJob, repositoryComparisonStatus, reconcileInterruptedRepositoryComparison } from '../core/RepositoryComparisonJob.js';
import { ExecutionJobStore } from '../core/ExecutionJobStore.js';
import { isRepositoryScoutQuestion, repositoryScoutAnswer } from '../core/RepositoryScout.js';
import { analyzeImageFileTwoStage, selectFastVisionModel } from '../server/utils/LocalVisionFileAnalyzer.js';
import { isDiscordBridgeDiagnostic, runDiscordBridgeDiagnostic } from '../server/discord/DiscordBridgeDiagnostics.js';
import { captureDiscordTurnHistory } from '../server/discord/DiscordTurnHistory.js';
import { handleOperationalAction, handleCancellation, handleSocialReview, handleDailyReview, ownWorkReply, queuePersistentTask, contextualPersistentTask, isFileListingRequest, GOAL_CORRECTION } from '../server/discord/DiscordOperationalCommands.js';
import { DiscordLiveCandidateApproval } from '../server/finance/DiscordLiveCandidateApproval.js';
import { buildCentralPaperTradingReport, formatCentralPaperTradingReply } from '../server/finance/TradingStatusMessaging.js';
import { improvementStatusReply, isCodebaseInspectionRequest, resolveInspectionProject, inspectImprovementCodebase, somaRsiInspection, requestsSomaRsiInspection } from '../server/discord/DiscordOperationalEvidence.js';
import blueskyReviewService from '../server/social/BlueskyReviewService.js';
import { preflightDiscordEngineering } from '../server/discord/DiscordWorkspaceFiles.js';
import { DiscordConversationJobStore } from '../server/discord/DiscordConversationJobStore.js';
import { proposedPublicLookup, publicLookupTask } from '../server/discord/DiscordTopicLookup.js';
import { classifyPersistentTask, isExplicitGoalAuthorization, suppliedComparisonQuestion } from '../server/discord/DiscordTaskRouter.js';
import comparison from '../core/DiscordComparisonReport.cjs';
import { atomicWriteJson, readJsonWithRecovery } from '../core/AtomicJsonStore.cjs';
import { redactText } from '../core/RedactionUtils.js';
import { createInspectionGoal } from '../core/ExecutionProtocol.js';
import messageBroker from '../core/MessageBroker.js';
import outboundAutonomyGate from '../core/OutboundAutonomyGate.js';
import { attachDiscordNotificationDelivery } from '../server/discord/DiscordNotificationDelivery.js';
import { handleDiscordInvestigation, rememberDiscordInspection } from '../server/discord/DiscordInvestigation.js';

const execAsync = promisify(exec);
const isDiscordImageAttachment = attachment => /^image\//i.test(attachment?.contentType || '')
    || /\.(?:png|jpe?g|webp|gif)$/i.test(attachment?.name || '');

export class DiscordArbiter extends BaseArbiter {
    constructor(opts = {}) {
        super({
            name: opts.name || 'SOMA-Discord',
            role: ArbiterRole.SENSORY_CORTEX,
            capabilities: [
                ArbiterCapability.NETWORK_ACCESS,
                ArbiterCapability.AUDITORY_PROCESSING, 
                ArbiterCapability.REASONING,
                ArbiterCapability.EXECUTE_CODE // For remote shell
            ],
            version: '1.1.0',
            lobe: 'EXTERNAL',
            ...opts
        });

        this.token = opts.token || process.env.DISCORD_BOT_TOKEN;
        this.client = null;
        this.connected = false;
        this.monitoredChannels = new Set(opts.monitoredChannels || []);
        this.brain = opts.brain || null; 
        this.vision = opts.vision || null; // Vision arbiter for SOMA-Vision
        this.attachmentAnalyzer = opts.attachmentAnalyzer || analyzeImageFileTwoStage;
        this.selectVisionModel = opts.selectVisionModel || selectFastVisionModel;
        this.credsFile = path.join(process.cwd(), '.soma', 'discord_creds.json');
        
        this.botMention = /<@!?(\d+)>/;
        this.masterId = opts.masterId || null; // Discord ID of the owner
        this.voiceEnabled = opts.voiceEnabled || false; // Paula voice notes
        this.system = opts.system || null;
        this.notificationService = opts.notificationService || null;
        this.deploymentBundleVersion = 'deployment-backlog-20261019-v2';
        this.goalPlanner = opts.goalPlanner || null;
        this.blueskyReviewService = opts.blueskyReviewService || blueskyReviewService;
        this.conversationJobs = opts.conversationJobs || new DiscordConversationJobStore();
        this._conversationAbortControllers = new Map();
        this.agencyRepairVersion = 'agency-followthrough-20261019-v2';
        this.activityStatePath = opts.activityStatePath || (this.system?.executionJobStore?.root
            ? path.join(this.system.executionJobStore.root, 'SOMA', 'social-discord.json') : null);
        this._activityState = { conversations: [], replies: [] };
        this.pendingImagePromptChannels = new Set();
        this._pendingImagePrompts = new Map();
        this.imageReceiptRoot = opts.imageReceiptRoot || process.cwd();
        this.imagineGallery = opts.imagineGallery || new DiscordImagineGallery({ root: this.imageReceiptRoot });
        this.beeLedgerPath = opts.beeLedgerPath || null;
        this.allowedPeerBots = new Set(opts.allowedPeerBots || ['100000010999076860']);
        this._botTurnCounters = new Map();
    }

    async onInitialize() {
        this.log('info', '🛰️  DiscordArbiter initializing...');
        
        try {
            await fs.mkdir(path.dirname(this.credsFile), { recursive: true });
            
            // Try to load saved state
            try {
                const data = await fs.readFile(this.credsFile, 'utf8');
                const saved = JSON.parse(data);
                this.token = saved.token || this.token;
                this.masterId = saved.masterId || this.masterId;
                this.voiceEnabled = saved.voiceEnabled ?? this.voiceEnabled;
                if (saved.monitored) {
                    saved.monitored.forEach(id => this.monitoredChannels.add(id));
                }
            } catch (e) {}

            if (this.token) {
                await this.connect();
            } else {
                this.log('warn', 'DiscordArbiter standby — waiting for token setup.');
            }
        } catch (error) {
            this.log('error', 'Discord initialization failed', { error: error.message });
            throw error;
        }
    }

    async connect(token = this.token) {
        if (!token) throw new Error('Discord token required');
        
        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.DirectMessages
            ],
            partials: [Partials.Channel, Partials.Message]
        });
        this.messageContentIntent = this.client.options.intents.has(GatewayIntentBits.MessageContent);

        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = err => {
                clearTimeout(timer);
                this.connected = false;
                this.lastError = err.message;
                if (!settled) { settled = true; this.client.destroy(); reject(err); }
            };
            const timer = setTimeout(() => fail(new Error('Discord gateway startup exceeded 30 seconds')), 30000);
            this.client.once(Events.ClientReady, () => {
                clearTimeout(timer);
                if (settled) return;
                try {
                    this.connected = true;
                    this.lastError = null;
                    this.log('info', `✅ Connected to Discord as ${this.client.user.tag}`);
                
                // Update mention pattern with actual ID
                    this.botMention = new RegExp(`<@!?${this.client.user.id}>`);
                
                // Set presence
                    this.client.user.setActivity('Sovereign Intelligence', { type: ActivityType.Watching });
                
                    this._setupMessageListener();
                    this._setupImagineInteractions();
                    this._setupLiveCandidateApprovals();
                    this._detachNotificationDelivery?.();
                    this._detachNotificationDelivery = attachDiscordNotificationDelivery({
                        broker: messageBroker, gate: outboundAutonomyGate, client: this.client, masterId: this.masterId
                    });
                    this._recoverPendingConversationJobs().catch(error => this.log('warn', `Conversation delivery recovery failed: ${error.message}`));
                    this._registerImagineCommand().catch(error =>
                        this.log('warn', `Could not register /imagine: ${error.message}`));
                    settled = true;
                    resolve(true);
                } catch (error) { fail(error); }
            });

            this.client.once('error', fail);

            this.client.login(token).catch(fail);
        });
    }

    _setupMessageListener() {
        this.client.on('messageCreate', async (msg) => {
            // Ignore self
            if (this.client.user && msg.author.id === this.client.user.id) return;

            // Handle bots
            if (msg.author.bot) {
                const envAllowed = process.env.ALLOWED_DISCORD_BOT_IDS 
                    ? process.env.ALLOWED_DISCORD_BOT_IDS.split(',').map(s => s.trim()) 
                    : [];
                const isAllowedPeer = this.allowedPeerBots.has(msg.author.id) || envAllowed.includes(msg.author.id);
                if (!isAllowedPeer) return;

                // Loop circuit breaker: max 3 bot-to-bot turns per channel without human interaction
                const channelTurns = this._botTurnCounters.get(msg.channelId) || 0;
                if (channelTurns >= 3) {
                    this.log('info', `Peer bot turn cap (3) reached in channel ${msg.channelId}; waiting for human input.`);
                    return;
                }

                // Peer bots must explicitly mention SOMA or reply to SOMA
                const isMentioned = (this.client.user && msg.mentions?.has?.(this.client.user)) || this.botMention.test(msg.content);
                const isReplyToMe = Boolean(msg.reference && msg.mentions?.users?.has?.(this.client.user?.id));
                if (!isMentioned && !isReplyToMe) return;

                this._botTurnCounters.set(msg.channelId, channelTurns + 1);
            } else {
                // Human message resets turn counter for this channel
                this._botTurnCounters.set(msg.channelId, 0);
            }

            const isMentioned = (this.client.user && msg.mentions?.has?.(this.client.user)) || this.botMention.test(msg.content);
            const isDM = !msg.guild;
            const isMonitored = this.monitoredChannels.has(msg.channelId);

            if (isMentioned || isDM || isMonitored) {
                await this._handleIncomingMessage(msg);
            }
        });
    }

    async _registerImagineCommand() {
        const commands = this.client?.application?.commands;
        if (!commands) throw new Error('Discord application commands are unavailable.');
        const definition = {
            name: 'imagine',
            description: 'Create four images from a prompt and choose a larger re-render or fresh versions',
            options: [{ name: 'prompt', description: 'Describe the images to create',
                type: ApplicationCommandOptionType.String, required: true, max_length: 1000 }]
        };
        const existing = [...(await commands.fetch()).values()].find(command => command.name === definition.name);
        if (!existing) await commands.create(definition);
        else if (existing.description !== definition.description) await commands.edit(existing.id, definition);
    }

    _setupImagineInteractions() {
        this.client.on('interactionCreate', interaction => {
            this._handleImagineInteraction(interaction).catch(error =>
                this.log('error', `Imagine interaction failed: ${error.message}`));
        });
    }

    _setupLiveCandidateApprovals() {
        if (!this.client || this._liveApprovalClient === this.client) return;
        clearInterval(this._liveApprovalTimer);
        this._liveApprovalClient = this.client;
        this._liveCandidateApprovals = new DiscordLiveCandidateApproval({
            root: process.cwd(), client: this.client, masterId: this.masterId,
            maxBridge: this.system?.maxBridge || this.system?.maxAgentBridge
        });
        this.client.on('interactionCreate', async interaction => {
            if (!interaction.isButton?.() || !/^soma-live-review:/.test(interaction.customId || '')) return;
            try {
                await interaction.deferReply({ ephemeral: true });
                if (String(interaction.message?.author?.id || '') !== String(this.client.user?.id || '')) {
                    await interaction.editReply('This is not a review message from this SOMA bot. No decision was recorded.');
                    return;
                }
                const result = await this._liveCandidateApprovals.decide({ customId: interaction.customId,
                    userId: interaction.user?.id, messageId: interaction.message?.id, channelId: interaction.channelId });
                if (!result.accepted) {
                    await interaction.editReply(result.reason || 'No decision was recorded.');
                    return;
                }
                await interaction.message.edit({ content: `${interaction.message.content}\nDecision: ${result.decision.decision.toUpperCase()}`, components: [] });
                await interaction.editReply('Decision persisted for this exact candidate evidence. Trading remains stopped if previously stopped; no live orders were authorized and trading intent was not changed.');
            } catch (error) {
                this.log('error', `Candidate approval failed: ${error.message}`);
                await interaction.editReply('Review processing failed. A saved decision, if present, remains authoritative; no live orders were authorized.').catch(() => {});
            }
        });
        this._liveApprovalTimer = setInterval(async () => {
            if (this._liveApprovalBusy || !this.connected || !this.masterId) return;
            this._liveApprovalBusy = true;
            try {
                const report = JSON.parse(await fs.readFile(this._liveCandidateApprovals.reportPath, 'utf8'));
                await this._liveCandidateApprovals.notifyFromReport(report);
            } catch (error) {
                if (error.code !== 'ENOENT') {
                    this._liveApprovalLastError = error.message;
                    this.log('warn', `Candidate review notification unavailable: ${error.message}`);
                }
            } finally { this._liveApprovalBusy = false; }
        }, 5 * 60_000);
        this._liveApprovalTimer.unref?.();
    }

    async _handleImagineInteraction(interaction) {
        const isCommand = interaction.isChatInputCommand?.() && interaction.commandName === 'imagine';
        const isImagineButton = interaction.isButton?.() && /^soma-imagine:/.test(interaction.customId || '');
        if (!isCommand && !isImagineButton) return { handled: false };
        await interaction.deferReply({ ephemeral: true });
        const allowedIds = new Set([this.masterId,
            ...(process.env.DISCORD_ADMIN_IDS || '').split(',')].map(id => String(id || '').trim()).filter(Boolean));
        if (!allowedIds.has(String(interaction.user?.id || ''))) {
            await interaction.editReply('Only the configured Discord owner or administrator can use /imagine.');
            return { handled: true, accepted: false };
        }
        const channel = interaction.channel || (this.client?.channels?.fetch
            ? await this.client.channels.fetch(interaction.channelId).catch(() => null) : null);
        if (!channel?.send) {
            await interaction.editReply('I could not access this Discord channel. No image job started.');
            return { handled: true, accepted: false };
        }
        const send = payload => channel.send(payload);
        const onProgress = count => interaction.editReply(`🎨 Rendered ${count}/4 images. I’ll post the gallery here when all four pass validation.`);
        let run;
        try {
            if (isCommand) {
                const prompt = interaction.options?.getString?.('prompt', true);
                run = this.imagineGallery.enqueue(() => this.imagineGallery.create({
                    prompt, userId: interaction.user?.id, channelId: interaction.channelId,
                    requestId: interaction.id, send, onProgress
                }));
            } else {
                run = this.imagineGallery.handleButton({ customId: interaction.customId,
                    userId: interaction.user?.id, channelId: interaction.channelId,
                    messageId: interaction.message?.id, requestId: interaction.id, send, onProgress });
            }
            await interaction.editReply('🎨 Working on your images. I’ll post the verified result here.').catch(() => {});
            const result = await run;
            if (result?.accepted === false) {
                await interaction.editReply(result.reason).catch(() => {});
            } else {
                const receipt = result?.receiptPath ? ` Receipt: \`${path.basename(result.receiptPath)}\`.` : '';
                await interaction.editReply(`🎨 Image ${isCommand ? 'gallery' : 'request'} delivered in this channel.${receipt}`).catch(() => {});
            }
            return { handled: true, result };
        } catch (error) {
            await interaction.editReply(`⚠️ Image request failed: ${error.message}`).catch(() => {});
            return { handled: true, error: error.message };
        }
    }

    _isSovereignOperator(msg) {
        const authorId = String(msg?.author?.id || '');
        if (!authorId) return false;
        const configuredAdminIds = (process.env.DISCORD_ADMIN_IDS || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        return Boolean(
            (this.masterId && authorId === String(this.masterId)) ||
            (this.ownerUserId && authorId === String(this.ownerUserId)) ||
            (configuredAdminIds.length > 0 && configuredAdminIds.includes(authorId))
        );
    }

    async _handleSourceInspection(msg, text) {
        if (!this._sourceInspectionsByChannel) {
            this._sourceInspectionsByChannel = new Map();
        }
        const channelId = `${msg.guildId || 'DM'}:${msg.channelId || 'dm'}:${msg.author?.id || ''}`;
        const prev = this._sourceInspectionsByChannel.get(channelId);
        const isInspection = isDiscordSourceInspection(text, Boolean(prev?.filename && Date.now() - prev.lastInspectedAt < 15 * 60_000));
        if (!isInspection) return { handled: false };

        if (!this._isSovereignOperator(msg)) {
            await msg.reply('Access denied: source inspection is restricted to the sovereign owner ID.');
            return { handled: true, success: false, error: 'unauthorized' };
        }

        const match = String(text).match(/\b([\w.-]+\.(?:[cm]?js|jsx|tsx?|py|css|html?|md|txt))\b/i);
        const filename = match ? match[1] : prev?.filename;
        if (!filename) return { handled: false };

        try {
            const executor = this.system?.agenticExecutor;
            if (executor?.inspectionRoot && executor.forkReadOnlyInspection) {
                const host = executor.forkReadOnlyInspection();
                const result = await host.execute(createInspectionGoal(`Read ${filename}`));
                if (result.state === 'completed' && result.verification?.passed === true) {
                    this._sourceInspectionsByChannel.set(channelId, { filename, lastInspectedAt: Date.now() });
                }
                rememberDiscordInspection(this, msg, text, result, executor.inspectionRoot);
                await msg.reply(result.result || result.summary || result.error || 'Source read did not complete.');
                return { handled: true, success: result.state === 'completed' && result.verification?.passed === true, result };
            }
            const execute = (name, args) => this._executeRegistryTool(name, args);

            const inspected = await inspectDiscordSource({
                root: process.cwd(),
                filename,
                query: text,
                execute
            });

            this._sourceInspectionsByChannel.set(channelId, { filename, lastInspectedAt: Date.now() });
            rememberDiscordInspection(this, msg, text, { done: true, state: 'completed', summary: inspected.reply,
                observations: [{ tool: 'read_file', args: { path: inspected.path }, outcome: { ok: true }, receiptId: inspected.receipt?.id,
                    result: { path: inspected.path } }] }, process.cwd());
            await msg.reply(inspected.reply);
            return { handled: true, success: true, inspected };
        } catch (err) {
            await msg.reply(`Source inspection error: ${err.message}`);
            return { handled: true, success: false, error: err.message };
        }
    }

    async _handleIncomingMessage(msg) {
        // 1. Check for Sovereign Shell Commands (!run)
        if (msg.content.startsWith('!run ') || msg.content.startsWith('!cmd ')) {
            return await this._handleRemoteShell(msg);
        }

        // 1b. Check for master setup
        if (msg.content === '!setup master') {
            if (!this._isSovereignOperator(msg)) return await msg.reply('Access denied. Configure the Discord owner locally; chat cannot claim ownership.');
            this.masterId = msg.author.id;
            await this._saveState();
            return await msg.reply(`👑 **Sovereign Master Registered:** Set masterId to <@${this.masterId}> (${msg.author.username}).`);
        }

        // 2. Check for Voice Toggle
        if (msg.content === '!voice on') {
            if (!this._isSovereignOperator(msg)) return await msg.reply('Access denied. Voice settings require the configured owner.');
            this.voiceEnabled = true;
            await this._saveState();
            return await msg.reply("🎙️ **Paula Voice Notes:** ENABLED. I will now attach audio to my responses.");
        }
        if (msg.content === '!voice off') {
            if (!this._isSovereignOperator(msg)) return await msg.reply('Access denied. Voice settings require the configured owner.');
            this.voiceEnabled = false;
            await this._saveState();
            return await msg.reply("🎙️ **Paula Voice Notes:** DISABLED.");
        }

        const content = msg.content.replace(this.botMention, '').trim();
        const directMessage = !msg.guildId || msg.guildId === 'DM';
        this.log('info', directMessage ? 'Incoming private Discord message' : `📩 Incoming from ${msg.author.username}: ${content.substring(0, 50)}...`);

        // Gather multi-turn runningHistory & admin authority
        const captured = await captureDiscordTurnHistory(msg, { client: this.client, botMention: this.botMention });
        const runningHistory = captured.messages;
        this.lastHistoryCapture = { status: captured.status, count: runningHistory.length,
            ownReplies: runningHistory.filter(item => item.isSelf).length, error: captured.error || null };
        if (captured.status === 'failed') this.log('warn', `Discord history fetch failed: ${captured.error}`);

        const authorName = (msg.author?.username || '').toLowerCase();
        const isAdmin = this._isSovereignOperator(msg);
        if (isAdmin && !directMessage) {
            try { this.system?.curiosityMind?.noteBarryContact?.({ channel: 'discord', text: content }); } catch { /* non-critical */ }
        }

        // 2b. Check for Source Inspection
        const inspectionResult = await this._handleSourceInspection(msg, content);
        if (inspectionResult?.handled) {
            await this._recordDiscordInteraction({ type: 'inspection', content, authorId: msg.author.id });
            this.metrics.tasksCompleted++;
            return;
        }

        // 3. Check for dedicated Discord Commands / Tool Executions
        const commandResult = await this._handleDiscordCommand(msg, content, { runningHistory, isAdmin: this._isSovereignOperator(msg), author: authorName });
        if (commandResult?.handled) {
            await this._recordDiscordInteraction({ type: 'command', content, authorId: msg.author.id });
            this.metrics.tasksCompleted++;
            return;
        }

        // 4. Handle SOMA-Vision (Attachments)
        let visualContext = "";
        const hasImageAttachment = [...(msg.attachments?.values?.() || [])]
            .some(isDiscordImageAttachment);
        if (hasImageAttachment) {
            visualContext = await this._processAttachments(msg);
            if (!visualContext) {
                await msg.reply('I received your image, but image analysis failed. I cannot describe it reliably yet.');
                return;
            }
        }

        // Typing indicator for "biological" feel
        await msg.channel.sendTyping();

        // 6. Build verified operational context (so SOMA grounds status questions on reality)
        let operationalContext = "";
        if (needsDiscordOperationalContext(content) || /\b(?:check|read|show|view|any)\s+(?:the\s+)?(?:logs?|errors?|warnings?|crashes?)\b/i.test(content)) {
            try {
                const mem = process.memoryUsage();
                const uptimeSec = Math.floor(process.uptime());
                const kernel = this.system?.asiKernel?.getStatus?.();
                const goals = this.system?.goalPlanner?.goals instanceof Map ? [...this.system.goalPlanner.goals.values()] : [];
                const activeGoals = goals.filter(g => g.status === 'active' || g.status === 'executing');
                operationalContext = [
                    `System Uptime: ${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`,
                    `Heap Used: ${(mem.heapUsed / 1024 / 1024).toFixed(1)}MB / Total: ${(mem.heapTotal / 1024 / 1024).toFixed(1)}MB`,
                    `Active Executive Goals: ${activeGoals.length} (${activeGoals.map(g => g.title || g.id).join(', ') || 'none'})`,
                    `RSI Status: ${kernel?.lastResult || 'unavailable; no verified cycle status'}`
                ].join('\n');
            } catch {}
        }
        if (/\b(?:reverse[ -]?engineer|\bREA\b)\b/i.test(content)) {
            operationalContext += `${operationalContext ? '\n' : ''}Verified REA capability: ${reaCapabilityStatement(this.system)} Do not describe this as theoretical or deny repository access.`;
        }

        const requestId = msg.id;
        let controller;
        let heartbeat;
        if (requestId) {
            this.conversationJobs.receive({ id: requestId, messageId: requestId, channelId: msg.channelId, authorId: msg.author.id, content });
            if (!this.conversationJobs.claim(requestId)) return;
            controller = new AbortController();
            this._conversationAbortControllers.set(requestId, { controller, channelId: msg.channelId, userId: msg.author.id });
            heartbeat = setInterval(() => this.conversationJobs.heartbeat(requestId), 20000);
            heartbeat.unref?.();
        }
        try {
            if (!this.brain) {
                throw new Error('SomaBrain not linked to DiscordArbiter');
            }

            // 🧠 CROSS-ORBITAL REASONING
            // SOMA uses her unified nervous system to process the Discord query
            const result = await this._askBrain(content, {
                source: 'discord',
                author: msg.author.username,
                userId: msg.author.id,
                messageId: msg.id,
                channelId: msg.channelId,
                guildId: msg.guildId || 'DM',
                visualContext: visualContext, // Pass CLIP analysis to brain
                runningHistory,
                historyCapture: this.lastHistoryCapture,
                selfUserId: this.client?.user?.id,
                requestId,
                signal: controller?.signal,
                onCouncilProgress: progress => requestId && this.conversationJobs.progress(requestId, progress),
                isAdmin,
                operationalContext,
                mode: 'fast' // Discord should be snappy
            });

            const reply = result.response || result.text || "I am processing your request but cannot formulate a verbal response at this time.";
            if (controller?.signal.aborted) { this.conversationJobs.cancel(requestId); return; }
            
            // 🎙️ PAULA VOICE SYNTHESIS
            let voiceFile = null;
            if (this.voiceEnabled && reply.length < 500) { // Limit length for speed
                voiceFile = await this._synthesizeVoice(reply);
            }

            const chunks = reply.match(/[\s\S]{1,1900}/g) || [];
            if (requestId) this.conversationJobs.markDeliveryIntent(requestId, { outboxChunks: chunks, expectedChunkCount: chunks.length,
                lookupOffer: isAdmin ? proposedPublicLookup(content, reply) : null });
            for (let i = 0; i < chunks.length; i++) {
                const sent = await msg.reply({ content: chunks[i], files: i === chunks.length - 1 && voiceFile ? [voiceFile] : [],
                    allowedMentions: { parse: [] },
                    ...(requestId ? { nonce: createHash('sha256').update(`${requestId}:${i}`).digest('hex').slice(0, 24), enforceNonce: true } : {}) });
                if (requestId) {
                    if (!sent?.id) throw new Error('Discord did not return a reply receipt');
                    this.conversationJobs.markDeliveryProgress(requestId, sent.id);
                }
            }
            if (requestId) this.conversationJobs.complete(requestId);

            // Cleanup voice file
            if (voiceFile) await fs.unlink(voiceFile.attachment).catch(() => {});

            // 🎯 Autonomous followthrough: If brain emitted a queued goal from conversation, dispatch immediately
            if (result?.queuedGoal && isAdmin) {
                // A model tag proposes work; the human request still supplies
                // authority and must pass the same intake/preflight as commands.
                if (interactiveAgenticBridge.isDirective(content, { runningHistory })) {
                    await this._handleAdminOperationalAction(msg, content, { runningHistory });
                }
            }

            this.metrics.tasksCompleted++;
        } catch (err) {
            if (requestId) this.conversationJobs.fail(requestId, err.message);
            this.log('error', 'Discord response failed', { error: err.message });
            await msg.reply(`Conversation failed: ${err.message}. No task completion is established.`).catch(() => {});
        } finally {
            clearInterval(heartbeat);
            if (requestId) this._conversationAbortControllers.delete(requestId);
        }
    }

    /** Analyze a Discord upload with the same local VLM used by Command Bridge. */
    async _processAttachments(msg) {
        const image = [...(msg.attachments?.values?.() || [])]
            .find(isDiscordImageAttachment);
        if (!image) return "";

        this.log('info', `👁️ Analyzing image attachment: ${image.name}`);
        const mimeType = String(image.contentType || (/\.jpe?g$/i.test(image.name || '') ? 'image/jpeg'
            : /\.webp$/i.test(image.name || '') ? 'image/webp'
                : /\.gif$/i.test(image.name || '') ? 'image/gif' : 'image/png')).toLowerCase();
        const extension = mimeType.includes('jpeg') ? '.jpg' : mimeType.includes('webp') ? '.webp'
            : mimeType.includes('gif') ? '.gif' : '.png';
        const directory = path.join(process.cwd(), '.soma', 'vision_temp', 'discord');
        const tempPath = path.join(directory, `${randomUUID()}${extension}`);
        try {
            const url = new URL(image.url);
            const trustedDiscordHost = /(?:^|\.)(?:discordapp\.(?:com|net)|discord\.(?:com|net|gg))$/i.test(url.hostname);
            if (!(url.protocol === 'https:' && trustedDiscordHost) && url.protocol !== 'data:')
                throw new Error('Image attachment URL is outside Discord media');
            if (Number(image.size || 0) > 12 * 1024 * 1024 || (url.protocol === 'data:' && image.url.length > 17 * 1024 * 1024))
                throw new Error('Image exceeds 12 MB');
            const response = await fetch(image.url, { signal: AbortSignal.timeout(20000) });
            if (!response.ok) throw new Error(`Image download returned ${response.status}`);
            if (Number(response.headers.get('content-length') || 0) > 12 * 1024 * 1024)
                throw new Error('Image exceeds 12 MB');
            const bytes = Buffer.from(await response.arrayBuffer());
            if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error('Image is empty or exceeds 12 MB');
            await fs.mkdir(directory, { recursive: true });
            await fs.writeFile(tempPath, bytes);
            let result;
            try {
                result = await this.attachmentAnalyzer(tempPath, { mimeType, prompt: msg.content || 'Describe this image.',
                    priority: 'human', source: 'discord-image-upload', auditSource: 'discord-image-upload' });
            } catch (localError) {
                if (this.vision?.detectObjects && this.vision?.buildNaturalDescription) {
                    const objects = await this.vision.detectObjects(tempPath);
                    result = { summary: this.vision.buildNaturalDescription(objects) };
                } else {
                    this.log('warn', `Primary attachment analysis failed (${localError.message}), attempting fallback analysis...`);
                    try {
                        const fastModel = await this.selectVisionModel().catch(() => null);
                        if (fastModel) {
                            result = await this.attachmentAnalyzer(tempPath, { mimeType, prompt: 'Describe what you see in this image.', model: fastModel, priority: 'human' });
                        }
                    } catch (fallbackErr) {
                        this.log('warn', `Fallback attachment analysis failed: ${fallbackErr.message}`);
                    }
                }
            }
            let summary = String(result?.summary || '').trim();
            if (!summary || /could not confidently describe/i.test(summary)) {
                if (result?.objects?.length > 0) {
                    summary = `Visible objects: ${result.objects.join(', ')}`;
                } else if (result?.raw && result.raw.length > 20) {
                    summary = String(result.raw).slice(0, 500);
                } else {
                    throw new Error('Vision model returned no reliable description');
                }
            }
            const visibleText = String(result?.ocrText || '').trim();
            this.log('info', `👁️ Vision Result: ${summary.slice(0, 180)}`);
            return `[SOMA-VISION: Uploaded image ${JSON.stringify(image.name || 'image')}. Visible content: ${summary.slice(0, 1600)}${visibleText ? ` Visible text: ${visibleText.slice(0, 500)}` : ''}]`;
        } catch (e) {
            this.log('warn', `Vision processing failed: ${e.message}`);
        } finally {
            await fs.unlink(tempPath).catch(() => {});
        }
        return "";
    }

    /**
     * Sovereign Remote Shell: Execute commands on home machine
     */
    async _handleRemoteShell(msg) {
        // SECURITY GATE
        if (!this.masterId) {
            this.log('warn', `🛑 Shell command rejected: masterId not set. Caller: ${msg.author.id}`);
            return await msg.reply("🛑 **Sovereign Gate Locked:** I don't know my Master yet. Use `!setup master` first.");
        }

        if (msg.author.id !== this.masterId) {
            this.log('warn', `🛑 Unauthorized shell access attempt by ${msg.author.username} (${msg.author.id})`);
            return await msg.reply("❌ **Access Denied.** Only my Sovereign Architect can issue direct shell commands.");
        }

        const command = msg.content.replace(/^!(run|cmd)\s+/, '').trim();
        this.log('info', `🛡️ Executing Sovereign Command: ${command}`);

        await msg.react('⏳');

        try {
            const { stdout, stderr } = await execAsync(command, { timeout: 30000 });
            const output = (stdout + (stderr ? `\nERR: ${stderr}` : '')).trim();
            
            if (!output) {
                await msg.reply("✅ Command executed (no output).");
            } else if (output.length > 1900) {
                const tempFile = path.join(process.cwd(), '.soma', 'cmd_output.txt');
                await fs.writeFile(tempFile, output);
                await msg.reply({
                    content: "📦 **Output too large, attached as file:**",
                    files: [new AttachmentBuilder(tempFile)]
                });
                await fs.unlink(tempFile).catch(() => {});
            } else {
                await msg.reply(`\`\`\`\n${output}\n\`\`\``);
            }
            await msg.react('✅');
        } catch (err) {
            await msg.reply(`❌ **Execution Error:**\n\`\`\`\n${err.message}\n\`\`\``);
            await msg.react('❌');
        }
    }

    /**
     * SOMA-Siren: Synthesize Paula's voice
     */
    async _synthesizeVoice(text) {
        this.log('info', `🎙️ Synthesizing voice for: "${text.substring(0, 30)}..."`);
        try {
            const response = await fetch('http://localhost:8081/tts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text })
            });

            if (!response.ok) throw new Error(`TTS API error: ${response.status}`);

            const buffer = await response.arrayBuffer();
            const tempPath = path.join(process.cwd(), '.soma', `voice_${Date.now()}.wav`);
            await fs.writeFile(tempPath, Buffer.from(buffer));

            return new AttachmentBuilder(tempPath, { name: 'soma_paula.wav' });
        } catch (e) {
            this.log('warn', `Voice synthesis failed: ${e.message}`);
            return null;
        }
    }

    async monitorChannel(channelId, enable = true) {
        if (enable) {
            this.monitoredChannels.add(channelId);
        } else {
            this.monitoredChannels.delete(channelId);
        }
        await this._saveState();
        return { success: true, monitored: Array.from(this.monitoredChannels) };
    }

    async _recordDiscordInteraction(event = {}) {
        const personal=Boolean(this.system?.personalContinuityEngine)&&(!event.msg?.guildId||event.msg.guildId==='DM');
        const write = async () => {
            const state = await this._readActivityState();
            const row = { id: randomUUID(), createdAt: Date.now(),
                channelId: event.msg?.channelId || event.channelId || null,
                authorId: event.msg?.author?.id || event.authorId || null,
                action: event.action || event.type || 'interaction', status: event.status || 'observed',
                content: personal?'':redactText(String(event.content || '')).slice(0, 1000),
                reply: personal?'':redactText(String(event.reply || '')).slice(0, 1900), metadata: personal?{contentOmitted:true}:event.metadata || null };
            state.replies = [...(state.replies || []), row].slice(-200);
            this._activityState = state;
            if (this.activityStatePath) atomicWriteJson(this.activityStatePath, state, { backup: true });
        };
        const pending = (this._interactionWrites || Promise.resolve()).then(write);
        this._interactionWrites = pending.catch(() => {});
        return pending;
    }

    async _readActivityState() {
        return this.activityStatePath ? readJsonWithRecovery(this.activityStatePath, this._activityState)?.value || this._activityState : this._activityState;
    }

    async readMessages(channelId, limit = 10) {
        if (!this.client || !channelId) return [];
        try {
            const channel = await this.client.channels.fetch(channelId).catch(() => null);
            if (!channel?.messages) return [];
            const messages = await channel.messages.fetch({ limit }).catch(() => null);
            if (!messages) return [];
            return [...messages.values()].map(m => ({
                id: m.id,
                authorId: m.author?.id,
                username: m.author?.username,
                content: m.content || '',
                createdAt: m.createdTimestamp
            }));
        } catch {
            return [];
        }
    }

    async _channelHasBeeContext(msg) {
        try {
            const prior = typeof this.readMessages === 'function' ? await this.readMessages(msg?.channelId) : [];
            return Array.isArray(prior) && prior.some(m => /\b(?:breezy|bee)\b/i.test(m?.content || ''));
        } catch {
            return false;
        }
    }

    async _handleBreezyPaperBacktest(msg, text) {
        const store = this.system?.executionJobStore;
        const registry = this.system?.toolRegistry;
        if (!store || !registry) {
            const errorMsg = 'Paper backtest tool or execution store is unavailable. No job was started.';
            await msg.reply(errorMsg).catch(() => {});
            return { handled: true, error: errorMsg };
        }
        try {
            const { job, run } = queueBreezyBacktest({
                store,
                registry,
                request: text,
                channelId: msg.channelId,
                messageId: msg.id,
                onTerminal: async (completedJob, result) => {
                    if (completedJob?.status === 'completed') {
                        await msg.reply(`✅ Breezy paper-backtest job **${completedJob.jobId}** completed: ${completedJob.summary}`).catch(() => {});
                    } else if (completedJob) {
                        await msg.reply(`⚠️ Breezy paper-backtest job **${completedJob.jobId}** failed: ${completedJob.summary}`).catch(() => {});
                    }
                }
            });
            const replyText = `Created Breezy paper-backtest job \`${job.jobId}\`. State: ${job.status || 'queued'}`;
            await msg.reply(replyText).catch(() => {});
            return { handled: true, job, run };
        } catch (err) {
            await msg.reply(`⚠️ Failed to queue Breezy backtest: ${err.message}`).catch(() => {});
            return { handled: true, error: err.message };
        }
    }

    async _handleDiscordCommand(msg, content, context = {}) {
        const text = String(content || '').trim();
        if (!text) return { handled: false };
        if (typeof context === 'string') context = { visualContext: context };
        context = { ...context, isAdmin: this._isSovereignOperator(msg) };
        const last = context.runningHistory?.at(-1);
        if (requestsSomaRsiInspection(text)) {
            return interactiveAgenticBridge.handleDiscordDirective(msg, text, {...context, system:this.system}, somaRsiInspection);
        }
        if (context.isAdmin && last?.isSelf && last.authorId === this.client?.user?.id) {
            const inspection = this.conversationJobs?.confirmRsiInspection?.({channelId:msg.channelId,
                authorId:msg.author.id, replyId:last.id, messageId:msg.id, text});
            if (inspection?.state === 'dispatch') {
                return interactiveAgenticBridge.handleDiscordDirective(msg, text, {...context, system:this.system, inspectionOfferId:inspection.id}, somaRsiInspection);
            }
            if (inspection) {
                await msg.reply(inspection.state === 'expired' ? 'That source-review offer expired. No files were read.' : 'That review was already accepted. I did not start another.');
                return {handled:true};
            }
            const offer = this.conversationJobs?.respondToLookup?.({channelId:msg.channelId, authorId:msg.author.id,
                replyId:last.id, messageId:msg.id, text});
            if (offer?.dispatch) {
                const query = offer.focus ? `${offer.query}: ${offer.focus}` : offer.query;
                const task = publicLookupTask(offer.topic, query, text);
                return interactiveAgenticBridge.handleDiscordDirective(msg, text, {...context, system:this.system, lookupOfferId:offer.id}, task);
            }
            if (offer) {
                const reply = offer.state === 'offered' ? `I'll focus on ${offer.focus}. Ready when you are.`
                    : offer.state === 'cancelled' ? 'Lookup cancelled.' : offer.state === 'accepted' ? 'That lookup was already accepted. No second job was started.'
                    : 'That lookup cannot be confirmed. No job was started.';
                const sent = await msg.reply(reply);
                if (offer.state === 'offered') this.conversationJobs.linkFocusReply(offer.id,offer.focus,sent?.id);
                return {handled:true};
            }
        }
        const dailyReview = await handleDailyReview(this, msg, text);
        if (dailyReview.handled) return dailyReview;
        if (/^(?:what|which) tools (?:do you (?:already )?have|are available)[?!.]*$/i.test(text)) {
            if (!context.isAdmin) {
                await msg.reply('Tool inventory requires the configured Discord owner or administrator.');
                return { handled: true, blocked: true };
            }
            const tools = this.system?.agenticExecutor?._getToolCollection?.({});
            const names = tools ? [...tools.keys()] : [];
            await msg.reply(names.length ? `Available executor tools: ${names.slice(0, 50).join(', ')}. No tool was executed.`
                : 'No executor tool inventory is available on this surface. No tool was executed.');
            return { handled: true };
        }
        const cancelled = await handleCancellation(this, msg, text);
        if (cancelled.handled) return cancelled;
        const review = await handleSocialReview(this, msg, text);
        if (review.handled) return review;
        const inspectedSource = await this._handleSourceInspection(msg, text);
        if (inspectedSource.handled) return inspectedSource;
        const testRequest = parseTestExecutionRequest(text);
        const testContext = { ...context, system: this.system, userId: msg.author?.id, selfUserId: this.client?.user?.id };
        const boundTest = interactiveAgenticBridge.resolveTask(text, testContext);
        if (boundTest?.conversationalLookup || (boundTest?.kind === 'verification' && !boundTest.needsClarification)) {
            return interactiveAgenticBridge.handleDiscordDirective(msg, text, testContext);
        }
        const rsiFollowup = context.isAdmin && /^(?:so\s+)?(?:it['’]?s not working|rsi is a challenge)[.!?]*$/i.test(text)
            && (await this._readActivityState()).replies?.some(row => row.channelId === msg.channelId && row.authorId === msg.author?.id
                && row.action === 'grounded_improvement_status' && Date.now() - row.createdAt < 10 * 60_000);
        if (rsiFollowup) {
            await msg.reply(improvementStatusReply(this.system || {}));
            return { handled: true };
        }
        if (isDiscordImprovementStatusRequest(text) || isDiscordWorkStatusRequest(text)) {
            if (!context.isAdmin) {
                await msg.reply('Access denied. Operational work records require the configured owner ID.');
                return { handled: true };
            }
            const reply = isDiscordImprovementStatusRequest(text) ? improvementStatusReply(this.system || {})
                : isDiscordStatusOrCapabilityQuestion(text) && /\b(?:able|capable|can you)\b/i.test(text)
                    ? await this._buildStateAwareStatusReply(text, msg)
                    : await this._buildOwnWorkReply(text, msg);
            await msg.reply(reply);
            await this._recordDiscordInteraction({ msg, content: text, reply,
                action: isDiscordImprovementStatusRequest(text) ? 'grounded_improvement_status' : 'grounded_work_status', status: 'posted' });
            return { handled: true };
        }

        if (isDiscordBridgeDiagnostic(text, { runningHistory: context.runningHistory,
            userId: msg.author?.id, selfUserId: this.client?.user?.id })) {
            if (!this._isSovereignOperator(msg)) {
                await msg.reply('Bridge diagnostics require the configured Discord owner or administrator. No check was run.');
                return { handled: true, blocked: true };
            }
            const result = await runDiscordBridgeDiagnostic({ system: this.system, request: text,
                channelId: msg.channelId, messageId: msg.id, userId: msg.author.id });
            await msg.reply(result.summary);
            return { handled: true, result };
        }

        if (testRequest) return interactiveAgenticBridge.handleDiscordDirective(msg, text, testContext);

        // Repository links and follow-ups require a real source read before any
        // claim about code or capabilities reaches the conversational model.
        const channelId = msg.channelId || msg.channel?.id;
        const directRepository = parseGitHubRepositoryUrl(text);
        const comparisonEvidenceDir = this._repositoryEvidenceDir || path.join(process.cwd(), 'data', 'knowledge', 'evidence');
        const channelKey = channelId && createHash('sha256').update(String(channelId)).digest('hex').slice(0, 20);
        const repositoryStatePath = channelKey && path.join(comparisonEvidenceDir, `repo-context-channel-${channelKey}.json`);
        if (channelId && directRepository) {
            this._repoContext ||= new Map();
            this._repoContext.set(channelId, { url: directRepository.url, at: Date.now() });
            await fs.mkdir(comparisonEvidenceDir, { recursive: true });
            await fs.writeFile(repositoryStatePath, JSON.stringify({ url: directRepository.url, at: Date.now() }));
        }
        const durableRepository = repositoryStatePath
            ? await fs.readFile(repositoryStatePath, 'utf8').then(JSON.parse).catch(() => null) : null;
        const remembered = (channelId && this._repoContext?.get(channelId)) || durableRepository;
        const history = context.runningHistory || [];
        const repositoryHistory = !resolveRepositoryTurn('read the repo', history)
            && remembered && Date.now() - remembered.at < 24 * 60 * 60 * 1000
            ? [...history, { role: 'user', content: remembered.url }] : history;
        const comparisonStatePath = channelKey && path.join(comparisonEvidenceDir,
            `repo-comparison-channel-${channelKey}.json`);
        const priorComparison = comparisonStatePath
            ? await fs.readFile(comparisonStatePath, 'utf8').then(JSON.parse).catch(() => null) : null;
        const comparisonStore = this._repositoryJobStore || this.system?.executionJobStore
            || (this._repositoryJobStore = new ExecutionJobStore({ jobsDir: path.join(comparisonEvidenceDir, 'jobs'),
                outboxDir: path.join(comparisonEvidenceDir, 'outbox'), eventsDir: path.join(comparisonEvidenceDir, 'events') }));
        const comparisonRequested = isRepositoryComparisonRequest(text);
        const comparisonFollowup = /\b(?:comprehensive look|just execute it|figure anything out|how(?:'s| is) (?:it|the comparison)|status of (?:it|the comparison))\b/i.test(text);
        if ((comparisonRequested || comparisonFollowup) && priorComparison && !directRepository) {
            if (context.isAdmin !== true) {
                await msg.reply('Repository architecture comparison status requires the configured Discord owner or administrator.');
                return { handled: true, blocked: true };
            }
            const previousJob = reconcileInterruptedRepositoryComparison(comparisonStore,
                priorComparison.jobId && comparisonStore.getJob(priorComparison.jobId));
            const currentRepo = resolveRepositoryTurn(text, repositoryHistory);
            if (previousJob && (!comparisonRequested || previousJob.status !== 'failed')
                && (!currentRepo || currentRepo.fullName === previousJob.metadata?.repository)
                && (!comparisonRequested || Date.now() - previousJob.createdAt < 60 * 60 * 1000)) {
                await msg.reply(previousJob.status === 'completed' && priorComparison.response
                    ? priorComparison.response : repositoryComparisonStatus(previousJob));
                return { handled: true, result: { jobId: previousJob.jobId, receiptId: previousJob.metadata?.receiptId || null } };
            }
            const saved = priorComparison.evidencePath
                ? await fs.readFile(priorComparison.evidencePath, 'utf8').then(JSON.parse).catch(() => null) : null;
            if (saved?.status === 'completed' && (!comparisonRequested
                || Date.now() - Date.parse(saved.completedAt) < 60 * 60 * 1000)
                && (!remembered?.url
                || saved.repository === parseGitHubRepositoryUrl(remembered.url)?.fullName)
                && (!comparisonRequested || !resolveRepositoryTurn(text, repositoryHistory)
                || saved.repository === resolveRepositoryTurn(text, repositoryHistory)?.fullName)) {
                await msg.reply(priorComparison.response);
                return { handled: true, result: { receiptId: saved.receiptId, evidencePath: priorComparison.evidencePath } };
            }
        }
        if (comparisonRequested) {
            const repository = resolveRepositoryTurn(text, repositoryHistory);
            if (repository) {
                if (context.isAdmin !== true) {
                    await msg.reply('Repository architecture comparisons require the configured Discord owner or administrator. No job was created.');
                    return { handled: true, blocked: true };
                }
                try {
                    const { job, run } = startRepositoryComparisonJob({ repository, store: comparisonStore,
                        source: 'discord_repository_comparison',
                        metadata: { sourceChannelId: channelId, sourceMessageId: msg.id || null },
                        fetchImpl: this._repositoryFetch, evidenceDir: comparisonEvidenceDir, autoStart: false,
                        onComplete: async (finished, report) => {
                            const response = report
                                ? `I compared ${report.repository} at commit ${report.commitSha.slice(0, 12)} with checked SOMA files on ${report.completedAt}. ${report.findings.map(item => `${item.topic}: ${item.finding}`).join(' ')} Saved comparison receipt: ${report.receiptId}. ${report.limits}`
                                : repositoryComparisonStatus(finished);
                            await fs.writeFile(comparisonStatePath, JSON.stringify({ jobId: job.jobId,
                                repository: repository.fullName, evidencePath: finished.metadata?.evidencePath || null,
                                response: report ? response : null }));
                            await msg.reply(response);
                        } });
                    if (comparisonStatePath) {
                        await fs.mkdir(path.dirname(comparisonStatePath), { recursive: true });
                        await fs.writeFile(comparisonStatePath, JSON.stringify({ jobId: job.jobId,
                            repository: repository.fullName, evidencePath: null, response: null }));
                    }
                    try {
                        await msg.reply(`Created repository comparison job ${job.jobId} for ${repository.fullName}. State: queued. I will report its verified result here.`);
                    } catch (deliveryError) {
                        console.warn(`[DiscordArbiter] Repository comparison acknowledgment ${job.jobId} failed: ${deliveryError.message}`);
                    }
                    run().catch(error => console.warn(`[DiscordArbiter] Repository comparison job ${job.jobId} failed: ${error.message}`));
                    return { handled: true, result: { jobId: job.jobId } };
                } catch (error) {
                    await msg.reply(`I could not complete the repository comparison: ${error.message}. No comparison receipt was created.`);
                    return { handled: true, error: error.message };
                }
            }
        }
        if (!/\b(?:trading|recursive self.improvement|\bRSI\b)\b/i.test(text) || /github\.com\//i.test(text)) {
            const inspected = await answerRepositoryTurn({ message: text, history: repositoryHistory, system: this.system,
                fetchImpl: this._repositoryFetch, evidenceDir: comparisonEvidenceDir });
            if (inspected?.handled) {
                await msg.reply(inspected.response);
                return { handled: true, result: inspected };
            }
        }
        if (isRepositoryScoutQuestion(text)) {
            await msg.reply(repositoryScoutAnswer(this.system));
            return { handled: true };
        }
        if (isRepositoryCapabilityQuestion(text)) {
            await msg.reply(`Yes. I can fetch a public GitHub repository's README and selected source files and save a read receipt. ${reaCapabilityStatement(this.system)} I have not read a repository from this message unless I give you its receipt ID.`);
            return { handled: true };
        }
        if (isReaCapabilityQuestion(text) && !/\b(?:trading|recursive self.improvement|\bRSI\b)\b/i.test(text)) {
            await msg.reply(`${reaCapabilityStatement(this.system)} A local target path or saved artifact lets me run an inspection and return an evidence ID; a GitHub link lets me read that repository's source.`);
            return { handled: true };
        }

        const asksImageCapability = /\b(?:can you|do you|are you able to|you (?:can|have)|i think (?:u|you) (?:have|can))\b.{0,70}\b(?:see|view|analy[sz]e|understand|create|make|generate|draw|visuali[sz]e)\b.{0,35}\b(?:images?|pictures?|photos?|drawings?|sketches?)\b/i.test(text)
            || /\b(?:image creation|computer vision|image visualization)\b/i.test(text);
        const hasImageAttachment = [...(msg.attachments?.values?.() || [])]
            .some(isDiscordImageAttachment);
        if (/^(?:can|could) you (?:make|create|generate|draw) (?:an? )?(?:image|picture|illustration)[?!.]*$/i.test(text)) {
            this.pendingImagePromptChannels.add(msg.channelId);
            this._pendingImagePrompts.set(msg.channelId, { userId: msg.author?.id, createdAt: Date.now() });
            await msg.reply('Yes. Tell me what image you want. I will confirm generation only after an actual image is delivered.');
            return { handled: true };
        }
        const pendingImage = this._pendingImagePrompts.get(msg.channelId);
        if (pendingImage && Date.now() - pendingImage.createdAt > 10 * 60_000) {
            this._pendingImagePrompts.delete(msg.channelId);
            this.pendingImagePromptChannels.delete(msg.channelId);
        } else if (pendingImage?.userId && pendingImage.userId === msg.author?.id && /^how about\s+(?:an?\s+)?\S/i.test(text)) {
            this._pendingImagePrompts.delete(msg.channelId);
            this.pendingImagePromptChannels.delete(msg.channelId);
            await this._replyWithGeneratedImage(msg, this._extractImagePrompt(text));
            return { handled: true };
        }
        if (asksImageCapability && !hasImageAttachment && !context.visualContext) {
            const model = await this.selectVisionModel().catch(() => null);
            const analysis = model
                ? 'Yes. I can analyze an image you attach here with my local vision model. I can analyze its visible subject, composition, colors and text.'
                : 'I have an image-analysis path, but its local vision model is unavailable right now.';
            await msg.reply(`${analysis} I can also attempt image generation from a prompt and will confirm it only after delivering an actual image. I have not seen your drawing in this message.`);
            return { handled: true, result: { visionModelAvailable: Boolean(model) } };
        }

        // 1. Image generation request
        if (/\b(?:generate|draw|paint|create|render|make)\s+(?:me\s+)?(?:an?\s+)?(?:image|illustration|picture)(?:\s+of)?\s+(.+)/i.test(text)) {
            const match = text.match(/\b(?:generate|draw|paint|create|render|make)\s+(?:me\s+)?(?:an?\s+)?(?:image|illustration|picture)(?:\s+of)?\s+(.+)/i);
            const prompt = match?.[1] || text;
            await this._replyWithGeneratedImage(msg, prompt);
            return { handled: true };
        }

        // 2. Breezy / Bee backtest request
        if (isBreezyBacktestRequest(text) || (isDirectedBacktestRequest(text) && (/\b(?:breezy|bee)\b/i.test(text) || await this._channelHasBeeContext(msg)))) {
            return await this._handleBreezyPaperBacktest(msg, text);
        }

        // 2b. General backtest request when tools are missing
        if (isDirectedBacktestRequest(text)) {
            const store = this.system?.executionJobStore;
            const registry = this.system?.toolRegistry;
            if (!store || !registry) {
                await msg.reply('Paper backtest tool or execution store is unavailable. No job was started.').catch(() => {});
                return { handled: true };
            }
        }

        // 3. MAX diagnostic request
        if (/\b(?:communicate with machine B|diagnose MAX|max reasoning leakage)\b/i.test(text)) {
            const store = this.system?.executionJobStore;
            const registry = this.system?.toolRegistry;
            if (!store || !registry?.execute) {
                await msg.reply('Diagnostic tools or execution job store unavailable. No job was started.').catch(() => {});
                return { handled: true };
            }
            const jobId = `max-diag-${Date.now()}`;
            const job = store.createJob({
                jobId,
                task: text,
                mode: 'diagnostic',
                source: 'discord',
                metadata: { sourceChannelId: msg.channelId, sourceMessageId: msg.id }
            });
            await msg.reply(`Created MAX diagnostic job \`${job.jobId}\`. State: queued`).catch(() => {});
            (async () => {
                store.updateJob(job.jobId, { status: 'executing' });
                try {
                    const res = await registry.execute('max_peer_message', { sourceJobId: job.jobId, message: text });
                    store.updateJob(job.jobId, {
                        status: 'incomplete',
                        stopReason: 'max_repair_not_performed',
                        toolsUsed: ['max_peer_message'],
                        evidence: [res?.receiptPath || 'receipt.json', 'max_diagnostic.log'],
                        summary: 'MAX peer diagnostic communication completed; no code repair performed.'
                    });
                } catch (e) {
                    store.updateJob(job.jobId, { status: 'failed', error: e.message });
                }
            })();
            return { handled: true, job };
        }

        // 4. Bee status request
        if (/^(?:!bee(?:s)?|how are the bees|bee(?:bot)? status)\b/i.test(text)) {
            const reply = await this._buildBeeTradingStatusReply();
            await msg.reply(reply).catch(() => {});
            return { handled: true };
        }

        // 4b. Grounded central paper trading status question
        if (this._isTradingStatusQuestion(text)) {
            const isOwner = typeof this._isAdminUser === 'function'
                ? this._isAdminUser(msg)
                : (context.isAdmin ?? this._isSovereignOperator(msg));
            if (!isOwner) {
                await msg.reply('Access denied. Trading ledger status requires the configured owner ID.').catch(() => {});
                return { handled: true };
            }
            const reply = await this._buildTradingStatusReply();
            await msg.reply(reply).catch(() => {});
            await this._recordDiscordInteraction({
                msg,
                content: text,
                reply,
                action: 'grounded_trading_status',
                status: 'posted'
            });
            return { handled: true };
        }

        // 5. State-aware status query
        if (/\b(?:how is (?:the|that) (?:backtest|job|run)|status of (?:the|that) (?:backtest|job))\b/i.test(text)) {
            const reply = await this._buildStateAwareStatusReply(text, msg);
            await msg.reply(reply).catch(() => {});
            return { handled: true };
        }

        // 6. Autonomous Agentic Task Directive (Devin / Manus / Warp ReAct Engine)
        if (GOAL_CORRECTION.test(text) || classifyPersistentTask(text)?.kind === 'comparison_report') {
            return this._handleAdminOperationalAction(msg, text, context);
        }
        const suppliedLists = suppliedComparisonQuestion(text);
        if (suppliedLists) {
            await msg.reply({ content: comparison.comparisonAnswer(suppliedLists), allowedMentions: { parse: [], repliedUser: false } });
            return { handled: true };
        }
        const investigation = await handleDiscordInvestigation(this, msg, text, context);
        if (investigation.handled) return investigation;
        const operational = await this._handleAdminOperationalAction(msg, text, context);
        if (operational.handled) return operational;
        if (isCodebaseInspectionRequest(text) || /^(?:can you |please )?(?:explore|list|inspect)\s+(?:other\s+)?folders\b/i.test(text)) {
            if (!context.isAdmin) {
                await msg.reply('Access denied. Repository inspection requires the configured owner ID.');
                return { handled: true };
            }
            if (isCodebaseInspectionRequest(text)) {
                const history = context.runningHistory || await this.readMessages(msg.channelId, 20);
                const project = resolveInspectionProject(text, [...history].sort((a, b) => a.createdAt - b.createdAt), { userId: msg.author?.id });
                if (!project) { await msg.reply('Which repository should I inspect: SOMA or local Stack MAX? No inspection has run yet.'); return { handled: true }; }
                const root = project === 'MAX' ? this.system?.maxBridge?.maxPath || path.resolve(process.cwd(), '..', 'MAX') : process.cwd();
                try {
                    const inspected = await inspectImprovementCodebase({ root, project, query: text });
                    await msg.reply(inspected.reply);
                    await this._recordDiscordInteraction({ msg, content: text, reply: inspected.reply, action: 'grounded_architecture_inspection', status: 'posted',
                        metadata: { inspectionId: randomUUID(), project, reads: inspected.reads, findings: inspected.findings || [] } });
                    return { handled: true, result: inspected };
                } catch (error) {
                    await msg.reply(`Inspection failed: ${redactText(error.message)}. No code changed.`);
                    return { handled: true, error: error.message };
                }
            }
            const result = await this._runVerifiedDiscordTask(text, { lane: 'direct_inspection' }, msg);
            await msg.reply(`Inspection ${result.state || 'failed'}: ${result.summary || result.error || 'No verified result'}`.slice(0, 1850));
            return { handled: true, result };
        }
        if (interactiveAgenticBridge.isDirective(text, context)) {
            const preflight = await preflightDiscordEngineering({ root: process.cwd(), request: text });
            if (!preflight.ok) { await msg.reply(preflight.reply); return { handled: true }; }
            const bridgeResult = await interactiveAgenticBridge.handleDiscordDirective(msg, text, {
                system: this.system,
                runningHistory: context.runningHistory || [],
                author: msg.author?.username,
                userId: msg.author?.id,
                selfUserId: this.client?.user?.id,
                isAdmin: context.isAdmin
            });
            if (bridgeResult?.handled) return { handled: true, result: bridgeResult };
        }

        return { handled: false };
    }

    async _askBrain(content, context = {}) {
        if (!this.brain?.processQuery) throw new Error('Discord conversation adapter is unavailable');
        return this.brain.processQuery(content, { ...context,
            operationalContext: needsDiscordOperationalContext(content) ? context.operationalContext || '' : '' });
    }

    async _recoverPendingConversationJobs() {
        if (!this.connected) return;
        for (const job of this.conversationJobs.pending()) {
            if (!this.conversationJobs.claim(job.id)) continue;
            if (!Array.isArray(job.outboxChunks) || !job.outboxChunks.length) {
                this.conversationJobs.fail(job.id, 'Conversation interrupted before a saved reply existed. Await a new user turn; never replay tool execution.', { retryable: false });
                continue;
            }
            try {
                const channel = await this.client.channels.fetch(job.channelId);
                const original = await channel.messages.fetch(job.messageId);
                const recent = await channel.messages.fetch({ limit: 100 });
                const replies = [...recent.values()].filter(row => row.author?.id === this.client.user.id && row.reference?.messageId === job.messageId);
                const ids = new Set(job.deliveredMessageIds || []);
                for (let i = ids.size; i < job.outboxChunks.length; i++) {
                    const known = replies.find(row => row.content === job.outboxChunks[i] && !ids.has(row.id));
                    const sent = known || await original.reply({ content: job.outboxChunks[i], allowedMentions: { parse: [] },
                        nonce: createHash('sha256').update(`${job.id}:${i}`).digest('hex').slice(0, 24), enforceNonce: true });
                    if (!sent?.id) throw new Error('Discord reply recovery returned no receipt');
                    ids.add(sent.id);
                    this.conversationJobs.markDeliveryProgress(job.id, sent.id);
                }
                this.conversationJobs.complete(job.id);
            } catch (error) { this.conversationJobs.fail(job.id, error.message); }
        }
    }

    _isActionableEngineeringRequest(text = '', _path = null, options = {}) {
        return !isDiscordFeedbackOrCritique(text) && (options.authorized === true || isExplicitGoalAuthorization(text) && !/^(?:yes|proceed|do it)[.!?]*$/i.test(text.trim()));
    }

    _isFileListingRequest(text) { return isFileListingRequest(text); }

    _isImageCapabilityQuestion(text = '') {
        return /^(?:can|could) you (?:make|create|generate|draw|see|analyze) (?:an? )?(?:image|picture|illustration)[?!.]*$/i.test(text);
    }

    _extractImagePrompt(text = '') { return text.replace(/^how about\s+(?:an?\s+)?/i, '').trim(); }

    _isTradingStatusQuestion(text = '') {
        const normalized = String(text || '').trim();
        if (!normalized) return false;
        if (/\b(?:can|could|will|would)\s+(?:you|u|we)\s+(?:make|place|execute|open|take|start)\b|\b(?:why|how\s+(?:can|do|would)\s+we)\b/i.test(normalized)) {
            return false;
        }
        return /^(?:!(?:pnl|trading)|trading status|bee(?:bot)? status|how are the bees|you make any positive trades yet)\b/i.test(normalized)
            || /\b(?:how\s+(?:r|are|were)\s+(?:ur|your)\s+trades?|how\s+(?:is|s)\s+(?:your|ur)\s+(?:portfolio|trading)(?:\s+doing)?|what(?:'s| is)\s+(?:your|ur)\s+(?:current\s+)?pnl)\b/i.test(normalized);
    }

    _resolveContextualPersistentTask(text, channelId, userId) { return contextualPersistentTask(this, text, channelId, userId); }

    _buildOwnWorkReply(text, msg) { return ownWorkReply(this, text, msg); }

    _handleAdminOperationalAction(msg, text, context) { return handleOperationalAction(this, msg, text, context); }

    async _queueAdminEngineeringGoal(text, pathCandidate, channelId, options = {}) {
        if (options.authorized !== true) return 'Access denied. Model-generated work requires an authorized human request.';
        if (isDiscordFeedbackOrCritique(text)) return 'That is conversational feedback. No job was created.';
        return queuePersistentTask(this, { kind: 'engineering', category: 'engineering', domain: 'software', request: text }, channelId,
            { ...options, pathCandidate });
    }

    async _executeRegistryTool(name, args) {
        if (!this.system?.toolRegistry?.execute) throw new Error('ToolRegistry is unavailable; no tool was run');
        return this.system.toolRegistry.execute(name, args, { actor: 'DiscordOperator', authorityTier: 'frontier' });
    }

    async _runVerifiedDiscordTask(text, context = {}, msg = {}) {
        const executor = this.system?.agenticExecutor;
        const store = this.system?.executionJobStore;
        if (!executor?.forkReadOnlyInspection || !store?.createJob) return { state: 'blocked', success: false, error: 'Read-only executor or durable execution store unavailable' };
        const id = `discord-inspect-${createHash('sha256').update(`${msg.channelId}:${msg.author?.id}:${msg.id || randomUUID()}`).digest('hex').slice(0, 32)}`;
        const existing = store.getJob?.(id);
        if (existing) return { ...existing, state: existing.status, success: existing.status === 'completed' && existing.verification?.passed === true };
        store.createJob({ jobId: id, task: text, mode: 'inspect', source: 'discord', metadata: { sourceChannelId: msg.channelId, sourceMessageId: msg.id, requestedById: msg.author?.id } });
        const host = executor.forkReadOnlyInspection();
        host.inspectionRoot = /\bmax(?:['’]s|s)?\b/i.test(text) ? this.system?.maxBridge?.maxPath || path.resolve(process.cwd(), '..', 'MAX') : process.cwd();
        let result;
        try {
            result = await host.execute({ id, title: text.slice(0, 120), description: text, source: 'discord_admin',
                metadata: { executionMode: 'inspect', sourceChannelId: msg.channelId } });
        } catch (error) { result = { state: 'failed', error: error.message, summary: 'Inspection failed; no verified completion.' }; }
        result ||= { state: 'incomplete', summary: 'Inspection returned no result.' };
        const success = result.state === 'completed' && result.verification?.passed === true && result.toolsUsed?.length > 0
            && result.evidence?.length > 0;
        const state = result.state === 'completed' && !success ? 'incomplete' : result.state || 'failed';
        store.updateJob(id, { ...result, status: state });
        return { ...result, state, success, jobId: id };
    }

    async _replyWithGeneratedImage(msg, prompt) {
        const store = this.system?.executionJobStore;
        const jobId = 'image-' + msg.id;
        let job = null;
        if (store?.createJob) {
            job = store.createJob({
                jobId,
                task: prompt,
                mode: 'image_generation',
                source: 'discord',
                metadata: {
                    attachmentDelivered: false,
                    sourceMessageId: msg.id,
                    sourceChannelId: msg.channelId
                }
            });
        }

        let attempts = 0;
        let result = null;
        let lastError = null;

        for (let i = 0; i < 2; i++) {
            attempts++;
            try {
                result = await imageEngine.generate({
                    prompt,
                    title: `discord-${msg.id}`,
                    skipArtDirector: false,
                    creativeCouncil: true,
                    requireRealRenderer: true,
                    provider: 'auto'
                });
                break;
            } catch (err) {
                lastError = err;
                if (/500/.test(err.message) && i === 0) {
                    continue;
                }
                break;
            }
        }

        if (!result) {
            const isTimeout = /timeout|deadline exceeded/i.test(lastError?.message || '');
            const is500 = /500/.test(lastError?.message || '');
            const stopReason = isTimeout ? 'timeout' : (is500 ? 'provider_500' : 'generation_failed');
            if (job) {
                store.updateJob(job.jobId, {
                    status: 'failed',
                    stopReason,
                    metadata: { ...store.getJob(job.jobId)?.metadata, attempts, attachmentDelivered: false }
                });
            }
            await msg.reply(`⚠️ I could not generate an image for that request: ${lastError?.message || 'provider failed'}. Tracked job: ${jobId}`).catch(() => {});
            return { success: false, error: lastError?.message };
        }

        if (result.provider === 'fallback-soma-card') {
            if (job) {
                store.updateJob(job.jobId, {
                    status: 'failed',
                    stopReason: 'renderer_unavailable',
                    metadata: { ...store.getJob(job.jobId)?.metadata, attempts, attachmentDelivered: false }
                });
            }
            await msg.reply(`⚠️ I could not generate an image: real renderer is unavailable.`).catch(() => {});
            return { success: false, error: 'renderer_unavailable' };
        }

        if (result.creativeCouncil?.approved === false || result.creativeCouncil?.subjectPresent === false) {
            if (job) {
                store.updateJob(job.jobId, {
                    status: 'failed',
                    stopReason: 'visual_mismatch',
                    metadata: { ...store.getJob(job.jobId)?.metadata, attempts, attachmentDelivered: false }
                });
            }
            await msg.reply(`⚠️ Image rejected by visual subject review.`).catch(() => {});
            return { success: false, error: 'visual_mismatch' };
        }

        try {
            const inspected = await inspectGeneratedImage(result.image?.path);
            const attachment = new AttachmentBuilder(inspected.path, { name: inspected.name });
            const sent = await msg.reply({
                content: `🎨 Generated image: "${prompt}"`,
                files: [attachment]
            });

            const delivery = verifyDiscordImageDelivery(sent, inspected);
            const subjectVerified = Boolean(result.creativeCouncil?.verified && result.creativeCouncil?.subjectPresent);

            const receiptPath = await persistImageReceipt({
                requestId: msg.id,
                prompt,
                renderer: {
                    provider: result.provider,
                    briefStatus: result.creativeBrief?.status || null,
                    subjectVerified
                },
                delivery
            }, this.imageReceiptRoot || process.cwd());

            if (sent.edit && !subjectVerified) {
                await sent.edit({
                    content: `🎨 Generated image: "${prompt}". Note: visual council could not independently verify subject presence.`
                }).catch(() => {});
            }

            if (job) {
                store.updateJob(job.jobId, {
                    status: 'completed',
                    evidence: [inspected.path, receiptPath],
                    verification: { passed: true, subjectVerified },
                    metadata: {
                        ...store.getJob(job.jobId)?.metadata,
                        attachmentDelivered: true,
                        provider: result.provider,
                        receiptPath
                    }
                });
            }
            return { success: true, inspected, delivery };
        } catch (deliveryErr) {
            if (job) {
                store.updateJob(job.jobId, {
                    status: 'failed',
                    stopReason: 'delivery_failed',
                    metadata: { ...store.getJob(job.jobId)?.metadata, attachmentDelivered: false }
                });
            }
            await msg.reply(`⚠️ Failed to deliver generated image: ${deliveryErr.message}`).catch(() => {});
            return { success: false, error: deliveryErr.message };
        }
    }

    async _buildBeeTradingStatusReply() {
        const defaultLedgerPath = path.join(process.cwd(), 'data', 'trading', 'soma_bee_ledger.json');
        const ledgerFile = this.beeLedgerPath || defaultLedgerPath;
        try {
            const raw = await fs.readFile(ledgerFile, 'utf8');
            const data = JSON.parse(raw);
            const bees = data.bees || {};
            let totalRealized = 0;
            let totalUnrealized = 0;
            let openPositionsCount = 0;
            let totalTrades = 0;
            for (const [name, bee] of Object.entries(bees)) {
                totalRealized += Number(bee.realizedPnl || 0);
                const unrealized = Number(bee.equity || 0) - Number(bee.cash || 0);
                totalUnrealized += unrealized;
                totalTrades += Number(bee.tradesCount || 0);
                if (bee.position) {
                    openPositionsCount++;
                }
            }
            const formatPnl = (val) => (val >= 0 ? `+$${val.toFixed(2)}` : `-$${Math.abs(val).toFixed(2)}`);
            const timeStr = data.lastUpdated || new Date().toISOString();
            return [
                `🐝 **BeeBot Paper Trading Status** (separate from SOMA main trading)`,
                `As of ${timeStr} UTC:`,
                `• realized P&L ${formatPnl(totalRealized)}`,
                `• unrealized P&L ${formatPnl(totalUnrealized)}`,
                `• Open positions: ${openPositionsCount} open positions`,
                `• Central SQLite has ${totalTrades} verified Bee closes`,
                `Note: BeeBots operate under isolated paper allocations; their 30-day gate is separate from main portfolio promotion.`
            ].join('\n');
        } catch (err) {
            return `⚠️ BeeBot ledger unavailable (${err.message}); separate from SOMA main trading.`;
        }
    }

    _formatTradingStatusReply(report = {}) {
        return formatCentralPaperTradingReply(report);
    }

    async _buildTradingStatusReply() {
        const report = buildCentralPaperTradingReport({
            logger: this.system?.tradeLogger || undefined
        });
        return this._formatTradingStatusReply(report);
    }

    async _buildStateAwareStatusReply(query = '', msg = {}) {
        const store = this.system?.executionJobStore;
        const lines = ['SOMA Execution Substrate Status',
            `Motor Cortex / Executor: ${this.system?.agenticExecutor ? 'Online (SomaAgenticExecutor)' : 'Unavailable'}.`,
            `Task planner: ${(this.goalPlanner || this.system?.goalPlanner)?.createGoal ? 'available' : 'unavailable'}.`,
            'A status inquiry does not start work.'];
        if (!store?.listJobs) lines.push('Execution store is unavailable to query recent jobs.');
        const jobs = store?.listJobs?.({ limit: 100 }) || [];
        const channelId = msg?.channelId;
        const matching = jobs.filter(job => !channelId || job.metadata?.sourceChannelId === channelId).find(job => {
            if (channelId && job.metadata?.sourceChannelId === channelId) return true;
            if (/breezy|backtest/i.test(query) && job.metadata?.taskKind === 'bee_paper_backtest') return true;
            if (/max/i.test(query) && job.toolsUsed?.includes('max_peer_message')) return true;
            return false;
        });

        if (!matching) {
            const goals = [...((this.goalPlanner || this.system?.goalPlanner)?.goals?.values?.() || [])]
                .filter(goal => !channelId || goal.metadata?.sourceChannelId === channelId).slice(-3);
            for (const goal of goals) lines.push(`[Job: \`${goal.id}\` | State: \`${goal.status}\`] Recorded goal state, not independent completion proof.`);
            if (!goals.length) lines.push('No recent background or backtest jobs found in this channel.');
            return lines.join('\n');
        }
        lines.push(`Job **${matching.jobId}** (${matching.mode || matching.metadata?.taskKind || 'task'}): Status is **${matching.status}**. ${redactText(matching.summary || '').slice(0, 1000)}`);
        return lines.join('\n');
    }

    async _saveState() {
        try {
            await fs.writeFile(this.credsFile, JSON.stringify({
                token: this.token,
                masterId: this.masterId,
                voiceEnabled: this.voiceEnabled,
                monitored: Array.from(this.monitoredChannels)
            }, null, 2));
        } catch (e) {}
    }

    async execute(task) {
        const { query, context } = task;
        const action = context.action || 'status';

        switch (action) {
            case 'setup_master':
                this.masterId = context.userId;
                await this._saveState();
                return new ArbiterResult({ success: true, message: `Master ID set to ${this.masterId}` });
            case 'setup':
                await this.connect(context.token);
                this.token = context.token;
                await this._saveState();
                return new ArbiterResult({ success: true, message: 'Discord linked.' });
            case 'monitor':
                return new ArbiterResult(await this.monitorChannel(context.channelId, context.enable));
            case 'status':
                return new ArbiterResult({
                    success: true,
                    data: {
                        connected: this.connected,
                        bot: this.client?.user?.tag || null,
                        monitoredChannels: Array.from(this.monitoredChannels)
                    }
                });
            default:
                return new ArbiterResult({ success: false, error: `Unknown action: ${action}` });
        }
    }

    /**
     * Outbound proactive messaging for Heartbeat and Autonomous systems.
     * Supports both sendMessage({ channelId, message }) and sendMessage(channelId, message).
     */
    async replyToGoalOrigin(destination, { content, nonce, reconcile = false, allowSend = true, notifyRequester = false, isCurrent } = {}) {
        if (!this.connected || !this.client?.user) return { reason: 'discord_offline' };
        const { channelId, messageId, userId } = destination || {};
        if (!channelId || !messageId || !userId) return { reason: 'missing_origin' };
        let original;
        try {
            const channel = await this.client.channels.fetch(channelId);
            original = await channel?.messages?.fetch({ message: messageId, force: true });
            if (original?.channelId !== channelId || original.id !== messageId || original.author?.id !== userId) {
                return { reason: 'origin_not_verified' };
            }
            if (reconcile) {
                const recent = await channel.messages.fetch({ limit: 100 });
                const existing = [...recent.values()].find(row => row.author?.id === this.client.user.id
                    && row.reference?.messageId === messageId && row.content === content);
                if (existing?.id) return { success: true, messageId: existing.id };
            }
        } catch (error) {
            return { reason: String(error.code || 'discord_origin_unavailable') };
        }
        if (!allowSend) return { reason: 'delivery_uncertain' };
        if (isCurrent && !isCurrent()) return { reason: 'outcome_changed_before_send' };
        try {
            const sent = await original.reply({ content, nonce, enforceNonce: true, allowedMentions: { parse: [], repliedUser: notifyRequester === true },
                failIfNotExists: true });
            return sent?.id ? { success: true, messageId: sent.id } : { reason: 'delivery_uncertain', uncertain: true };
        } catch {
            return { reason: 'delivery_uncertain', uncertain: true };
        }
    }

    async sendMessage(target, content, opts = {}) {
        let channelId = null;
        let messageText = '';
        let files = [];

        if (typeof target === 'object' && target !== null) {
            channelId = target.channelId || target.to;
            messageText = target.message || target.content || target.text || '';
            files = target.files || [];
        } else {
            channelId = target;
            messageText = content || '';
            files = opts.files || [];
        }

        if (!this.client || !this.connected) {
            this.log('warn', 'Cannot send Discord message: Client not connected');
            return { success: false, error: 'client_not_connected' };
        }

        if (!channelId) {
            channelId = Array.from(this.monitoredChannels)[0];
        }

        if (!channelId) {
            return { success: false, error: 'no_channel_specified' };
        }

        try {
            const channel = await this.client.channels.fetch(channelId).catch(() => null)
                || this.client.channels.cache.get(channelId);

            if (!channel || typeof channel.send !== 'function') {
                return { success: false, error: 'channel_not_found' };
            }

            const text = String(messageText || '').trim();
            if (!text && (!files || files.length === 0)) {
                return { success: false, error: 'empty_message' };
            }

            let lastMessageId = null;
            if (text.length > 1900) {
                const chunks = text.match(/[\s\S]{1,1900}/g) || [text];
                for (let i = 0; i < chunks.length; i++) {
                    const isLast = i === chunks.length - 1;
                    const sent = await channel.send({
                        content: chunks[i],
                        files: isLast ? files : []
                    });
                    lastMessageId = sent?.id;
                }
            } else {
                const sent = await channel.send({
                    content: text,
                    files
                });
                lastMessageId = sent?.id;
            }

            this.log('info', `Sent outbound message to channel ${channelId}`);
            return { success: true, messageId: lastMessageId };
        } catch (err) {
            this.log('error', `Failed to send outbound message to channel ${channelId}: ${err.message}`);
            return { success: false, error: err.message };
        }
    }

    async onShutdown() {
        this._detachNotificationDelivery?.();
        this._detachNotificationDelivery = null;
        clearInterval(this._liveApprovalTimer);
        this._liveApprovalTimer = null;
        this._liveApprovalClient = null;
        if (this.client) {
            this.client.destroy();
        }
        await super.onShutdown();
    }
}

export default DiscordArbiter;
