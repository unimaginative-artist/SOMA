import express from 'express';
import { requireSelfModificationOperatorAuth } from '../loaders/authMiddleware.js';
import { startArchivedResearchAdoption, ARCHIVED_RESEARCH_COMPARISON } from '../../core/ArchivedResearchAdoption.js';

export default function archivedResearchRoutes(system) {
    const router = express.Router();
    router.use(requireSelfModificationOperatorAuth);
    router.post('/adopt', async (req, res) => {
        if (Object.keys(req.body || {}).length) return res.status(400).json({ success: false,
            error: 'This operator action accepts no patch, budget, evaluator, or reviewer overrides' });
        if (system.asiKernel?.getStatus?.().busy || system.agenticExecutor?._executionActive) {
            return res.status(409).json({ success: false, error: 'Wait for an idle runtime before starting archived repair review' });
        }
        try { res.status(202).json({ success: true, ...await startArchivedResearchAdoption({ system }) }); }
        catch (error) { res.status(409).json({ success: false, error: error.message }); }
    });
    router.get('/status', (_req, res) => {
        const jobId = 'operator-adopt-' + ARCHIVED_RESEARCH_COMPARISON;
        const job = system.executionJobStore?.getJob?.(jobId);
        const promotion = system.selfModificationGovernance?.records?.find(record => record.goalId === jobId);
        res.json({ success: true, job: job ? { id: jobId, status: job.status, summary: job.summary, result: job.result } : null,
            promotion: promotion ? { id: promotion.id, status: promotion.status, deployment: promotion.deployment?.status,
                probationEndsAt: promotion.probationEndsAt, origin: promotion.origin } : null });
    });
    return router;
}
