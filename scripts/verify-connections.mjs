#!/usr/bin/env node
/**
 * scripts/verify-connections.mjs
 *
 * Fast static contract verifier for SOMA's critical architectural seams
 * registered in SOMA_CONNECTIONS.md.
 *
 * Usage:
 *   node scripts/verify-connections.mjs
 *   node scripts/verify-connections.mjs --update
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const updateDoc = process.argv.includes('--update');

function readFile(relPath) {
    const full = path.resolve(ROOT, relPath);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, 'utf8');
}

const CHECKS = [
    {
        id: 'SEAM-01A',
        name: 'FloatingChat /api/soma/chat notifies CuriosityMind.noteBarryContact',
        file: 'server/routes/somaRoutes.js',
        test: src => src.includes('curiosityMind?.noteBarryContact')
    },
    {
        id: 'SEAM-01B',
        name: 'Voice stream /api/soma/chat/stream notifies CuriosityMind.noteBarryContact',
        file: 'server/conversation/HumanConversationIngress.js',
        test: src => src.includes('curiosityMind?.noteBarryContact')
    },
    {
        id: 'SEAM-01C',
        name: 'Discord inbound message notifies CuriosityMind.noteBarryContact',
        file: 'arbiters/DiscordArbiter.js',
        test: src => src.includes('curiosityMind?.noteBarryContact')
    },
    {
        id: 'SEAM-02',
        name: 'CuriosityMind shares are URL-free in visible text while preserving evidence.sources',
        file: 'core/CuriosityMind.js',
        test: src => src.includes('message = cleanedShareLine;') && src.includes('evidence = { sources: share.sources, question: share.question };')
    },
    {
        id: 'SEAM-03',
        name: 'ProactivePresence normalizes soma_proactive envelope via buildProactiveBrokerMessage',
        file: 'core/ProactivePresence.js',
        test: src => src.includes('function buildProactiveBrokerMessage(') && src.includes("from: 'ProactivePresence'")
    },
    {
        id: 'SEAM-04',
        name: 'DiscordNotificationDelivery authorizes NotificationService and ProactivePresence curiosity shares via gate receipt',
        file: 'server/discord/DiscordNotificationDelivery.js',
        test: src => src.includes('isAuthorizedDiscordEnvelope') && src.includes("envelope?.from === 'ProactivePresence'") && src.includes("'curiosity_share'")
    },
    {
        id: 'SEAM-05',
        name: 'DiscordArbiter routes _isTradingStatusQuestion to grounded central paper trading report',
        file: 'arbiters/DiscordArbiter.js',
        test: src => src.includes('if (this._isTradingStatusQuestion(text))') && src.includes('this._buildTradingStatusReply()') && src.includes('buildCentralPaperTradingReport')
    },
    {
        id: 'SEAM-06',
        name: 'ASI Gap 1: CuriosityMind closed-loop belief calibration & falsification',
        file: 'core/CuriosityMind.js',
        test: src => src.includes('calibrateBelief(') && src.includes('getCalibrationSummary()') && src.includes("type: 'belief_falsified'")
    },
    {
        id: 'SEAM-07',
        name: 'ASI Gap 2: SomaAgenticExecutor wires ProceduralMemory + SkillCompiler + compiled skill recall',
        file: 'core/SomaAgenticExecutor.js',
        test: src => src.includes('this.system?.proceduralMemory?.recordCase') && src.includes('this.system?.skillCompiler?.compileEligible') && src.includes('[COMPILED PROCEDURAL SKILLS]')
    },
    {
        id: 'SEAM-08',
        name: 'ASI Gap 3: SomaBeingKernel & CanonicalStateProjector publish salience-ranked Global Workspace',
        file: 'core/SomaBeingKernel.js',
        test: src => {
            const proj = readFile('core/CanonicalStateProjector.js') || '';
            return src.includes('this.state.globalWorkspace =') && proj.includes("'global_workspace'") && proj.includes("'mind_summary'");
        }
    },
    {
        id: 'SEAM-09',
        name: 'ASI Gap 4: MacroEventArbiter & CrossDomainSynthesisArbiter yield compute during chat/ASI/curiosity',
        file: 'arbiters/MacroEventArbiter.js',
        test: src => {
            const synth = readFile('arbiters/CrossDomainSynthesisArbiter.cjs') || '';
            return src.includes('shouldYieldCompute()') && synth.includes('shouldYieldCompute()') && src.includes('__SOMA_ASI_CYCLE_ACTIVE');
        }
    },
    {
        id: 'SEAM-10',
        name: 'ASI Gap 5: CuriosityMind._proposeRepair feeds SelfEvolutionDirector.recordSelfInquiryDiagnostic',
        file: 'core/SelfEvolutionDirector.js',
        test: src => {
            const mind = readFile('core/CuriosityMind.js') || '';
            return src.includes('async recordSelfInquiryDiagnostic(') && mind.includes('recordSelfInquiryDiagnostic');
        }
    }
];

const results = [];
let failed = 0;

for (const check of CHECKS) {
    const content = readFile(check.file);
    const ok = content !== null && Boolean(check.test(content));
    if (!ok) failed++;
    results.push({ ...check, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  [${check.id}] ${check.name} (${check.file})`);
}

if (updateDoc) {
    const docPath = path.resolve(ROOT, 'SOMA_CONNECTIONS.md');
    const doc = readFile('SOMA_CONNECTIONS.md');
    if (doc) {
        const block = [
            '<!-- CONNECTION_AUDIT:START -->',
            `Last verified: \`${new Date().toISOString()}\` — **${ results.length - failed }/${ results.length } seams passing**`,
            '',
            '| Seam | Status | File | Description |',
            '|---|---|---|---|',
            ...results.map(r => `| \`${r.id}\` | ${r.ok ? 'PASS' : 'FAIL'} | \`${r.file}\` | ${r.name} |`),
            '<!-- CONNECTION_AUDIT:END -->'
        ].join('\n');
        const updated = doc.replace(/<!-- CONNECTION_AUDIT:START -->[\s\S]*?<!-- CONNECTION_AUDIT:END -->/, block);
        fs.writeFileSync(docPath, updated, 'utf8');
        console.log('\nUpdated SOMA_CONNECTIONS.md CONNECTION_AUDIT block.');
    }
}

console.log(`\nSummary: ${results.length - failed}/${results.length} connection seams verified.`);
process.exit(failed > 0 ? 1 : 0);
