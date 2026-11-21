import express from 'express';
import CampaignEngine from '../../core/rpg/CampaignEngine.js';
import KeeperContextBuilder from '../../core/rpg/KeeperContextBuilder.js';
import KeeperTurnService from '../../core/rpg/KeeperTurnService.js';
import CampaignRecaps from '../../core/rpg/CampaignRecaps.js';
import LocalKeeperModel from '../../core/rpg/LocalKeeperModel.js';
import KeeperReferences from '../../core/rpg/KeeperReferences.js';
import { localOnlyGuard } from '../loaders/localOnlyGuard.js';

function defaultLocalModel() {
    try { return new LocalKeeperModel(); }
    catch (error) { return { health: async () => ({ available: false, error: error.message }),
        complete: async () => { throw error; } }; }
}

export default function createCampaignRoutes(system = {}, { engine = new CampaignEngine(), model = defaultLocalModel(),
    recaps = new CampaignRecaps({ engine }), references = new KeeperReferences() } = {}) {
    const router = express.Router();
    const contexts = new KeeperContextBuilder({ engine, references });
    const turns = new KeeperTurnService({ engine, contexts, model, recaps });
    system.campaignEngine = engine;
    router.use(localOnlyGuard);
    router.use((req, res, next) => {
        const origin = req.get('origin');
        if (origin) {
            try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ success: false, error: 'Campaign controls require the same origin' }); }
            catch { return res.status(403).json({ success: false, error: 'Invalid origin' }); }
        }
        next();
    });
    const handle = fn => async (req, res) => {
        try { res.json({ success: true, ...await fn(req) }); }
        catch (error) { res.status(error.status || 500).json({ success: false, error: error.message }); }
    };
    router.get('/health', handle(async () => ({ model: await model?.health?.() || { available: false },
        references: await references?.health?.() || { status: 'unavailable' },
        ruleset: 'soma-percentile-v1', fullPublishedRules: false, audioActionExecution: false })));
    router.post('/:id', handle(req => ({ view: engine.create(req.params.id) })));
    router.get('/:id', handle(req => ({ view: engine.view(req.params.id) })));
    router.post('/:id/command', handle(req => engine.execute(req.params.id, req.body)));
    router.post('/:id/turn', handle(req => turns.turn(req.params.id, req.body)));
    router.post('/:id/context', handle(async req => ({ context: await contexts.buildWithReferences(req.params.id, req.body) })));
    router.post('/:id/recaps', handle(req => ({ manifest: recaps.export(req.params.id, req.body) })));
    router.post('/:id/end', handle(req => turns.turn(req.params.id, { ...req.body, text: 'End the session', mode: 'auto', useModel: false })));
    router.get('/:id/recaps/:sessionId/public', handle(req => recaps.publicRecap(req.params.id, req.params.sessionId)));
    router.get('/:id/enrollment-roster', handle(() => ({ roster: system.tabletopIdentity?.get('room-table')?.roster || [] })));
    return router;
}
