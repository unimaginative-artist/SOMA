import { createSelfModificationVerdict, parseMaxApprovalVerdict, SelfModificationDecision } from '../core/SelfModificationProtocol.js';

/**
 * arbiters/MaxApprovalShim.js
 *
 * Delegated peer-review and preflight approval shim for autonomous self-modification.
 * Interfaces with MAX (Machine B / Local fallback) so SOMA can propose code repairs,
 * receive syntax/safety critiques, and promote validated changes without human deadlock.
 */

export class MaxApprovalShim {
    constructor(config = {}) {
        this.name = config.name || 'MaxApprovalShim';
        this.system = config.system || null;
        this.maxAgentBridge = config.maxAgentBridge || null;
        this.logger = config.logger || console;
    }

    async initialize(options = {}) {
        if (options.maxAgentBridge) {
            this.maxAgentBridge = options.maxAgentBridge;
        } else if (!this.maxAgentBridge && this.system) {
            this.maxAgentBridge = this.system.maxBridge || this.system.maxAgentBridge || null;
        }
        return this;
    }

    /**
     * Request preflight peer review / approval from MAX.
     * @param {Object} params
     * @param {string} params.filepath - File undergoing repair
     * @param {string} params.request - Description and patch candidate
     * @returns {Promise<object>} A typed, fail-closed MAX preflight verdict.
     */
    async requestApproval({ filepath, request }) {
        const bridge = this.maxAgentBridge || this.system?.maxBridge || this.system?.maxAgentBridge;
        if (!bridge) {
            return createSelfModificationVerdict({ decision: SelfModificationDecision.UNAVAILABLE,
                stage: 'authorization', authority: 'max', reason: 'MAX bridge unconfigured' });
        }

        try {
            if (typeof bridge.isAvailable !== 'function' || !(await bridge.isAvailable())) {
                return createSelfModificationVerdict({ decision: SelfModificationDecision.UNAVAILABLE,
                    stage: 'authorization', authority: 'max', reason: 'MAX is offline' });
            }
            // Live bilateral critique handshake with MAX
            const prompt = `Review this SOMA code repair for syntax and safety. File: ${filepath}\n${String(request).slice(0, 3000)}\nStart your answer with exactly [APPROVED] or [REJECTED] and a brief reason.`;
            const critique = await bridge.chat(prompt, { temperature: 0, maxTokens: 1024 });
            const verdict = parseMaxApprovalVerdict(critique);
            this.logger.log?.(`[${this.name}] MAX peer review for ${filepath}: ${verdict.decision}`);
            return { ...verdict, reviewer: 'max', evidence: critique };
        } catch (err) {
            this.logger.warn?.(`[${this.name}] MAX peer review failed for ${filepath}: ${err.message}`);
            return createSelfModificationVerdict({ decision: SelfModificationDecision.ERROR,
                stage: 'authorization', authority: 'max', reason: `MAX peer review failed: ${err.message}` });
        }
    }
}

export default MaxApprovalShim;
