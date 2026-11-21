export class EvidenceOverlapArbiter {
    constructor({ name = 'EvidenceOverlapArbiter' } = {}) {
        this.name = name;
        this.capabilities = ['evidence-id-overlap'];
        this.ready = false;
    }

    async initialize() {
        this.ready = true;
    }

    async shutdown() {
        this.ready = false;
    }

    compare({ left, right }) {
        if (!this.ready) throw new Error('Evidence overlap arbiter is not initialized');
        const asSet = ids => {
            if (!Array.isArray(ids) || ids.length > 100
                || Array.from(ids).some(id => typeof id !== 'string' || !id.trim() || id.length > 200)) {
                throw new TypeError('Supply up to 100 nonempty evidence IDs per list, at most 200 characters each');
            }
            return new Set(ids);
        };
        const a = asSet(left);
        const b = asSet(right);
        return {
            shared: [...a].filter(id => b.has(id)),
            leftOnly: [...a].filter(id => !b.has(id)),
            rightOnly: [...b].filter(id => !a.has(id))
        };
    }
}
