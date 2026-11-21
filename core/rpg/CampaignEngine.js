import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { atomicWriteJson, readJsonWithRecovery } from '../AtomicJsonStore.cjs';
import { harborScenario } from './HarborScenario.js';

const clone = value => structuredClone(value);
const ordered = value => Array.isArray(value) ? value.map(ordered) :
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
export function gameError(message, status = 400) {
    const error = new Error(message); error.status = status; throw error;
}
export function gameId(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value) ||
        Object.hasOwn(Object.prototype, value) || value === 'prototype') gameError('Invalid campaign or request ID');
    return value;
}
function name(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\x00-\x1f<>]/.test(value)) gameError('Invalid name');
    return value.trim();
}
function itemKey(value) {
    const item = name(value).toLocaleLowerCase();
    if (Object.hasOwn(Object.prototype, item) || item === 'prototype') gameError('Invalid item name');
    return item;
}
function integer(value, min, max, label) {
    if (!Number.isInteger(value) || value < min || value > max) gameError(`Invalid ${label}`);
    return value;
}
function cleanText(value, label = 'text', max = 2000) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) gameError(`Invalid ${label}`);
    return value.trim();
}
function exactKeys(value, allowed) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
        gameError('Unsupported command fields');
    }
}

export function activeEvents(document) {
    const byId = new Map(document.events.map(event => [event.id, event]));
    const result = []; const visited = new Set();
    let cursor = document.head;
    while (cursor) {
        if (visited.has(cursor) || !byId.has(cursor)) gameError('Campaign history is inconsistent', 500);
        visited.add(cursor);
        const event = byId.get(cursor); result.push(event); cursor = event.parent;
    }
    return result.reverse();
}

export function factVisible(fact, audience = { kind: 'public' }) {
    if (audience.kind === 'keeper') return true;
    if (fact.visibility === 'public') return true;
    return ['npc', 'character'].includes(audience.kind) && fact.knownBy.includes(audience.id);
}

/** One durable aggregate: state, receipts, history heads and idempotency records commit together. */
export class CampaignEngine {
    constructor({ dataDir = path.resolve('data/tabletop/campaigns'), rng = sides => randomInt(1, sides+1), now = Date.now } = {}) {
        this.dataDir = path.resolve(dataDir); this.rng = rng; this.now = now;
    }
    _file(id) { return path.join(this.dataDir, `${gameId(id)}.json`); }
    _read(id) {
        const file = this._file(id);
        if (!fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) gameError('Campaign not found', 404);
        const result = readJsonWithRecovery(file);
        const document = result.value;
        if (document.schema !== 1 || document.id !== id || !Array.isArray(document.events) || !document.requests) {
            gameError('Invalid campaign store', 500);
        }
        activeEvents(document);
        return { document, recovered: result.recovered };
    }
    _lock(id, operation) {
        const file = this._file(id); fs.mkdirSync(this.dataDir, { recursive: true });
        const lock = `${file}.lock`;
        let descriptor;
        try { descriptor = fs.openSync(lock, 'wx'); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            // Remove only an explicitly identified dead writer's own lock.
            let owner;
            try { owner = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch {}
            let dead = false;
            if (Number.isInteger(owner?.pid) && owner.pid > 0) {
                try { process.kill(owner.pid, 0); } catch (e) { dead = e.code === 'ESRCH'; }
            }
            if (!dead) gameError('Campaign is being updated; retry this request', 409);
            fs.unlinkSync(lock);
            try { descriptor = fs.openSync(lock, 'wx'); } catch { gameError('Campaign is busy', 409); }
        }
        try {
            fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, at: this.now() }));
            return operation();
        } finally { fs.closeSync(descriptor); fs.unlinkSync(lock); }
    }
    create(id) {
        return this._lock(id, () => {
            const file = this._file(id);
            if (!fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) {
                const event = { id: 'origin', parent: null, type: 'CREATE', actorId: null, at: this.now(),
                    receipt: { text: 'The investigation begins in the headquarters hallway.', rolls: [] }, after: harborScenario() };
                atomicWriteJson(file, { schema: 1, id, revision: 0, generation: randomUUID(), head: event.id,
                    events: [event], controls: [], requests: {} });
            }
            return this.view(id);
        });
    }
    snapshot(id) {
        const { document, recovered } = this._read(id);
        const events = activeEvents(document);
        return { id, revision: document.revision, generation: document.generation, head: document.head,
            world: clone(events.at(-1).after), events: clone(events), recovered };
    }
    view(id, audience = { kind: 'public' }) {
        const snapshot = this.snapshot(id); const world = snapshot.world;
        this.validateAudience(world, audience);
        const npcs = Object.fromEntries(Object.entries(world.npcs)
            .filter(([, row]) => audience.kind === 'keeper' || row.locationId === world.sceneId || (audience.kind === 'npc' && row.id === audience.id))
            .map(([id, row]) => [id, audience.kind === 'keeper' || (audience.kind === 'npc' && id === audience.id)
                ? row : { id, name: row.name, locationId: row.locationId, condition: row.hp > 0 ? 'alive' : 'dead',
                    visibleEquipment: Object.keys(row.inventory) }]));
        return { id, revision: snapshot.revision, generation: snapshot.generation, head: snapshot.head,
            recovered: snapshot.recovered, world: { ruleset: world.ruleset, title: world.title, sceneId: world.sceneId,
                location: world.locations[world.sceneId], minutes: world.minutes, alert: world.alert, paused: world.paused,
                characters: world.characters, npcs, facts: world.facts.filter(fact => factVisible(fact, audience)) },
            history: snapshot.events.map(({ id, parent, type, actorId, at, receipt }) => ({ id, parent, type, actorId, at, receipt })),
            rulesNote: 'Original lightweight percentile rules; full Call of Cthulhu and D&D rules are not implemented.' };
    }
    validateAudience(world, audience) {
        if (!audience || !['public','keeper','npc','character'].includes(audience.kind)) gameError('Invalid context audience');
        if (['npc','character'].includes(audience.kind)) gameId(audience.id);
        if (audience.kind === 'npc' && !Object.hasOwn(world.npcs, audience.id)) gameError('Unknown NPC');
        if (audience.kind === 'character' && !Object.hasOwn(world.characters, audience.id)) gameError('Unknown character');
    }
    _roll(sides, label, rolls) {
        const result = this.rng(sides); integer(result, 1, sides, 'random result');
        const roll = { sides, result, label }; rolls.push(roll); return result;
    }
    execute(id, { requestId, expectedRevision, command }) {
        gameId(requestId);
        if (!command || typeof command.type !== 'string') gameError('A typed game command is required');
        const digest = createHash('sha256').update(JSON.stringify(ordered(command))).digest('hex');
        return this._lock(id, () => {
            const { document } = this._read(id);
            const previous = Object.hasOwn(document.requests, requestId) ? document.requests[requestId] : null;
            if (previous) {
                if (previous.digest !== digest) gameError('Request ID reused with different command', 409);
                const active = previous.control || activeEvents(document).some(event => event.id === previous.eventId);
                return { replayed: true, active: Boolean(active), receipt: active ? previous.receipt :
                    { text: 'That action was rolled back and has not been executed again.', rolls: [], retracted: true }, eventId: previous.eventId, view: this.view(id) };
            }
            if (!Number.isInteger(expectedRevision) || expectedRevision !== document.revision) gameError('Campaign changed; refresh and retry', 409);
            if (document.events.length + document.controls.length >= 2000) gameError('This prototype history is full; export the campaign before continuing', 409);
            if (command.type === 'rollback') return this._rollback(document, requestId, digest, command);
            const world = clone(activeEvents(document).at(-1).after);
            if (world.paused && !['resume','endSession','correctCharacter','addCharacter','addRoster','addLore'].includes(command.type)) {
                gameError('The game is paused', 409);
            }
            const eventId = randomUUID();
            const receipt = this._resolve(world, command, eventId);
            const event = { id: eventId, parent: document.head, type: command.type, actorId: command.actorId || null,
                at: this.now(), receipt, after: world };
            document.events.push(event); document.head = eventId; document.revision++;
            document.requests[requestId] = { digest, eventId, receipt };
            atomicWriteJson(this._file(id), document);
            return { replayed: false, active: true, receipt, eventId, view: this.view(id) };
        });
    }
    _rollback(document, requestId, digest, command) {
        exactKeys(command, ['type','targetEventId']);
        const active = activeEvents(document);
        const target = command.targetEventId ? active.find(event => event.id === command.targetEventId) :
            [...active].reverse().find(event => !['CREATE','addCharacter','addRoster','pause','resume','endSession'].includes(event.type));
        if (!target || !target.parent) gameError('No accepted action to roll back', 409);
        const removed = active.slice(active.findIndex(event => event.id === target.id));
        document.head = target.parent; document.revision++; document.generation = randomUUID();
        const controlId = randomUUID();
        const receipt = { text: `Rolled back ${removed.length} accepted event${removed.length === 1 ? '' : 's'} to before ${target.type}.`,
            rolls: [], removedEventIds: removed.map(event => event.id), restoredHead: document.head };
        document.controls.push({ id: controlId, type: 'rollback', at: this.now(), receipt });
        document.requests[requestId] = { digest, eventId: controlId, receipt, control: true };
        atomicWriteJson(this._file(document.id), document);
        return { replayed: false, active: true, receipt, eventId: controlId, view: this.view(document.id) };
    }
    _resolve(world, command, eventId) {
        for (const field of ['actorId','npcId','itemId','takeItemId','locationId']) if (command[field] !== undefined) gameId(command[field]);
        const rolls = []; const revealedFacts = []; const changes = [];
        const actor = command.actorId ? world.characters[command.actorId] : null;
        const requireActor = () => { if (!actor) gameError('Choose a registered character'); if (actor.hp <= 0) gameError('That character cannot act at zero health'); };
        let text;
        switch (command.type) {
            case 'addRoster': {
                exactKeys(command, ['type','characters']);
                if (!Array.isArray(command.characters) || !command.characters.length || command.characters.length > 12) gameError('Invalid roster import');
                const receipts = command.characters.map(row => this._resolve(world, { ...row, type: 'addCharacter' }, eventId));
                text = receipts.map(row => row.text).join(' '); changes.push(...receipts.flatMap(row => row.changes)); break;
            }
            case 'addCharacter': {
                exactKeys(command, ['type','playerName','characterName','characterId','playerId']);
                const characterId = command.characterId ? gameId(command.characterId) : randomUUID();
                if (world.characters[characterId]) gameError('Character already exists', 409);
                if (Object.keys(world.characters).length >= 12) gameError('At most 12 characters are supported');
                const playerName = name(command.playerName), characterName = name(command.characterName);
                if (Object.values(world.characters).some(row => row.name.toLocaleLowerCase() === characterName.toLocaleLowerCase())) gameError('Character name already exists', 409);
                world.characters[characterId] = { id: characterId, playerId: command.playerId ? gameId(command.playerId) : randomUUID(),
                    playerName, name: characterName, hp: 10, maxHp: 10, sanity: 60,
                    skills: { search: 60, fight: 50, persuade: 50 }, inventory: { knife: 1 }, conditions: [] };
                changes.push({ kind: 'character_added', characterId });
                text = `${playerName} joins as ${characterName}.`; break;
            }
            case 'correctCharacter': {
                exactKeys(command, ['type','actorId','field','value','reason']);
                if (!actor) gameError('Unknown character');
                cleanText(command.reason, 'correction reason', 300);
                const allowed = ['hp','maxHp','sanity','search','fight','persuade'];
                if (!allowed.includes(command.field)) gameError('Unsupported sheet field');
                const isSkill = ['search','fight','persuade'].includes(command.field);
                const value = integer(command.value, command.field === 'maxHp' ? 1 : 0,
                    isSkill || command.field === 'sanity' ? 100 : 1000, 'sheet value');
                if ((command.field === 'hp' && value > actor.maxHp) || (command.field === 'maxHp' && value < actor.hp)) gameError('Health must remain within maximum health');
                const target = isSkill ? actor.skills : actor; const before = target[command.field]; target[command.field] = value;
                changes.push({ kind: 'sheet_correction', actorId: actor.id, field: command.field, before, after: value, reason: command.reason });
                text = `${actor.name}: ${command.field} corrected from ${before} to ${value}.`; break;
            }
            case 'move': {
                exactKeys(command, ['type','actorId','locationId']); requireActor();
                if (!world.locations[world.sceneId].exits.includes(command.locationId)) gameError('That location is not reachable from here');
                world.sceneId = command.locationId; world.minutes++;
                text = `The party enters ${world.locations[world.sceneId].name}. ${world.locations[world.sceneId].description}`; break;
            }
            case 'check': {
                exactKeys(command, ['type','actorId','skill']); requireActor();
                if (!Object.hasOwn(actor.skills, command.skill || '')) gameError('Unknown skill');
                const roll = this._roll(100, command.skill, rolls); const target = actor.skills[command.skill];
                text = `${actor.name}: ${command.skill} ${roll} against ${target} — ${roll <= target ? 'success' : 'failure'}.`; break;
            }
            case 'search': {
                exactKeys(command, ['type','actorId','target']); requireActor();
                if (world.sceneId !== 'office' || command.target !== 'desk') gameError('The desk is in the general’s office');
                const roll = this._roll(100, 'search', rolls); world.minutes += 5;
                const success = roll <= actor.skills.search;
                text = `${actor.name} searches the desk: ${roll} against ${actor.skills.search} — ${success ? 'success' : 'failure'}.`;
                if (success) {
                    const fact = world.facts.find(row => row.id === 'desk-letter');
                    if (fact.visibility !== 'public') { fact.visibility = 'public'; fact.sourceEventId = eventId; revealedFacts.push(fact.id); }
                    text += ` ${fact.text}`;
                } else text += ' No new clue is established; another approach remains possible.';
                break;
            }
            case 'attack': {
                exactKeys(command, ['type','actorId','npcId','takeItemId']); requireActor();
                const npc = world.npcs[command.npcId];
                if (!npc || npc.locationId !== world.sceneId || npc.hp <= 0) gameError('Choose a living NPC in this scene');
                if (command.takeItemId && !Object.hasOwn(npc.inventory, command.takeItemId)) gameError('The NPC does not have that item');
                const hit = this._roll(100, 'fight', rolls); world.alert++; world.minutes++;
                const damage = hit <= actor.skills.fight ? this._roll(6, 'damage', rolls) : 0;
                const before = npc.hp; npc.hp = Math.max(0, npc.hp-damage);
                changes.push({ kind: 'npc_health', npcId: npc.id, before, after: npc.hp });
                text = `${actor.name} attacks ${npc.name}: ${hit} against ${actor.skills.fight}. ${damage ? `${damage} damage.` : 'The attack misses.'} ${npc.name} is ${npc.hp > 0 ? 'alive' : 'dead'}. Headquarters alert rises to ${world.alert}.`;
                if (command.takeItemId && npc.hp === 0) {
                    const item = command.takeItemId; npc.inventory[item]--; if (!npc.inventory[item]) delete npc.inventory[item];
                    actor.inventory[item] = (actor.inventory[item] || 0)+1;
                    changes.push({ kind: 'item_transfer', item, from: npc.id, to: actor.id, quantity: 1 });
                    text += ` ${actor.name} takes the ${item}.`;
                }
                break;
            }
            case 'take': {
                exactKeys(command, ['type','actorId','npcId','itemId']); requireActor();
                const npc = world.npcs[command.npcId];
                if (!npc || npc.locationId !== world.sceneId || npc.hp > 0 || !Object.hasOwn(npc.inventory, command.itemId)) gameError('That item cannot be taken from this NPC now');
                npc.inventory[command.itemId]--; if (!npc.inventory[command.itemId]) delete npc.inventory[command.itemId];
                actor.inventory[command.itemId] = (actor.inventory[command.itemId] || 0)+1;
                changes.push({ kind: 'item_transfer', item: command.itemId, from: npc.id, to: actor.id, quantity: 1 });
                text = `${actor.name} takes the ${command.itemId} from ${npc.name}.`; break;
            }
            case 'pause': case 'resume': {
                exactKeys(command, ['type']); world.paused = command.type === 'pause';
                text = world.paused ? 'The game is paused.' : 'The game resumes.'; break;
            }
            case 'endSession': {
                exactKeys(command, ['type','sessionId']); gameId(command.sessionId); world.paused = true;
                text = `Session ${command.sessionId} ends at the saved checkpoint.`; break;
            }
            case 'addLore': {
                exactKeys(command, ['type','text','visibility','knownBy','locationId','priority']);
                const textValue = cleanText(command.text, 'lore text');
                if (!['public','private','keeper'].includes(command.visibility)) gameError('Invalid lore visibility');
                const knownBy = command.knownBy || [];
                if (!Array.isArray(knownBy) || knownBy.some(id => !Object.hasOwn(world.characters, id) && !Object.hasOwn(world.npcs, id))) gameError('Unknown lore audience');
                if (command.locationId && !world.locations[command.locationId]) gameError('Unknown lore location');
                const factId = randomUUID();
                world.facts.push({ id: factId, text: textValue, visibility: command.visibility, knownBy,
                    locationId: command.locationId || null, priority: integer(command.priority ?? 50, 0, 100, 'priority'), sourceEventId: eventId });
                if (command.visibility === 'public') revealedFacts.push(factId);
                text = command.visibility === 'public' ? textValue : 'A private campaign record was added.'; break;
            }
            case 'ruling': {
                exactKeys(command, ['type','text','effects']);
                text = cleanText(command.text, 'public ruling');
                if (!Array.isArray(command.effects) || command.effects.length > 8) gameError('A ruling needs at most eight typed effects');
                for (const effect of command.effects) {
                    if (effect.kind === 'reveal') {
                        exactKeys(effect, ['kind','factId']);
                        const fact = world.facts.find(row => row.id === effect.factId);
                        if (!fact) gameError('Unknown fact');
                        fact.visibility = 'public'; fact.sourceEventId = eventId; revealedFacts.push(fact.id);
                        text += ` ${fact.text}`;
                    } else if (effect.kind === 'health') {
                        exactKeys(effect, ['kind','targetId','delta']); gameId(effect.targetId);
                        const target = world.characters[effect.targetId] || world.npcs[effect.targetId];
                        if (!target) gameError('Unknown ruling target');
                        const before = target.hp; target.hp = Math.max(0, Math.min(target.maxHp, target.hp+integer(effect.delta, -1000, 1000, 'health delta')));
                        changes.push({ kind: 'health', targetId: effect.targetId, before, after: target.hp });
                    } else if (effect.kind === 'time') {
                        exactKeys(effect, ['kind','minutes']); world.minutes += integer(effect.minutes, 0, 1440, 'elapsed minutes');
                    } else if (effect.kind === 'transfer') {
                        exactKeys(effect, ['kind','fromId','toId','itemId','quantity']);
                        gameId(effect.fromId); gameId(effect.toId); const item = itemKey(effect.itemId);
                        const from = world.characters[effect.fromId] || world.npcs[effect.fromId];
                        const to = world.characters[effect.toId] || world.npcs[effect.toId];
                        const quantity = integer(effect.quantity, 1, 100, 'item quantity');
                        if (!from || !to || from === to || !Object.hasOwn(from.inventory, item) || from.inventory[item] < quantity) gameError('Invalid item transfer');
                        from.inventory[item] -= quantity;
                        if (!from.inventory[item]) delete from.inventory[item];
                        to.inventory[item] = (to.inventory[item] || 0)+quantity;
                        changes.push({ kind: 'item_transfer', item, from: effect.fromId, to: effect.toId, quantity });
                    } else if (effect.kind === 'inventory') {
                        exactKeys(effect, ['kind','targetId','itemId','delta']); gameId(effect.targetId); const item = itemKey(effect.itemId);
                        const target = world.characters[effect.targetId] || world.npcs[effect.targetId];
                        if (!target) gameError('Unknown inventory owner');
                        const delta = integer(effect.delta, -1000, 1000, 'inventory change');
                        const before = target.inventory[item] || 0, after = before+delta;
                        if (after < 0 || after > 1000 || (before === 0 && Object.keys(target.inventory).length >= 40)) gameError('Inventory change is out of range');
                        if (after) target.inventory[item] = after; else delete target.inventory[item];
                        changes.push({ kind: 'inventory', targetId: effect.targetId, item, before, after });
                    } else gameError('Unsupported ruling effect');
                }
                // Public narrative rulings also become event-backed, retrievable facts.
                world.facts.push({ id: randomUUID(), text: cleanText(command.text), visibility: 'public', knownBy: [],
                    locationId: world.sceneId, priority: 70, sourceEventId: eventId });
                break;
            }
            default: gameError('Unsupported game command; use an explicit Keeper ruling for a new mechanic');
        }
        return { text, rolls, changes, revealedFacts };
    }
}

export default CampaignEngine;
