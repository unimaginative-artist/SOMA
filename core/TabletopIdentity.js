import path from 'node:path';
import fs from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { atomicWriteJson, readJsonWithRecovery } from './AtomicJsonStore.cjs';

const FACE_PROVIDER = 'soma-lbp-v1';
const VOICE_PROVIDER = 'soma-logbands-v1';

function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
function identifier(value, label = 'ID') {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) fail(`Invalid ${label}`);
    return value;
}
function displayName(value, label) {
    const text = String(value || '').trim().replace(/\s+/g, ' ');
    if (!text || text.length > 80 || /[\x00-\x1f<>]/.test(text)) fail(`Invalid ${label}`);
    return text;
}
function descriptor(value, provider) {
    if (!value || value.provider !== provider || !Array.isArray(value.vector) ||
        value.vector.length < 8 || value.vector.length > 512 ||
        value.vector.some(n => typeof n !== 'number' || !Number.isFinite(n)) ||
        !value.vector.some(n => n !== 0)) fail(`Invalid ${provider} descriptor`);
    return { provider, vector: value.vector.slice(), calibrated: false };
}
export function cosine(a, b) {
    if (a?.provider !== b?.provider || !a?.vector || a.vector.length !== b?.vector?.length) return null;
    let dot = 0, aa = 0, bb = 0;
    for (let i = 0; i < a.vector.length; i++) {
        dot += a.vector[i] * b.vector[i]; aa += a.vector[i] ** 2; bb += b.vector[i] ** 2;
    }
    return aa && bb ? dot / Math.sqrt(aa * bb) : null;
}

export function parseTableIntroduction(text) {
    const value = String(text || '').trim().slice(0, 500);
    const match = value.match(/\b(?:my name is|i am|i['’]m)\s+([\p{L}][\p{L}'’ -]{0,49}?)[,.!]?\s+(?:and\s+)?(?:i am|i['’]m)\s+playing\s+(.+?)[.!]?$/iu);
    if (!match) return null;
    return { playerName: match[1].trim(), characterName: match[2].trim().replace(/[.!]+$/, '') };
}

/** Session-scoped player/character bindings. Observations never execute game actions. */
export class TabletopIdentity {
    constructor({ dataDir = path.resolve('data/tabletop/enrollment'), now = Date.now } = {}) {
        this.dataDir = path.resolve(dataDir);
        this.now = now;
        this.live = new Map();
    }

    _file(sessionId) { return path.join(this.dataDir, `${identifier(sessionId, 'session ID')}.json`); }
    _read(sessionId) {
        const file = this._file(sessionId);
        if (!fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) fail('Table session not found', 404);
        const state = readJsonWithRecovery(file).value;
        if (state.schemaVersion !== 1 || state.sessionId !== sessionId || !Array.isArray(state.roster)) {
            fail('Table session store has an invalid schema', 500);
        }
        return state;
    }
    _save(state) { atomicWriteJson(this._file(state.sessionId), state, { backup: true }); }
    _live(sessionId, streamId) {
        const live = this.live.get(sessionId);
        if (!live || live.streamId !== streamId) fail('Observation stream expired; start a new stream', 409);
        return live;
    }

    create(sessionId) {
        const file = this._file(sessionId);
        if (fs.existsSync(file) || fs.existsSync(`${file}.bak`)) return this.get(sessionId);
        this._save({ schemaVersion: 1, sessionId, revision: 0, roster: [], enrollments: {}, createdAt: this.now() });
        return this.get(sessionId);
    }

    get(sessionId) {
        const state = this._read(sessionId);
        const live = this.live.get(sessionId);
        return { sessionId, revision: state.revision,
            roster: state.roster.map(({ face, voice, ...publicRow }) => publicRow),
            streamId: live?.streamId || null, latest: live?.latest || null,
            experimental: true, calibrated: false, canExecuteGameActions: false };
    }

    start(sessionId) {
        this._read(sessionId);
        // A single room observer owns one stream. Invalidate all old bindings.
        this.live.clear();
        const streamId = randomUUID();
        this.live.set(sessionId, { streamId, bindings: new Map(), latest: null, rawFaces: [],
            lastCaptureAt: 0, events: [] });
        return this.get(sessionId);
    }

    stop(sessionId, streamId) {
        this._live(sessionId, streamId);
        this.live.delete(sessionId);
        return this.get(sessionId);
    }

    checkObservation(sessionId, packet) {
        const live = this._live(sessionId, packet.streamId);
        if (!Number.isFinite(packet.capturedAtMs) || Math.abs(this.now()-packet.capturedAtMs) > 10_000 ||
            packet.capturedAtMs <= live.lastCaptureAt) fail('Stale or out-of-order observation', 409);
        if (typeof packet.imageBase64 !== 'string' || packet.imageBase64.length > 1_400_000 ||
            typeof packet.audioPcm16 !== 'string' || packet.audioPcm16.length > 43_000 ||
            packet.sampleRate !== 16000) fail('Invalid observation media');
        return true;
    }

    ingest(sessionId, observation) {
        const live = this._live(sessionId, observation.streamId);
        if (!Number.isFinite(observation.capturedAtMs) || observation.capturedAtMs <= live.lastCaptureAt ||
            Math.abs(this.now()-observation.capturedAtMs) > 10_000) fail('Stale observation result', 409);
        const roster = this._read(sessionId).roster;
        if (live.workerEpoch && observation.workerEpoch !== live.workerEpoch) live.bindings.clear();
        live.workerEpoch = observation.workerEpoch;
        live.lastCaptureAt = observation.capturedAtMs;
        live.rawFaces = observation.faces || [];
        const seen = new Set(live.rawFaces.map(face => face.trackId));
        for (const key of live.bindings.keys()) if (!seen.has(key)) live.bindings.delete(key);
        const faces = live.rawFaces.map(face => {
            const playerId = live.bindings.get(face.trackId);
            const player = roster.find(row => row.playerId === playerId);
            // A geometric track may move onto somebody else; break a mismatched link.
            const similarity = player ? cosine(player.face, face.faceDescriptor) : null;
            if (player && (similarity === null || similarity < 0.88)) live.bindings.delete(face.trackId);
            const bound = live.bindings.has(face.trackId) ? player : null;
            return { trackId: face.trackId, bbox: face.bbox, speakingScore: face.speakingScore,
                playerId: bound?.playerId || null, playerName: bound?.playerName || null,
                characterId: bound?.characterId || null, characterName: bound?.characterName || null,
                assignment: bound ? 'CONFIRMED_TRACK_BINDING' : 'UNKNOWN' };
        });
        const candidates = faces.filter(face => Number.isFinite(face.speakingScore))
            .sort((a, b) => b.speakingScore - a.speakingScore);
        const best = candidates[0];
        const clear = observation.audio?.speechActivity && best && best.speakingScore >= 0.70 &&
            (!candidates[1] || best.speakingScore-candidates[1].speakingScore >= 0.20);
        const recentVoiceHint = live.voiceHint && this.now()-live.voiceHint.capturedAtMs < 4000
            ? live.voiceHint : null;
        const conflict = clear && best.playerId && recentVoiceHint?.candidate &&
            recentVoiceHint.candidate.playerId !== best.playerId;
        const speaker = clear && !conflict ? best : null;
        const event = { eventId: randomUUID(), type: 'tabletop.observation', streamId: live.streamId,
            capturedAtMs: observation.capturedAtMs, faces, audio: observation.audio,
            activeSpeaker: { status: speaker?.playerId ? 'HYPOTHESIS' : 'UNKNOWN',
                trackId: speaker?.trackId || null, playerId: speaker?.playerId || null,
                characterId: speaker?.characterId || null, score: speaker?.speakingScore ?? null,
                reason: conflict ? 'AUDIO_VISUAL_IDENTITY_CONFLICT' :
                    !observation.audio?.speechActivity ? 'NO_SPEECH_ACTIVITY' :
                    speaker?.playerId ? 'CONFIRMED_TRACK_WITH_EXPERIMENTAL_AV_EVIDENCE' :
                    speaker ? 'UNBOUND_VISUAL_TRACK' : 'INSUFFICIENT_OR_AMBIGUOUS_EVIDENCE' },
            voiceHint: recentVoiceHint, method: observation.method, calibrated: false, canExecuteGameActions: false };
        live.latest = event;
        live.events.push(event);
        if (live.events.length > 100) live.events.shift();
        return event;
    }

    enroll(sessionId, { streamId, requestId, trackId, playerName, characterName, voiceDescriptor }) {
        identifier(requestId, 'enrollment request ID');
        const name = displayName(playerName, 'player name');
        const character = displayName(characterName, 'character name');
        const voice = descriptor(voiceDescriptor, VOICE_PROVIDER);
        const state = this._read(sessionId);
        const digest = createHash('sha256').update(JSON.stringify({ streamId, trackId, name, character, voice })).digest('hex');
        const old = state.enrollments[requestId];
        if (old) {
            if (old.digest !== digest) fail('Enrollment request ID was already used with different input', 409);
            return this.get(sessionId);
        }
        const live = this._live(sessionId, streamId);
        if (!live.latest || this.now()-live.lastCaptureAt > 2000) fail('Select a currently visible face before confirming', 409);
        const face = live.rawFaces.find(row => row.trackId === trackId);
        if (!face) fail('Selected face is no longer visible', 409);
        const facePrint = descriptor(face.faceDescriptor, FACE_PROVIDER);
        const duplicate = state.roster.find(row => row.playerName.toLocaleLowerCase() === name.toLocaleLowerCase());
        if (state.roster.some(row => row !== duplicate && row.characterName.toLocaleLowerCase() === character.toLocaleLowerCase())) {
            fail('That character name is already assigned to another player', 409);
        }
        if (state.roster.length >= 12 && !duplicate) fail('This room session supports at most 12 participants');
        const playerId = duplicate?.playerId || randomUUID();
        const characterId = duplicate?.characterName.toLocaleLowerCase() === character.toLocaleLowerCase()
            ? duplicate.characterId : randomUUID();
        const entry = { playerId, characterId, playerName: name, characterName: character,
            face: facePrint, voice, confirmedAt: this.now(), enrollmentSource: 'explicit_table_introduction',
            characterSheetStatus: 'IDENTITY_ONLY' };
        state.roster = state.roster.filter(row => row.playerId !== playerId);
        state.roster.push(entry);
        state.revision++;
        state.enrollments[requestId] = { digest, playerId };
        // Bound the retry ledger without retaining any raw audio/image payloads.
        for (const key of Object.keys(state.enrollments).slice(0, -100)) delete state.enrollments[key];
        this._save(state);
        for (const [key, value] of live.bindings) if (value === playerId || key === trackId) live.bindings.delete(key);
        live.bindings.set(trackId, playerId);
        return this.get(sessionId);
    }

    voiceHint(sessionId, streamId, value, capturedAtMs = this.now()) {
        const live = this._live(sessionId, streamId);
        if (!Number.isFinite(capturedAtMs) || Math.abs(this.now()-capturedAtMs) > 4000) {
            return { status: 'STALE_AUDIO', candidate: null, calibrated: false, canExecuteGameActions: false };
        }
        const voice = descriptor(value, VOICE_PROVIDER);
        const candidates = this._read(sessionId).roster.map(row => ({ playerId: row.playerId,
            characterId: row.characterId, playerName: row.playerName, score: cosine(row.voice, voice) }))
            .filter(row => row.score !== null).sort((a, b) => b.score-a.score);
        const best = candidates[0];
        // Similarity is a diagnostic, never automatic re-enrollment or action authority.
        const hint = { status: 'UNVERIFIED_HINT', capturedAtMs, candidate: best && best.score >= 0.94 &&
            (!candidates[1] || best.score-candidates[1].score >= 0.06) ? best : null,
            calibrated: false, canExecuteGameActions: false };
        live.voiceHint = hint;
        return hint;
    }
}

export default TabletopIdentity;
