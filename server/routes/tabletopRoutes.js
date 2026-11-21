import express from 'express';
import TabletopIdentity, { parseTableIntroduction } from '../../core/TabletopIdentity.js';
import TabletopObserver from '../../core/TabletopObserver.js';
import { localOnlyGuard } from '../loaders/localOnlyGuard.js';

/** Local room enrollment; no game tools, device capture or external inference. */
export default function createTabletopRoutes(system = {}, { identity = new TabletopIdentity(),
    observer = new TabletopObserver() } = {}) {
    const router = express.Router();
    system.tabletopIdentity = identity;
    system.tabletopObserver = observer;
    router.use(localOnlyGuard);
    router.use((req, res, next) => {
        const origin = req.get('origin');
        if (origin) {
            try {
                if (new URL(origin).host !== req.get('host')) {
                    return res.status(403).json({ success: false, error: 'Table enrollment requires the same origin' });
                }
            } catch { return res.status(403).json({ success: false, error: 'Invalid request origin' }); }
        }
        next();
    });
    const handle = fn => async (req, res) => {
        try { res.json({ success: true, ...await fn(req) }); }
        catch (error) { res.status(error.status || 503).json({ success: false, error: error.message }); }
    };
    const audio = body => {
        if (typeof body.audioPcm16 !== 'string' || body.audioPcm16.length > 855_000 || body.sampleRate !== 16000) {
            const error = new Error('Expected at most 20 seconds of 16 kHz mono PCM'); error.status = 400; throw error;
        }
        return { audioPcm16: body.audioPcm16, sampleRate: body.sampleRate };
    };
    router.get('/health', handle(() => ({ worker: observer.getStatus(),
        capabilities: { enrollment: true, passiveRoomObservations: true, activeSpeaker: 'EXPERIMENTAL_HEURISTIC',
            trainedFaceRecognition: false, trainedSpeakerRecognition: false, overlapDetection: false,
            automaticGameActions: false, externalInference: false } })));
    router.post('/sessions/:id', handle(req => ({ session: identity.create(req.params.id) })));
    router.get('/sessions/:id', handle(req => ({ session: identity.get(req.params.id) })));
    router.post('/sessions/:id/start', handle(req => ({ session: identity.start(req.params.id) })));
    router.post('/sessions/:id/stop', handle(req => {
        const session = identity.stop(req.params.id, req.body.streamId);
        observer.stop();
        return { session };
    }));
    router.post('/sessions/:id/observe', handle(async req => {
        identity.checkObservation(req.params.id, req.body);
        const result = await observer.request('observe', req.body);
        const observation = identity.ingest(req.params.id, result);
        return { observation };
    }));
    router.post('/sessions/:id/introduction', handle(async req => {
        identity._live(req.params.id, req.body.streamId);
        const media = audio(req.body);
        const result = await observer.request('transcribe', media);
        identity._live(req.params.id, req.body.streamId);
        return { ...result, draft: parseTableIntroduction(result.text), requiresConfirmation: true };
    }));
    router.post('/sessions/:id/enroll', handle(async req => {
        identity._live(req.params.id, req.body.streamId);
        const { descriptor } = await observer.request('voice_descriptor', audio(req.body));
        if (!descriptor) {
            const error = new Error('Record at least two seconds with enough clear speech, one player at a time');
            error.status = 400; throw error;
        }
        return { session: identity.enroll(req.params.id, { ...req.body, voiceDescriptor: descriptor }) };
    }));
    router.post('/sessions/:id/voice-hint', handle(async req => {
        identity._live(req.params.id, req.body.streamId);
        const { descriptor } = await observer.request('voice_descriptor', audio(req.body));
        return { hint: descriptor ? identity.voiceHint(req.params.id, req.body.streamId, descriptor, req.body.capturedAtMs)
            : { status: 'INSUFFICIENT_AUDIO', candidate: null } };
    }));
    return router;
}
