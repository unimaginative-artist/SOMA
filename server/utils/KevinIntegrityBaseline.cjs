'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');

const WATCHED = Object.freeze([
    '.env', 'config/api-keys.env', '.soma/kevin_config.json',
    'server/routes/kevinRoutes.js', 'arbiters/KevinArbiter.js',
    'server/utils/KevinThreatDatabase.cjs', 'server/utils/KevinEmailManager.cjs',
    'package.json', 'package-lock.json', 'server/utils/KevinIntegrityBaseline.cjs'
]);
const digest = value => createHash('sha256').update(value).digest('hex');
const scopeHash = digest(JSON.stringify(WATCHED));
const fault = (message, status = 409) => Object.assign(new Error(message), { status });

class KevinIntegrityBaseline {
    constructor({ root = process.cwd(), databasePath, io = fs } = {}) {
        this.root = path.resolve(root);
        this.databasePath = databasePath || path.join(this.root, 'data', 'kevin', 'integrity-v1.sqlite');
        this.io = io;
    }

    capture() {
        const root = this.io.realpathSync(this.root);
        const entries = {};
        for (const name of WATCHED) {
            let fd;
            try {
                let current = root;
                const parts = name.split('/');
                for (const [index, part] of parts.entries()) {
                    current = path.join(current, part);
                    const stat = this.io.lstatSync(current);
                    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) throw fault('unsafe_path');
                }
                fd = this.io.openSync(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
                const before = this.io.fstatSync(fd);
                if (!before.isFile() || before.size > 16 * 1024 * 1024) throw fault('unsupported_file');
                // Read a bounded buffer rather than following a file that may grow without limit.
                const bytes = Buffer.alloc(before.size + 1);
                let count = 0;
                while (count < bytes.length) {
                    const n = this.io.readSync(fd, bytes, count, bytes.length - count, count);
                    if (!n) break;
                    count += n;
                }
                const after = this.io.fstatSync(fd);
                const named = this.io.lstatSync(current);
                if (named.isSymbolicLink() || this.io.realpathSync(current) !== path.join(root, name) || before.ino !== named.ino || before.dev !== named.dev ||
                    before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size || count !== before.size) {
                    throw fault('changed_during_read');
                }
                entries[name] = { state: 'present', sha256: digest(bytes.subarray(0, count)) };
            } catch (error) {
                // Only a failed path lookup establishes absence; an open/read failure never does.
                let absent = false;
                if (error.code === 'ENOENT') {
                    try { this.io.lstatSync(path.join(root, name)); } catch (lookup) { absent = lookup.code === 'ENOENT'; }
                }
                entries[name] = absent ? { state: 'absent' } : { state: 'unreadable', reason:
                    ['EACCES', 'EPERM', 'EIO'].includes(error.code) ? error.code :
                    ['unsafe_path', 'unsupported_file', 'changed_during_read'].includes(error.message) ? error.message : 'read_failed' };
            } finally {
                if (fd !== undefined) this.io.closeSync(fd);
            }
        }
        return { scopeHash, entries };
    }

    open(write) {
        if (!write && !fs.existsSync(this.databasePath)) return null;
        if (write) fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
        const db = new Database(this.databasePath, { readonly: !write, timeout: 5000 });
        try {
            if (write) db.exec(`
                CREATE TABLE IF NOT EXISTS observations (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, hash TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS references_saved (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, observation_id TEXT NOT NULL, at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS change_events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, observation_id TEXT NOT NULL UNIQUE, parent_id TEXT, reference_id TEXT, payload TEXT NOT NULL, at TEXT NOT NULL);
            `);
            return db;
        } catch (error) { db.close(); throw error; }
    }

    read(db) {
        const observation = db?.prepare('SELECT * FROM observations ORDER BY seq DESC LIMIT 1').get() || null;
        const reference = db?.prepare('SELECT * FROM references_saved ORDER BY seq DESC LIMIT 1').get() || null;
        const referenceObservation = reference && db.prepare('SELECT * FROM observations WHERE id = ?').get(reference.observation_id);
        const decode = row => {
            if (!row) return null;
            const value = JSON.parse(row.payload);
            if (digest(row.payload) !== row.hash || value.scopeHash !== scopeHash ||
                JSON.stringify(Object.keys(value.entries)) !== JSON.stringify(WATCHED) ||
                Object.values(value.entries).some(entry => !['present', 'absent', 'unreadable'].includes(entry.state) ||
                    (entry.state === 'present' && !/^[a-f0-9]{64}$/.test(entry.sha256)))) throw fault('Integrity history is invalid; reference was not replaced', 503);
            return value;
        };
        if (reference && !referenceObservation) throw fault('Integrity reference is missing', 503);
        return { observation, reference, current: decode(observation), baseline: decode(referenceObservation) };
    }

    describe(state) {
        const rows = WATCHED.map(name => {
            const now = state.current?.entries[name];
            const before = state.baseline?.entries[name];
            const status = !now ? 'not_checked' : now.state === 'unreadable' ? 'unreadable' : !before ? 'not_baselined' :
                before.state === 'unreadable' ? 'unreadable' : now.state === 'absent' ? (before.state === 'present' ? 'removed' : 'unchanged') :
                before.state === 'absent' ? 'added' : now.sha256 === before.sha256 ? 'unchanged' : 'changed';
            return { name, status, ...(now?.reason ? { reason: now.reason } : {}) };
        });
        return { scope: 'fixed_soma_files', scopeHash, referenceKind: 'operator_observed_not_known_safe',
            status: rows.some(row => row.status === 'unreadable') ? 'incomplete' :
                !state.reference ? 'reference_required' : rows.some(row => ['added', 'changed', 'removed'].includes(row.status)) ? 'changes_detected' : 'unchanged_in_checked_scope',
            referenceId: state.reference?.id || null, referenceAt: state.reference?.at || null,
            observationId: state.observation?.id || null, observedAt: state.observation?.at || null,
            canSaveReference: Boolean(state.observation) && !rows.some(row => row.status === 'unreadable'), rows };
    }

    status() {
        const db = this.open(false);
        try {
            const snapshot = () => {
                const state = this.read(db);
                const history = db ? db.prepare('SELECT id, observation_id AS observationId, reference_id AS referenceId, at, payload FROM change_events ORDER BY seq DESC LIMIT 20').all()
                    .map(({ payload, ...row }) => ({ ...row, changes: JSON.parse(payload) })) : [];
                return { ...this.describe(state), history, referenceCount: db?.prepare('SELECT COUNT(*) AS n FROM references_saved').get().n || 0,
                    legacyReference: fs.existsSync(path.join(this.root, 'data', 'kevin', 'file-baseline.json')) ? 'retained_not_imported' : 'none' };
            };
            return db ? db.transaction(snapshot).deferred() : snapshot();
        } finally { db?.close(); }
    }

    compare() {
        const payload = JSON.stringify(this.capture());
        const hash = digest(payload);
        const db = this.open(true);
        try {
            db.transaction(() => {
                const state = this.read(db);
                if (state.observation?.hash === hash) return;
                const id = randomUUID(), at = new Date().toISOString();
                db.prepare('INSERT INTO observations (id, hash, payload, at) VALUES (?, ?, ?, ?)').run(id, hash, payload, at);
                const result = this.describe(this.read(db));
                const changes = result.rows.filter(row => row.status !== 'unchanged');
                db.prepare('INSERT INTO change_events (id, observation_id, parent_id, reference_id, payload, at) VALUES (?, ?, ?, ?, ?, ?)')
                    .run(randomUUID(), id, state.observation?.id || null, state.reference?.id || null, JSON.stringify(changes), at);
            }).immediate();
        } finally { db.close(); }
        return this.status();
    }

    saveReference({ observationId, referenceId }) {
        const captureHash = digest(JSON.stringify(this.capture()));
        const db = this.open(true);
        try {
            db.transaction(() => {
                const state = this.read(db);
                if (!observationId || state.observation?.id !== observationId || (state.reference?.id || null) !== referenceId ||
                    state.observation.hash !== captureHash) throw fault('The files or reference changed; compare again before saving');
                if (!this.describe(state).canSaveReference) throw fault('Unreadable files cannot become a reference');
                if (state.reference?.observation_id === observationId) return;
                db.prepare('INSERT INTO references_saved (id, observation_id, at) VALUES (?, ?, ?)')
                    .run(randomUUID(), observationId, new Date().toISOString());
            }).immediate();
        } finally { db.close(); }
        return this.status();
    }
}

const fileIntegrity = new KevinIntegrityBaseline();
module.exports = { KevinIntegrityBaseline, WATCHED, fileIntegrity };
