/**
 * SomaBeeService.js
 *
 * Autonomous background service orchestrating SOMA BeeBots:
 *  - Ticks market data every 60s
 *  - Evaluates Laya System 1 decision substrate on RTX 5070
 *  - Enforces 1R risk and paper ledger accounting
 *  - Broadcasts live trade alerts and hourly digests to Discord #soma-chat
 */

import { BeeMarketFeed } from './BeeMarketFeed.js';
import { SomaBeeTradingEngine } from './SomaBeeTradingEngine.js';
import { BeeDiscordReporter } from './BeeDiscordReporter.js';
import { beePaperStrategyTrials } from '../finance/BeePaperStrategyTrials.js';
import fs from 'fs';
import path from 'path';
import { allowsAutonomousEntries, normalizeTradingIntent } from '../finance/TradingIntentPolicy.js';

export class SomaBeeService {
    constructor(options = {}) {
        this.tickIntervalMs = options.tickIntervalMs || 60000; // 60s default
        this.digestIntervalMs = options.digestIntervalMs || 3600000; // 1 hour default
        this.feed = options.feed || new BeeMarketFeed();
        this.engine = options.engine || new SomaBeeTradingEngine({ feed: this.feed, ...options });
        this.reporter = options.reporter || new BeeDiscordReporter();
        this.intentPath = options.intentPath || path.join(process.cwd(), 'data', 'trading', 'trading-intent.json');
        this.researchDir = options.researchDir || path.join(process.cwd(), 'data', 'market-lab', 'beebots-research');
        this.autoProofGated = options.autoProofGated === true;
        this.proofPolicy = {
            minHoldoutTrades: options.minHoldoutTrades ?? 10,
            minProfitFactor: options.minProfitFactor ?? 1.10,
            maxDrawdown: options.maxDrawdown ?? 0.15
        };

        this.isRunning = false;
        this.tickTimer = null;
        this.digestTimer = null;
        this.bootTimer = null;
        this.lastTickTime = null;
        this.lastSharedTuningVersion = null;
        this._lastDigestState = null;
        this._lastProofSummary = null;

        this._setupEventHooks();
    }

    _setupEventHooks() {
        this.engine.on('onTradeOpen', async (data) => {
            console.log(`[SomaBeeService] 🚀 Trade Opened: ${data.beeName} ${data.position.side} ${data.position.symbol} @ ${data.position.entryPrice}`);
            await this.reporter.postTradeOpen(data);
        });

        this.engine.on('onTradeClose', async (trade) => {
            console.log(`[SomaBeeService] 🏁 Trade Closed: ${trade.beeName} ${trade.side} ${trade.symbol} PnL: $${trade.pnl} (${trade.rMultiple}R)`);
            await this.reporter.postTradeClose(trade);
        });

        this.engine.on('onError', (err) => {
            console.error('[SomaBeeService] Engine error:', err);
        });
    }

    /**
     * Start the autonomous trading loop
     */
    async start() {
        if (this.isRunning) return;
        if (!this._entriesAllowed()) throw new Error('Trading intent is stopped; BeeBots cannot start');
        this.isRunning = true;

        console.log('[SomaBeeService] 🐝 Starting SOMA BeeBots Autonomous Trading Service...');

        // Connect Discord reporter in background
        await this.reporter.connect();

        // Run immediate initial tick
        await this.tick();

        // Schedule recurring ticks
        this.tickTimer = setInterval(() => this.tick(), this.tickIntervalMs);
        this.tickTimer.unref?.();

        // Schedule hourly digest
        this.digestTimer = setInterval(() => this.sendDigest(), this.digestIntervalMs);
        this.digestTimer.unref?.();

        const regime = this.engine.regimeAdapter?.getCurrentRegime() || 'RANGING';
        console.log(`[SomaBeeService] 🐝 Neocortex Swarm active. CNS Broker: Connected | Regime: ${regime} | RiskGate: Active`);
        console.log(`[SomaBeeService] ✅ BeeBots active. Tick rate: ${this.tickIntervalMs / 1000}s, Digest rate: ${this.digestIntervalMs / 60000}m`);
    }

    /**
     * Evaluate the newest OKX out-of-sample research artifact and return the bees
     * that meet minimum holdout edge thresholds for autonomous paper entries.
     */
    _resolveProofQualifiedBees() {
        const evaluatedAt = new Date().toISOString();
        const evaluations = {};
        const qualifiedBees = [];
        try {
            if (!fs.existsSync(this.researchDir)) {
                this._lastProofSummary = {
                    evaluatedAt,
                    sourceFile: null,
                    policy: { ...this.proofPolicy },
                    qualifiedBees,
                    evaluations,
                    reason: 'research_dir_missing'
                };
                return this._lastProofSummary;
            }
            const candidates = fs.readdirSync(this.researchDir)
                .filter(name => /^okx-research-.*\.json$/i.test(name) && !name.endsWith('-candles.json'))
                .map(name => {
                    const fullPath = path.join(this.researchDir, name);
                    return { name, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
                })
                .sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));

            if (candidates.length === 0) {
                this._lastProofSummary = {
                    evaluatedAt,
                    sourceFile: null,
                    policy: { ...this.proofPolicy },
                    qualifiedBees,
                    evaluations,
                    reason: 'no_okx_research_found'
                };
                return this._lastProofSummary;
            }

            const newest = candidates[candidates.length - 1];
            const parsed = JSON.parse(fs.readFileSync(newest.fullPath, 'utf8'));
            for (const beeKey of ['bizzy', 'boozy', 'breezy']) {
                const holdout = parsed?.bees?.[beeKey]?.holdout?.metrics || parsed?.bees?.[beeKey]?.holdout || null;
                const trades = Number(holdout?.trades ?? 0);
                const totalPnl = Number(holdout?.totalPnl ?? NaN);
                const profitFactor = Number(holdout?.profitFactor ?? NaN);
                const maxDrawdown = Number(holdout?.maxDrawdown ?? NaN);
                const passed = Boolean(
                    holdout &&
                    Number.isFinite(trades) && trades >= this.proofPolicy.minHoldoutTrades &&
                    Number.isFinite(totalPnl) && totalPnl > 0 &&
                    Number.isFinite(profitFactor) && profitFactor >= this.proofPolicy.minProfitFactor &&
                    Number.isFinite(maxDrawdown) && maxDrawdown <= this.proofPolicy.maxDrawdown
                );
                evaluations[beeKey] = { passed, trades, totalPnl, profitFactor, maxDrawdown };
                if (passed) qualifiedBees.push(beeKey);
            }

            this._lastProofSummary = {
                evaluatedAt,
                sourceFile: newest.name,
                policy: { ...this.proofPolicy },
                qualifiedBees,
                evaluations,
                reason: qualifiedBees.length > 0 ? 'qualified_by_holdout_proof' : 'no_bee_passed_holdout_proof'
            };
            return this._lastProofSummary;
        } catch (error) {
            this._lastProofSummary = {
                evaluatedAt,
                sourceFile: null,
                policy: { ...this.proofPolicy },
                qualifiedBees: [],
                evaluations: {},
                reason: `proof_evaluation_error:${error.message}`
            };
            return this._lastProofSummary;
        }
    }

    /**
     * Start BeeBots automatically in proof-gated mode: runs on tick cadence when
     * trading-intent allows mission paper entries, admitting only bees that pass OKX holdout proof.
     */
    async startAutoProofGated({ bootDelayMs = 60_000 } = {}) {
        if (this.isRunning) return;
        this.autoProofGated = true;
        this.isRunning = true;

        try {
            await this.reporter.connect();
        } catch (err) {
            console.warn('[SomaBeeService] Discord reporter connect warning:', err.message);
        }

        if (this.tickTimer) clearInterval(this.tickTimer);
        if (this.digestTimer) clearInterval(this.digestTimer);
        if (this.bootTimer) clearTimeout(this.bootTimer);

        this.tickTimer = setInterval(() => this.tick(), this.tickIntervalMs);
        this.tickTimer.unref?.();

        this.digestTimer = setInterval(() => this.sendDigest(), this.digestIntervalMs);
        this.digestTimer.unref?.();

        if (bootDelayMs <= 0) {
            await this.tick();
        } else {
            this.bootTimer = setTimeout(() => {
                this.bootTimer = null;
                if (this.isRunning) this.tick();
            }, bootDelayMs);
            this.bootTimer.unref?.();
        }

        const proof = this._resolveProofQualifiedBees();
        console.log(`[SomaBeeService] 🐝 Proof-gated auto mode armed. Qualified bees: [${proof.qualifiedBees.join(', ') || 'none yet — holding entries until OKX holdout proof passes'}]`);
    }

    /**
     * Run a single tick
     */
    async tick() {
        try {
            this.lastTickTime = new Date().toISOString();
            const allowEntries = this._entriesAllowed();
            const hasOpenPosition = Object.values(this.engine.state.bees || {}).some(bee => bee.position);
            if (!allowEntries && !hasOpenPosition) {
                return { skipped: true, reason: 'trading_intent_stopped' };
            }
            let tickOptions = { allowEntries };
            if (this.autoProofGated) {
                const proof = this._resolveProofQualifiedBees();
                if (allowEntries && proof.qualifiedBees.length === 0 && !hasOpenPosition) {
                    return { skipped: true, reason: 'awaiting_okx_holdout_proof', autoProofGating: proof };
                }
                tickOptions = { allowEntries, allowedBees: proof.qualifiedBees };
            }
            this._refreshSharedTuning();
            const report = await this.engine.tick(tickOptions);
            return report;
        } catch (err) {
            console.error('[SomaBeeService] Tick execution failed:', err.message);
            return null;
        }
    }

    _refreshSharedTuning() {
        const bridge = this.engine.prometheusBridge;
        if (!bridge?.loadSharedParameters || !bridge?.applyParametersToSwarm) return;
        try {
            const shared = bridge.loadSharedParameters();
            const version = shared?.source === 'prometheus_market_lab_default'
                ? 'default' : `${shared?.source || ''}:${shared?.updatedAt || ''}`;
            if (version === this.lastSharedTuningVersion) return;
            if (bridge.applyParametersToSwarm(this.engine)) this.lastSharedTuningVersion = version;
        } catch (error) {
            console.warn('[SomaBeeService] Shared tuning refresh failed:', error.message);
        }
    }

    _entriesAllowed() {
        try {
            const intent = normalizeTradingIntent(JSON.parse(fs.readFileSync(this.intentPath, 'utf8')));
            return allowsAutonomousEntries(intent) || (this.autoProofGated && intent.paperMissionEnabled === true);
        } catch {
            return false;
        }
    }

    /**
     * Send portfolio digest to Discord (only when state changes or forced)
     */
    async sendDigest(force = false) {
        try {
            const summary = this.engine.getPortfolioSummary();
            const currentTrades = summary.totalTrades ?? 0;
            const currentEquity = Number(summary.totalEquity || 0).toFixed(2);
            const currentOpen = summary.openPositions ?? 0;

            if (!force && this._lastDigestState) {
                const tradesChanged = currentTrades !== this._lastDigestState.totalTrades;
                const equityChanged = Math.abs(currentEquity - this._lastDigestState.totalEquity) >= 0.05;
                const positionsChanged = currentOpen !== this._lastDigestState.openPositions;

                if (!tradesChanged && !equityChanged && !positionsChanged) {
                    console.log(`[SomaBeeService] 💤 Trading state unchanged (Trades: ${currentTrades}, Equity: $${currentEquity}, Open: ${currentOpen}). Suppressing redundant Discord digest.`);
                    return;
                }
            }

            this._lastDigestState = {
                totalTrades: currentTrades,
                totalEquity: currentEquity,
                openPositions: currentOpen
            };

            await this.reporter.postDigest(summary);
            console.log('[SomaBeeService] 📊 Posted portfolio digest to Discord.');
        } catch (err) {
            console.error('[SomaBeeService] Failed to post digest:', err.message);
        }
    }

    /**
     * Stop the service
     */
    async stop() {
        if (!this.isRunning) return;
        this.isRunning = false;
        if (this.tickTimer) clearInterval(this.tickTimer);
        if (this.digestTimer) clearInterval(this.digestTimer);
        if (this.engine?.swarmBroker) this.engine.swarmBroker.destroy();
        await this.reporter.destroy();
        console.log('[SomaBeeService] 🛑 SOMA BeeBots Service stopped.');
    }

    getStatus() {
        const proof = this._lastProofSummary || this._resolveProofQualifiedBees();
        return {
            isRunning: this.isRunning,
            autoProofGated: this.autoProofGated,
            lastTickTime: this.lastTickTime,
            tickIntervalMs: this.tickIntervalMs,
            regime: this.engine.regimeAdapter?.getCurrentRegime() || 'RANGING',
            riskSummary: this.engine.riskGate?.getRiskSummary(),
            portfolio: this.engine.getPortfolioSummary(),
            autoProofGating: proof,
            strategyTrials: beePaperStrategyTrials.status(),
        };
    }
}

// Support running directly via `node server/trading/SomaBeeService.js`
if (process.argv[1] && process.argv[1].endsWith('SomaBeeService.js')) {
    const service = new SomaBeeService();
    service.start().catch(err => {
        console.error('Fatal in SomaBeeService:', err);
        process.exit(1);
    });

    process.on('SIGINT', async () => {
        console.log('\nReceived SIGINT. Shutting down gracefully...');
        await service.stop();
        process.exit(0);
    });
}
