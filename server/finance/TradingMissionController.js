import { makeFunnelRow, excludedFunnelRows } from './BeeCandidateFunnel.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assessMissionCandidate, selectMissionCandidate, MISSION_RECHECK_MS, MISSION_POLICY_VERSION } from './TradingMissionPolicy.js';

import { primaryDomainMatches } from './PaperPromotionDomain.js';
import { paperStageLabel, hasCompatibleExecution } from './BeePaperStrategyTrials.js';

export function selectDistinctSymbolFleet(rows, maxSessions = 1) {
    const eligible = rows.filter(row => row.eligible).sort((a, b) =>
        b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || a.candidate.key.localeCompare(b.candidate.key));
    const picked = [];
    const seenSymbols = new Set();
    for (const row of eligible) {
        if (seenSymbols.has(row.candidate.symbol)) continue;
        seenSymbols.add(row.candidate.symbol);
        picked.push(row);
        if (picked.length >= maxSessions) break;
    }
    return picked;
}

/** One-click paper lifecycle. Dependencies are injected; tests never boot SOMA. */
export class TradingMissionController {
    constructor({ statePath, now = Date.now, maxMissionSessions = 1, dependencies = {} } = {}) {
        this.statePath = statePath;
        this.now = now;
        this.defaultMaxSessions = Math.min(3, Math.max(1, Number(maxMissionSessions) || 1));
        this.dependencies = dependencies;
        this.auditPromise = null;
        this.workPromise = null;
        this.generation = 0;
        this.state = { controlled: false, desired: 'paused', phase: 'idle', runId: null,
            maxSessions: this.defaultMaxSessions,
            message: 'Click Run SOMA to audit and start an autonomous paper mission.', selection: null, selections: [], focus: null,
            audit: null, events: [], rotations: {}, nextAuditAt: null, lastError: null, lastReason: null };
        try {
            if (statePath && fs.existsSync(statePath)) {
                const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
                this.state = { ...this.state, ...saved,
                    maxSessions: Math.min(3, Math.max(1, Number(saved.maxSessions) || this.defaultMaxSessions)),
                    selections: Array.isArray(saved.selections) ? saved.selections : (saved.selection ? [saved.selection] : []),
                    phase: saved.desired === 'running' ? 'recovering' : 'paused',
                    nextAuditAt: 0, message: 'Restored mission intent; executor state will be reconciled before new entries.' };
            }
        } catch (error) {
            // Corrupt authority must not fall back to legacy automatic trading.
            this.state.controlled = true;
            this.state.lastError = `Mission state could not be restored: ${error.message}`;
            this.state.message = this.state.lastError;
            this.state.phase = 'error';
        }
    }

    bind(dependencies) { this.dependencies = dependencies; }
    persist() {
        if (!this.statePath) return;
        fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
        fs.writeFileSync(`${this.statePath}.tmp`, JSON.stringify(this.state, null, 2));
        fs.renameSync(`${this.statePath}.tmp`, this.statePath);
    }
    note(type, message) {
        this.state.events = [{ type, message, at: new Date(this.now()).toISOString() }, ...this.state.events].slice(0, 40);
        this.state.message = message;
        this.persist();
    }
    pendingRotations() { return Object.values(this.state.rotations).filter(record => !record.backupKey); }
    requireBackup(selection) {
        const trial = selection?.beeTrial;
        if (!trial?.primaryDomainId || !trial.evaluationId) return;
        const id = trial.evaluationId;
        if (this.state.rotations[id]) return;
        this.state.rotations[id] = { id, fromKey:selection.candidate.key, domainId:trial.primaryDomainId,
            demotedAt:new Date(this.now()).toISOString() };
        this.note('demotion_rotation', 'Paper entries paused. A qualified backup must match the previous execution domain.');
    }
    backupMatches(row, rotation) {
        return row.eligible && row.candidate.key !== rotation.fromKey && hasCompatibleExecution(row.beeTrial) && row.beeTrial.ready === true
            && Boolean(row.beeTrial.qualificationId) && row.beeTrial.primaryDomainId === rotation.domainId;
    }
    activateBackup(row) {
        for (const rotation of this.pendingRotations().filter(lock=>this.backupMatches(row,lock))) {
            rotation.backupKey = row.candidate.key;
            rotation.qualificationId = row.beeTrial.qualificationId;
            rotation.activatedAt = new Date(this.now()).toISOString();
            this.note('backup_activated', 'A matching qualified backup was acknowledged by the paper executor.');
        }
    }
    sessions() { return this.dependencies.sessions?.() || []; }
    targetSessionLimit() {
        if (this.state.focus) return 1;
        return Math.min(3, Math.max(1, Number(this.state.maxSessions) || this.defaultMaxSessions));
    }
    activeSelections() {
        if (Array.isArray(this.state.selections) && this.state.selections.length > 0) return this.state.selections;
        return this.state.selection ? [this.state.selection] : [];
    }
    status() {
        const sessions = this.sessions();
        const protectedPositions = sessions.reduce((sum, session) => sum + (session.openPositions?.length || 0), 0);
        const phase = this.state.controlled && this.state.desired === 'paused' && ['paused', 'protecting'].includes(this.state.phase)
            ? protectedPositions ? 'protecting' : 'paused' : this.state.phase;
        return structuredClone({ ...this.state, policyVersion: MISSION_POLICY_VERSION, paperOnly: true, liveEnabled: false,
            phase, liveApproved:false,
            strategyLifecycle:['researched','trial-tested','paper-qualified','primary paper-active','demoted','live-approved'],
            message: !this.state.controlled && sessions.some(session => session.isRunning)
                ? 'Existing sessions are running outside Autopilot. Run SOMA will audit and take over the paper lifecycle safely.' : this.state.message,
            auditRunning: Boolean(this.auditPromise), executionReady: Boolean(this.dependencies.start),
            limits: { maxPositionNotional: 250, maxMissionSessions: this.targetSessionLimit(), experimentLossBudget: 10 },
            sessions:sessions.map(session=>({...session, lifecycle:session.isRunning && !session.config?.entriesPaused
                && this.canPlace(session.symbol,session.config) ? 'primary paper-active'
                    : paperStageLabel(this.activeSelections().find(row=>row.candidate.symbol===session.symbol)?.beeTrial?.stage === 'demoted'
                        ? 'demoted' : (session.config?.qualificationId ? 'primary_paper_ready' : 'research')), liveApproved:false })),
            entriesActive: sessions.some(session => session.paperMode && session.isRunning && !session.config?.entriesPaused
                && this.canPlace(session.symbol, session.config)),
            protectedPositions });
    }
    canEnter(symbol, config = {}) {
        if (config.missionRunId && (!config.forcePaper || config.liveTradingEnabled !== false)) return false;
        if (!this.state.controlled) return !config.missionRunId;
        if (this.state.desired !== 'running' || this.state.phase !== 'running') return false;
        if (this.dependencies.entryAuthority && !this.dependencies.entryAuthority()) return false;
        if (config.missionRunId !== this.state.runId) return false;
        return this.activeSelections().some(sel =>
            symbol === sel?.candidate?.symbol && config.strategyVersion === sel?.candidate?.id
            && (!sel.beeTrial || (hasCompatibleExecution(sel.beeTrial) && sel.beeTrial.ready && sel.beeTrial.primaryDomainId === config.promotionDomainId
                && sel.beeTrial.qualificationId === config.qualificationId && primaryDomainMatches(sel.candidate,config))));
    }
    canPlace(symbol, config) {
        if (!this.canEnter(symbol, config)) return false;
        if (!config.missionRunId || !this.dependencies.confirmPrimary) return true;
        const selection = this.activeSelections().find(row=>row.candidate.symbol === symbol);
        return selection?.primaryAcknowledged === true;
    }
    confirmPrimary(selection, session) {
        if (!this.dependencies.confirmPrimary) return;
        this.dependencies.confirmPrimary(selection.candidate,session);
        selection.primaryAcknowledged = true;
        this.activateBackup(selection);
        this.persist();
    }
    async audit() {
        if (this.auditPromise) return this.auditPromise;
        this.auditPromise = this.performAudit();
        try { return await this.auditPromise; }
        finally { this.auditPromise = null; }
    }
    async performAudit() {
        const audit = { id: crypto.randomUUID(), startedAt: new Date(this.now()).toISOString(), rows: [], errors: [],
            scope: 'Supported native-venue recipes from the Holly playbook, ecosystem, sim-to-paper queue and qualified offline research. Grid is research-only.',
            evidenceNotice: 'A historical comparison is not a prospective test. No selection grants live authority.' };
        this.state.audit = audit;
        this.persist();
        const funnelRows=[];
        const observeFunnel = this.dependencies.recordFunnelAudit
            ? observation=>funnelRows.push(makeFunnelRow({...observation,at:this.now()})) : undefined;
        try {
            const proposals = await this.dependencies.proposals();
            audit.excluded = (proposals.excluded || []).map(({diagnosticCandidate,...item})=>item);
            if(observeFunnel) funnelRows.push(...excludedFunnelRows(proposals.excluded,this.now()));
            if(observeFunnel && !proposals.candidates.length && !funnelRows.length) observeFunnel({});
            const barSnapshots = new Map();
            for (const proposal of proposals.candidates) {
                try {
                    const before=funnelRows.length;
                    const evidence = await this.dependencies.inspect(proposal, { barSnapshots,observeFunnel });
                    if(observeFunnel && before===funnelRows.length) observeFunnel({candidate:proposal,trial:evidence.beeTrial});
                    audit.rows.push(assessMissionCandidate({ candidate: proposal, ...evidence }));
                } catch (error) { audit.errors.push({ candidateKey: proposal.key, error: error.message }); }
                this.persist();
            }
            audit.recommendation = selectMissionCandidate(audit.rows);
            audit.fleetRecommendations = selectDistinctSymbolFleet(audit.rows, this.targetSessionLimit());
        } catch (error) {
            audit.errors.push({ error:error.message });
            observeFunnel?.({fault:{code:'SCHEDULER_FAILURE',message:error.message}});
        }
        audit.completedAt = new Date(this.now()).toISOString();
        if(observeFunnel) {
            try { this.dependencies.recordFunnelAudit(audit,funnelRows); }
            catch(error) { console.warn('[TradingMission] Candidate funnel audit could not be saved:',error.message); }
        }
        if (this.state.desired !== 'running') {
            // A paused mission can retain an old selection after fresh evidence
            // disqualifies it. Audit-only updates the display, never entry authority.
            this.state.selection = audit.errors.length ? null : audit.recommendation;
            this.state.selections = audit.errors.length ? [] : (audit.fleetRecommendations || (audit.recommendation ? [audit.recommendation] : []));
            if (!audit.errors.length && !audit.recommendation) {
                this.state.message = 'No eligible paper candidate in the current audit. Research continues; entries remain paused.';
            }
        }
        this.state.nextAuditAt = this.now() + MISSION_RECHECK_MS;
        this.persist();
        return audit;
    }
    run({ focus = null, fleet = false, maxSessions = null } = {}) {
        if (!this.dependencies.start) throw new Error('Paper executor is not ready');
        if (this.sessions().some(session => session.isRunning && !session.paperMode)) throw new Error('A live session is active; paper autopilot cannot take it over');
        if (focus && (!['SOL-USD', 'BTC-USD', 'ETH-USD'].includes(focus.symbol) || !['fast', 'holding'].includes(focus.lane))) {
            throw new Error('Unsupported mission focus');
        }
        const requestedMaxSessions = focus
            ? 1
            : Math.min(3, Math.max(1, Number(maxSessions) || (fleet ? 3 : this.defaultMaxSessions)));
        if (this.state.desired === 'running'
            && this.state.phase === 'running'
            && this.activeSelections().length > 0
            && JSON.stringify(focus) === JSON.stringify(this.state.focus)
            && this.targetSessionLimit() === requestedMaxSessions) {
            this.schedule();
            return this.status();
        }
        this.generation++;
        this.state.controlled = true;
        this.state.desired = 'running';
        this.state.maxSessions = requestedMaxSessions;
        this.state.runId = crypto.randomUUID();
        this.state.selection = null;
        this.state.selections = [];
        this.state.focus = focus ? { symbol: focus.symbol, lane: focus.lane } : null;
        this.state.phase = 'auditing';
        this.state.lastError = null;
        this.state.lastReason = null;
        this.state.nextAuditAt = 0;
        this.note('run_requested', 'Auditing paper evidence and market data. Existing positions will not be abandoned.');
        this.schedule();
        return this.status();
    }
    schedule() {
        if (this.workPromise) return;
        this.workPromise = this.reconcile().catch(error => {
            this.state.lastError = error.message;
            this.state.phase = 'error';
            this.state.nextAuditAt = this.now() + MISSION_RECHECK_MS;
            this.note('error', `Mission needs attention: ${error.message}. No new mission entries are authorized.`);
        }).finally(() => { this.workPromise = null; });
    }
    async pause(reason = 'operator_requested') {
        this.generation++;
        this.state.controlled = true;
        this.state.desired = 'paused';
        this.state.lastReason = reason;
        this.state.phase = 'pausing';
        this.note('pause_requested', `Pausing paper entries (${reason}); open positions keep their exit protection.`);
        const failures = [];
        for (const session of this.sessions().filter(session => session.paperMode && session.isRunning)) {
            try { await this.dependencies.pause(session.symbol); }
            catch (error) { failures.push(`${session.symbol}: ${error.message}`); }
        }
        this.state.phase = failures.length ? 'error' : this.sessions().some(session => session.openPositions?.length) ? 'protecting' : 'paused';
        this.state.lastError = failures.join('; ') || null;
        this.note(failures.length ? 'pause_failed' : 'paused', failures.length
            ? `Pause not fully acknowledged: ${failures.join('; ')}`
            : 'Paper entries paused. Open positions, if any, remain protected. Click Run SOMA to resume.');
        return this.status();
    }
    async release(reason = 'operator_release') {
        const paused = await this.pause(reason);
        this.state.controlled = false;
        this.state.lastReason = reason;
        this.persist();
        return paused.lastError ? this.status() : this.status();
    }
    async reconcile() {
        if (this.state.desired !== 'running') return;
        if (this.dependencies.entryAuthority && !this.dependencies.entryAuthority()) {
            for (const session of this.sessions().filter(session => session.paperMode && session.isRunning
                && session.config?.missionRunId === this.state.runId && !session.config?.entriesPaused)) {
                await this.dependencies.pause(session.symbol);
            }
            this.state.phase = 'waiting';
            this.note('authority_stopped', 'Paper mission permission is disabled; entries remain paused.');
            return;
        }
        const generation = this.generation;
        const current = () => this.state.desired === 'running' && generation === this.generation;
        if (this.sessions().some(session => session.isRunning && !session.paperMode)) throw new Error('A live executor is present; paper mission halted');

        const maxSessions = this.targetSessionLimit();
        if (maxSessions > 1) {
            return this._reconcileFleet(current, maxSessions);
        }

        // Retain an acknowledged current experiment until its next audit. Never
        // rotate a recipe underneath an open position.
        const owned = this.sessions().find(session => session.isRunning && session.config?.missionRunId === this.state.runId
            && session.symbol === this.state.selection?.candidate.symbol
            && session.config?.strategyVersion === this.state.selection?.candidate.id);
        let evidenceChanged = false;
        if (owned && !owned.config.entriesPaused && this.dependencies.forward) {
            const forward = this.dependencies.forward(this.state.selection.candidate);
            const trial = this.dependencies.reviewPaperEvidence?.(this.state.selection.candidate, forward);
            const review = assessMissionCandidate({ ...this.state.selection, forward,
                beeTrial:trial?.stage==='demoted' ? trial : this.state.selection.beeTrial });
            if (!review.eligible) {
                evidenceChanged = true;
                this.state.phase = 'reviewing';
                if (trial?.stage === 'demoted') this.requireBackup(this.state.selection);
                await this.dependencies.pause(owned.symbol);
                this.note('evidence_changed', `Paper evidence changed: ${review.reasons.join('; ')}`);
            }
        }
        if (!current()) return;
        if (owned && !owned.config.entriesPaused && this.state.phase === 'running' && this.now() < this.state.nextAuditAt) return;
        if (!owned && this.state.phase === 'waiting' && this.now() < this.state.nextAuditAt) return;
        for (const session of this.sessions().filter(session => session.paperMode && session.isRunning && session !== owned)) {
            // Snapshots are copies; compare identity, not object equality.
            if (owned && session.symbol === owned.symbol) continue;
            await this.dependencies.pause(session.symbol);
        }
        if (!current()) return;
        this.state.phase = 'auditing';
        const audit = await this.audit();
        if (!current()) return;
        if (audit.errors.length) {
            this.state.phase = 'waiting';
            this.state.nextAuditAt = this.now() + 60_000;
            this.note('audit_incomplete', `${audit.errors.length} paper candidate inspection(s) failed; retrying shortly. No new entries are authorized.`);
            return;
        }
        const matchesFocus = row => !this.state.focus || (row.candidate.symbol === this.state.focus.symbol
            && row.candidate.ecosystemLane === this.state.focus.lane && row.candidate.proposalSource !== 'qualified_offline_research'
            && row.candidate.proposalSource !== 'sim_to_paper_queue'
            && row.candidate.proposalSource !== 'holly_daily_playbook');
        const previous = this.state.selection;
        const previousReview = audit.rows.find(row=>row.candidate.key === previous?.candidate.key);
        if (previousReview?.beeTrial?.stage === 'demoted') this.requireBackup(previous);
        const rotations = this.pendingRotations();
        const selected = selectMissionCandidate(audit.rows.filter(row=>matchesFocus(row) && (rotations.length
            ? rotations.some(rotation=>this.backupMatches(row,rotation))
            : !previous?.beeTrial?.qualificationId || previous.candidate.key === row.candidate.key)));
        const retained = owned && !evidenceChanged && audit.rows.find(row => row.eligible
            && matchesFocus(row) && row.candidate.key === this.state.selection?.candidate.key);
        const stillRunning = owned && this.sessions().some(session => session.symbol === owned.symbol && session.isRunning
            && !session.config?.entriesPaused && session.config?.missionRunId === this.state.runId);
        const strongerChallenger = retained && !retained.beeTrial && selected && selected.candidate.key !== retained.candidate.key
            && selected.rank[0] > retained.rank[0];
        if (retained && stillRunning && !owned.config.entriesPaused && !strongerChallenger) {
            try { this.confirmPrimary(retained,owned); }
            catch (error) { await this.dependencies.pause(owned.symbol); throw error; }
            this.state.selection = retained;
            this.state.selections = [retained];
            this.state.phase = 'running';
            this.note('retained', `Continuing ${owned.symbol} / ${retained.candidate.strategyId}: ${retained.evidenceClass.replaceAll('_', ' ')}. Not live-qualified.`);
            return;
        }
        if (owned) await this.dependencies.pause(owned.symbol);
        if (!current()) return;
        const open = this.sessions().filter(session => session.openPositions?.length);
        const orphaned = this.dependencies.unownedPositions?.() || [];
        if (open.length || orphaned.length) {
            this.state.phase = 'waiting';
            // Recheck protection sooner than a full research refresh.
            this.state.nextAuditAt = this.now() + 60_000;
            this.note('waiting_for_flat', orphaned.length ? 'Ledger positions need restoration; new entries are blocked.'
                : 'Waiting for protected positions to close before starting the selected experiment.');
            return;
        }
        if (!selected) {
            this.state.selection = !rotations.length && previous?.beeTrial?.qualificationId ? previous : null;
            this.state.selections = this.state.selection ? [this.state.selection] : [];
            this.state.phase = 'waiting';
            this.note('waiting', 'No eligible paper candidate in this audit. Continuing research checks; no forced trades.');
            return;
        }
        this.state.selection = selected;
        this.state.selections = [selected];
        // Revalidate entry data immediately before launch; an earlier audit
        // item may have aged while other candidates were inspected.
        const readiness = await this.dependencies.readiness(selected.candidate);
        if (!current()) return;
        if (!readiness.ready) {
            this.state.phase = 'waiting';
            this.note('data_blocked', `Waiting for executable data: ${readiness.reason}`);
            return;
        }
        this.state.phase = 'running'; // authorizes this exact recipe at executor boundary
        this.persist();
        const result = await this.dependencies.start(selected.candidate, this.state.runId);
        if (!current()) { await this.dependencies.pause(selected.candidate.symbol); return; }
        const acknowledged = this.sessions().find(session => session.symbol === selected.candidate.symbol
            && session.isRunning && session.paperMode && session.config?.missionRunId === this.state.runId
            && session.config?.strategyVersion === selected.candidate.id && !session.config.entriesPaused);
        if (!result?.success || !acknowledged) throw new Error(result?.error || 'Executor did not acknowledge the selected paper recipe');
        try { this.confirmPrimary(selected,acknowledged); }
        catch (error) { await this.dependencies.pause(selected.candidate.symbol); throw error; }
        this.note('started', `SOMA selected ${selected.candidate.symbol} / ${selected.candidate.strategyId}: ${selected.evidenceClass.replaceAll('_', ' ')}. $250 maximum position; live trading disabled.`);
    }

    async _reconcileFleet(current, maxSessions) {
        const currentSelections = this.activeSelections();
        const selectionBySymbol = new Map(currentSelections.map(sel => [sel.candidate.symbol, sel]));
        const ownedSessions = this.sessions().filter(session =>
            session.isRunning && session.paperMode && session.config?.missionRunId === this.state.runId
            && selectionBySymbol.get(session.symbol)?.candidate?.id === session.config?.strategyVersion
        );

        let evidenceChanged = false;
        if (this.dependencies.forward) {
            for (const owned of ownedSessions) {
                if (owned.config?.entriesPaused) continue;
                const sel = selectionBySymbol.get(owned.symbol);
                if (!sel) continue;
                const forward = this.dependencies.forward(sel.candidate);
                const trial = this.dependencies.reviewPaperEvidence?.(sel.candidate, forward);
                const review = assessMissionCandidate({ ...sel, forward, beeTrial:trial?.stage==='demoted' ? trial : sel.beeTrial });
                if (!review.eligible) {
                    evidenceChanged = true;
                    if (trial?.stage === 'demoted') this.requireBackup(sel);
                    await this.dependencies.pause(owned.symbol);
                    this.note('evidence_changed', `Paper evidence changed on ${owned.symbol}: ${review.reasons.join('; ')}`);
                }
            }
        }
        if (!current()) return;
        const activeOwned = ownedSessions.filter(s => !s.config?.entriesPaused);
        if (activeOwned.length > 0 && !evidenceChanged && this.state.phase === 'running' && this.now() < this.state.nextAuditAt) return;
        if (activeOwned.length === 0 && this.state.phase === 'waiting' && this.now() < this.state.nextAuditAt) return;

        // Pause any non-owned sessions before auditing
        const activeOwnedSymbols = new Set(activeOwned.map(s => s.symbol));
        for (const session of this.sessions().filter(s => s.paperMode && s.isRunning && !activeOwnedSymbols.has(s.symbol))) {
            await this.dependencies.pause(session.symbol);
        }
        if (!current()) return;

        this.state.phase = 'auditing';
        const audit = await this.audit();
        if (!current()) return;
        if (audit.errors.length) {
            this.state.phase = 'waiting';
            this.state.nextAuditAt = this.now() + 60_000;
            this.note('audit_incomplete', `${audit.errors.length} paper candidate inspection(s) failed; retrying shortly. No new entries are authorized.`);
            return;
        }

        const orphaned = this.dependencies.unownedPositions?.() || [];
        if (orphaned.length) {
            this.state.phase = 'waiting';
            this.state.nextAuditAt = this.now() + 60_000;
            this.note('waiting_for_flat', 'Ledger positions need restoration; new entries are blocked.');
            return;
        }

        for (const previous of currentSelections) {
            if (audit.rows.some(row=>row.beeTrial?.stage === 'demoted'
                && row.candidate.key === previous.candidate.key)) this.requireBackup(previous);
        }
        const rotations = this.pendingRotations();
        if (rotations.length && this.sessions().some(session=>session.paperMode && session.openPositions?.length)) {
            for (const session of this.sessions().filter(item=>item.paperMode && item.isRunning)) await this.dependencies.pause(session.symbol);
            this.state.phase = 'waiting';
            this.state.nextAuditAt = this.now() + 60_000;
            this.note('waiting_for_flat', 'Paper account has protected positions. Waiting to activate a matching backup.');
            return;
        }
        const retainedDomains = new Map(currentSelections.filter(selection=>selection.beeTrial?.ready)
            .map(selection=>[selection.candidate.symbol,selection.candidate.key]));
        const desiredFleet = selectDistinctSymbolFleet(audit.rows.filter(row=>rotations.length
            ? rotations.some(rotation=>this.backupMatches(row,rotation))
            : !retainedDomains.has(row.candidate.symbol) || retainedDomains.get(row.candidate.symbol) === row.candidate.key), maxSessions);
        if (desiredFleet.length === 0) {
            for (const owned of activeOwned) await this.dependencies.pause(owned.symbol);
            this.state.selections = currentSelections.filter(row=>row.beeTrial?.qualificationId
                && !rotations.some(rotation=>rotation.fromKey===row.candidate.key));
            this.state.selection = this.state.selections[0] || null;
            this.state.phase = 'waiting';
            this.note('waiting', 'No eligible paper candidate in this audit. Continuing research checks; no forced trades.');
            return;
        }

        const desiredBySymbol = new Map(desiredFleet.map(row => [row.candidate.symbol, row]));
        // Pause any owned session whose symbol is no longer in desiredFleet or whose candidate changed
        for (const owned of activeOwned) {
            const nextSel = desiredBySymbol.get(owned.symbol);
            if (!nextSel || nextSel.candidate.id !== owned.config?.strategyVersion) {
                await this.dependencies.pause(owned.symbol);
            }
        }
        if (!current()) return;

        const readySelections = [];
        for (const sel of desiredFleet) {
            const symbol = sel.candidate.symbol;
            const existing = this.sessions().find(s => s.symbol === symbol);
            const alreadyOwnedAndRunning = existing?.isRunning && existing.paperMode
                && !existing.config?.entriesPaused
                && existing.config?.missionRunId === this.state.runId
                && existing.config?.strategyVersion === sel.candidate.id;
            if (alreadyOwnedAndRunning) {
                readySelections.push({ sel, alreadyRunning: true });
                continue;
            }
            if (existing?.openPositions?.length) {
                // Wait for protected position on this symbol to close before rotating
                continue;
            }
            const readiness = await this.dependencies.readiness(sel.candidate);
            if (!current()) return;
            if (readiness.ready) {
                readySelections.push({ sel, alreadyRunning: false });
            }
        }

        if (readySelections.length === 0) {
            this.state.selection = desiredFleet[0] || null;
            this.state.selections = [];
            this.state.phase = 'waiting';
            this.state.nextAuditAt = this.now() + 60_000;
            this.note('waiting', 'Waiting for executable market data or open positions to close before launching fleet sessions.');
            return;
        }

        this.state.selections = readySelections.map(item => item.sel);
        this.state.selection = this.state.selections[0] || null;
        this.state.phase = 'running';
        this.persist();

        const startedLabels = [];
        for (const { sel, alreadyRunning } of readySelections) {
            if (alreadyRunning) {
                const session = this.sessions().find(item=>item.symbol===sel.candidate.symbol && item.isRunning
                    && item.paperMode && item.config?.strategyVersion===sel.candidate.id && !item.config.entriesPaused);
                try { this.confirmPrimary(sel,session); }
                catch (error) { await this.dependencies.pause(sel.candidate.symbol); throw error; }
                startedLabels.push(`${sel.candidate.symbol}/${sel.candidate.strategyId} (retained)`);
                continue;
            }
            const result = await this.dependencies.start(sel.candidate, this.state.runId);
            if (!current()) { await this.dependencies.pause(sel.candidate.symbol); return; }
            const acknowledged = this.sessions().find(session => session.symbol === sel.candidate.symbol
                && session.isRunning && session.paperMode && session.config?.missionRunId === this.state.runId
                && session.config?.strategyVersion === sel.candidate.id && !session.config.entriesPaused);
            if (!result?.success || !acknowledged) throw new Error(result?.error || `Executor did not acknowledge ${sel.candidate.symbol}`);
            try { this.confirmPrimary(sel,acknowledged); }
            catch (error) { await this.dependencies.pause(sel.candidate.symbol); throw error; }
            startedLabels.push(`${sel.candidate.symbol}/${sel.candidate.strategyId}`);
        }
        this.note('started', `SOMA fleet active (${startedLabels.join(', ')}). $250 maximum position per symbol; live trading disabled.`);
    }
}
