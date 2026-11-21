import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import { resolveWithinRoot } from '../../core/PathSafety.js';

const PREFERRED_BRAINS = new Set(['auto', 'LOGOS', 'AURORA', 'THALAMUS', 'PROMETHEUS']);

export function createIdentityPersonaRoutes(system) {
    const router = Router();
    router.get('/personas', (_req, res) => {
        const arbiter = system.identityArbiter;
        const personas = [...(arbiter?.personas?.values() || [])];
        res.json({ success: true, personas, meta: {
            ready: Boolean(arbiter), count: personas.length, loadedFrom: arbiter?.repoPath || null,
            lobes: arbiter?.lobeIndex ? Object.fromEntries([...arbiter.lobeIndex].map(([lobe, names]) => [lobe, names.size])) : {}
        } });
    });
    router.get('/active', (_req, res) => res.json({ success: true, active: system.identityArbiter?.getActivePersona?.() || null }));
    router.post('/active', (req, res) => {
        const arbiter = system.identityArbiter;
        if (!arbiter) return res.status(503).json({ success: false, error: 'Persona library unavailable' });
        const name = req.body?.name ?? null;
        if (name !== null && (typeof name !== 'string' || !name.trim())) {
            return res.status(400).json({ success: false, error: 'Provide a persona name or null' });
        }
        const persona = name ? arbiter.personas.get(name) : null;
        if (name && !persona) return res.status(404).json({ success: false, error: 'Persona not found' });
        if (persona?.editable === false) {
            return res.status(409).json({ success: false, error: 'This reviewed profile is selected by its task, not activated globally' });
        }
        res.json({ success: true, active: arbiter.setActivePersona(name), scope: 'legacy_routing_hint' });
    });
    router.post('/persona/update', async (req, res) => {
        const { name, updates } = req.body || {};
        if (typeof name !== 'string' || !name.trim() || !updates || typeof updates !== 'object' || Array.isArray(updates)
            || Object.keys(updates).length !== 1
            || !Object.hasOwn(updates, 'preferredBrain') || !PREFERRED_BRAINS.has(updates.preferredBrain)) {
            return res.status(400).json({ success: false, error: 'Only a supported preferredBrain can be updated' });
        }
        const arbiter = system.identityArbiter;
        const persona = arbiter?.personas?.get(name);
        if (!persona) return res.status(404).json({ success: false, error: 'Persona not found' });
        if (persona.editable === false || !persona.path) return res.status(409).json({ success: false, error: 'Persona is not editable' });
        try {
            const root = await fs.realpath(arbiter.repoPath);
            const requested = resolveWithinRoot(root, persona.path, 'Persona card');
            const file = resolveWithinRoot(root, await fs.realpath(requested), 'Persona card');
            const stat = await fs.stat(file);
            if (!file.toLowerCase().endsWith('.md') || !stat.isFile() || stat.size > 128 * 1024) {
                return res.status(409).json({ success: false, error: 'Persona card is not an editable Markdown file' });
            }
            const original = await fs.readFile(file, 'utf8');
            const front = original.match(/^(---(\r?\n))([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
            const registeredName = front?.[3].match(/^name:[ \t]*(.*?)\s*$/m)?.[1];
            if (registeredName !== name) return res.status(409).json({ success: false, error: 'Persona card no longer matches the registry' });
            const preference = `preferredBrain: ${updates.preferredBrain}`;
            const lines = front[3].split(/\r?\n/).filter(line => !/^preferredBrain\s*:/.test(line));
            lines.push(preference);
            await fs.writeFile(file, front[1] + lines.join(front[2]) + front[4] + original.slice(front[0].length), 'utf8');
            res.json({ success: true, persona: arbiter.updatePersona(name, { preferredBrain: updates.preferredBrain }) });
        } catch {
            res.status(409).json({ success: false, error: 'Could not update the registered persona card' });
        }
    });
    return router;
}
