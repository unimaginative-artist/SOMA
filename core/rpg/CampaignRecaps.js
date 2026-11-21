import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteJson } from '../AtomicJsonStore.cjs';
import { factVisible, gameError, gameId } from './CampaignEngine.js';

function atomicText(file, text) {
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let handle;
    try {
        handle = fs.openSync(temp, 'wx'); fs.writeFileSync(handle, text, 'utf8'); fs.fsyncSync(handle);
        fs.closeSync(handle); handle = null; fs.renameSync(temp, file);
    } finally {
        if (handle !== null && handle !== undefined) fs.closeSync(handle);
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
}
const bullet = text => `- ${String(text).replace(/\s+/g, ' ').trim()}`;

export class CampaignRecaps {
    constructor({ engine, dataDir = path.resolve('data/tabletop/recaps') } = {}) {
        this.engine = engine; this.dataDir = path.resolve(dataDir);
    }
    export(campaignId, { sessionId, expectedRevision }) {
        gameId(sessionId);
        return this.engine._lock(campaignId, () => {
            const snapshot = this.engine.snapshot(campaignId);
            if (snapshot.revision !== expectedRevision) gameError('Campaign changed before recap export', 409);
            const world = snapshot.world;
            const directory = path.join(this.dataDir, gameId(campaignId), sessionId);
            fs.mkdirSync(directory, { recursive: true });
            atomicWriteJson(path.join(directory, 'manifest.json'), { campaignId, sessionId, complete: false,
                revision: snapshot.revision, generation: snapshot.generation });
            const history = snapshot.events.filter(event => !['addLore','CREATE'].includes(event.type)).slice(-30)
                .map(event => bullet(event.receipt.text)).join('\n');
            const publicFacts = world.facts.filter(fact => factVisible(fact)).map(fact => bullet(fact.text)).join('\n');
            const npcState = Object.values(world.npcs).filter(npc => npc.locationId === world.sceneId)
                .map(npc => `${npc.name} is ${npc.hp > 0 ? 'alive' : 'dead'}.`).join(' ');
            const readout = `${world.title}. The party is at ${world.locations[world.sceneId].name}. ${world.minutes} in-game minutes have elapsed. ${npcState}\n\n${history || 'No game actions have been committed yet.'}`;
            const metadata = `Campaign: ${campaignId}\nSession: ${sessionId}\nRevision: ${snapshot.revision}\nTimeline: ${snapshot.generation}\nHead: ${snapshot.head}\nRules: ${world.ruleset}\n`;
            const output = [];
            const save = (relative, content, audience) => {
                atomicText(path.join(directory, relative), content);
                output.push({ file: relative, audience, sha256: createHash('sha256').update(content).digest('hex') });
            };
            save('party-recap.md', `# ${world.title} — party recap\n\n${metadata}\n## Read aloud\n\n${readout}\n\n## Known facts\n\n${publicFacts}\n`, 'public');
            for (const character of Object.values(world.characters)) {
                const privateFacts = world.facts.filter(fact => fact.visibility !== 'public' &&
                    factVisible(fact, { kind: 'character', id: character.id })).map(fact => bullet(fact.text)).join('\n');
                const sheet = [`Health: ${character.hp}/${character.maxHp}`, `Sanity: ${character.sanity}`,
                    `Skills: ${Object.entries(character.skills).map(([key,value]) => `${key} ${value}`).join(', ')}`,
                    `Inventory: ${Object.entries(character.inventory).map(([key,value]) => `${key} × ${value}`).join(', ') || 'none'}`,
                    `Conditions: ${character.conditions.join(', ') || 'none'}`].map(bullet).join('\n');
                const changes = snapshot.events.flatMap(event => event.receipt.changes || [])
                    .filter(change => change.actorId === character.id || change.targetId === character.id || change.to === character.id || change.from === character.id)
                    .map(change => bullet(JSON.stringify(change))).join('\n');
                save(`characters/${character.id}.md`, `# ${character.name}\n\nPlayer: ${character.playerName}\nCharacter ID: ${character.id}\n${metadata}\n## Current sheet\n\n${sheet}\n\n## Public recap — safe to read aloud\n\n${readout}\n\n## Accepted character changes\n\n${changes || 'No recorded changes.'}\n\n## Character-private continuity — do not read to the room\n\n${privateFacts || 'None recorded.'}\n\n## Next session\n\nResume at ${world.locations[world.sceneId].name}. Player goals remain open until declared or recorded.\n`, `character:${character.id}`);
            }
            save('keeper-continuity.md', `# Keeper-only continuity\n\n${metadata}\nDo not read this file to the room.\n\n\`\`\`json\n${JSON.stringify(world, null, 2)}\n\`\`\`\n`, 'keeper');
            const manifest = { campaignId, sessionId, revision: snapshot.revision, generation: snapshot.generation,
                head: snapshot.head, complete: true, files: output };
            atomicWriteJson(path.join(directory, 'manifest.json'), manifest);
            return manifest;
        });
    }
    publicRecap(campaignId, sessionId) {
        const directory = path.join(this.dataDir, gameId(campaignId), gameId(sessionId));
        const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
        if (!manifest.complete) gameError('This recap export is incomplete; export it again', 409);
        const current = this.engine.snapshot(campaignId);
        const stale = manifest.head !== current.head || manifest.generation !== current.generation;
        const text = fs.readFileSync(path.join(directory, 'party-recap.md'), 'utf8');
        if (createHash('sha256').update(text).digest('hex') !== manifest.files.find(file => file.file === 'party-recap.md')?.sha256) {
            gameError('Public recap does not match its manifest; export it again', 409);
        }
        return { stale, revision: manifest.revision, text };
    }
}

export default CampaignRecaps;
