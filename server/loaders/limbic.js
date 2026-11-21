import { LimbicArbiter } from '../../arbiters/LimbicArbiter.js';
import { InternalInstinctCore } from '../../arbiters/InternalInstinctCore.js';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const soul = require('../../arbiters/SoulArbiter.cjs');

export async function loadLimbicSystem(system) {
    console.log('\n[Loader] 🧠 Initializing Limbic System & Soul...');

    const limbicArbiter = new LimbicArbiter({
        messageBroker: system.messageBroker
    });
    
    const iic = new InternalInstinctCore({
        limbicArbiter: limbicArbiter,
        quadBrain: system.quadBrain,
        messageBroker: system.messageBroker
    });

    try {
        soul.initialize();
        console.log(`[Loader] ✨ SoulArbiter connected (${soul.entries.length} felt memories)`);
    } catch (e) {
        console.warn(`[Loader] ⚠️ SoulArbiter initialization error: ${e.message}`);
    }

    await limbicArbiter.initialize();
    await iic.initialize();

    return {
        limbicArbiter,
        internalInstinctCore: iic,
        soul,
        soulArbiter: soul
    };
}
