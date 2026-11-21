// ═══════════════════════════════════════════════════════════════════════════
// ArbiterLoader.js — On-Demand Arbiter Loading (Lazy Capability Expansion)
//
// Host startup lists and reviewed on-demand capabilities have separate ownership.
// Catalog discovery does not authorize imports, and initialization does not
// verify behavior. Only loader-owned on-demand instances can be torn down here.
//
// Manifest lives in SOMA's runtime data root: SOMA/arbiter-manifest.json
// ═══════════════════════════════════════════════════════════════════════════

import fs        from 'fs/promises';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path      from 'path';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { APPROVED_ARBITERS, approvedArbiter, arbiterSourceHash } from './ArbiterToolbelt.js';
import { resolveWithinRoot } from './PathSafety.js';

const __dirname       = path.dirname(fileURLToPath(import.meta.url));
const ARBITERS_DIR    = path.join(__dirname, '..', 'arbiters');
const MANIFEST_FILE   = path.join(__dirname, '..', 'SOMA', 'arbiter-manifest.json');

// Standard deps injected into every lazily-loaded arbiter
const STD_DEPS = ['quadBrain', 'mnemonicArbiter', 'messageBroker', 'rootPath', 'goalPlanner', 'system', 'learningPipeline', 'knowledgeGraph'];

export class ArbiterLoader {
    #managed = new Map();

    constructor({ system, messageBroker } = {}) {
        this.system        = system        || {};
        this.messageBroker = messageBroker || null;
        this._manifest     = {};           // capability → [{ file, cls, lobe, role, status, error }]
        this._loading      = new Map();    // file -> owner and pending initialization
        this._require      = createRequire(import.meta.url);
        this._isBuilding   = false;        // Re-entrancy guard
        
        // 🔱 Dependency Overrides: Maps specialist arbiters to their non-standard dependencies.
        // This allows ArbiterLoader to handle complex wiring that was previously hardcoded.
        this._dependencyMap = {
            'MultiTimeframeAnalyzer': ['regimeDetector'],
            'TradeLearningEngine': ['outcomeTracker'],
            'BacktestEngine': ['mtfAnalyzer', 'regimeDetector'],
            'HindsightReplayArbiter': ['experienceReplay', 'outcomeTracker'],
            'FragmentCommunicationHub': ['fragmentRegistry'],
            'PersonalityForgeArbiter': ['quadBrain', 'messageBroker'],
            'MnemonicIndexerArbiter': ['mnemonicArbiter', 'storageArbiter'],
            'IdeaCaptureArbiter': ['knowledgeGraph', 'messageBroker'],
            'ConversationHistoryArbiter': ['mnemonicArbiter', 'personalityForge'],
            'CuriosityEngine': ['knowledgeGraph', 'simulationArbiter', 'worldModel', 'fragmentRegistry'],
            'UniversalLearningPipeline': ['outcomeTracker', 'experienceBuffer']
        };
    }

    // ── Lifecycle ────────────────────────────────────────────────────────

    async initialize() {
        await this._loadManifest();
        const total = Object.keys(this._manifest).length;
        console.log(`[ArbiterLoader] 📚 Arbiter inventory: ${total} capabilities mapped.`);
        
        // If manifest is empty, build it immediately
        if (total === 0) {
            await this._buildManifest().catch(err =>
                console.warn('[ArbiterLoader] Initial manifest build error:', err.message)
            );
        } else {
            // Otherwise, defer the re-scan to avoid boot-time I/O spikes
            setTimeout(() => {
                this._buildManifest().catch(err =>
                    console.warn('[ArbiterLoader] Manifest rebuild error:', err.message)
                );
            }, 60_000);
        }
        return this;
    }

    // ── Public API ───────────────────────────────────────────────────────

    /**
     * Load an arbiter that provides the given capability.
     * Returns live instance or null if unavailable / failed.
     */
    async loadForCapability(capability) {
        const approved = approvedArbiter(capability);
        if (!approved || approved.capability !== capability) return null;
        return this.loadByFile(approved.file);
    }

    /**
     * Load a reviewed on-demand arbiter by its exact name or file.
     */
    async loadByFile(filename) {
        const approved = approvedArbiter(filename);
        if (!approved || (filename.toLowerCase() === approved.capability)) return null;
        const current = this.#managed.get(approved.file);
        if (current) return current.state === 'initialized' && this.#ownsRegistration(current) ? current.instance : null;
        if (this.messageBroker?.getArbiter?.(approved.name)) return null;
        await this._loadEntry({ file: approved.file, cls: approved.name, capabilities: [approved.capability] }, {}, approved);
        const record = this.#managed.get(approved.file);
        return record?.state === 'initialized' && this.#ownsRegistration(record) ? record.instance : null;
    }

    // Only host-owned startup lists and fixed internal adapters may use this path.
    async loadTrustedFile(filename, extraDeps = {}) {
        if (typeof filename !== 'string' || !/^[a-zA-Z0-9_-]+(?:\.(?:js|cjs))?$/.test(filename)) return null;
        const baseName = filename.replace(/\.(js|cjs)$/, '');
        const approved = approvedArbiter(filename);
        if (approved && (this.#managed.has(approved.file) || this._loading.has(approved.file))) return null;
        
        if (this.messageBroker) {
            const existing = this.messageBroker.getArbiter?.(baseName);
            if (existing?.instance) return existing.instance;
        }

        // Find any entry for this file
        for (const entries of Object.values(this._manifest)) {
            const entry = entries.find(e => e.file === filename || e.file === `${baseName}.js` || e.file === `${baseName}.cjs`);
            if (entry) return this._loadEntry(entry, extraDeps);
        }

        // File not in manifest yet — try to load directly
        const entry = await this._scanFile(filename.endsWith('.js') || filename.endsWith('.cjs') ? filename : `${baseName}.js`);
        if (entry) return this._loadEntry(entry, extraDeps);

        return null;
    }

    #ownsRegistration(record) {
        return this.messageBroker?.getArbiter?.(record.name)?.instance === record.instance;
    }

    #canInvoke(record, approved) {
        return !!record && record.state === 'initialized' && this.#ownsRegistration(record)
            && record.instance.ready === true && typeof record.instance[approved.method] === 'function';
    }

    #loadAvailability(approved) {
        if (this._loading.has(approved.file)) return 'loading';
        if (!['getArbiter', 'registerArbiter', 'unregisterArbiter'].every(key => typeof this.messageBroker?.[key] === 'function')) return 'broker_unavailable';
        if (this.messageBroker.getArbiter(approved.name)) return 'registered_outside_loader';
        try {
            const source = path.join(realpathSync(ARBITERS_DIR), approved.file);
            const stat = lstatSync(source);
            if (!stat.isFile() || stat.size > 1024 * 1024 || realpathSync(source) !== source
                || arbiterSourceHash(readFileSync(source, 'utf8')) !== approved.sourceHash) return 'source_not_reviewed';
            return 'load_required';
        } catch { return 'source_unavailable'; }
    }

    async invoke(capability, args) {
        const approved = approvedArbiter(capability);
        const record = approved && capability === approved.capability ? this.#managed.get(approved.file) : null;
        if (!this.#canInvoke(record, approved)) {
            throw new Error('Load the approved capability before invoking it');
        }
        const keys = Object.keys(approved.schema);
        if (!args || typeof args !== 'object' || Array.isArray(args)
            || Object.keys(args).length !== keys.length || keys.some(key => !Object.hasOwn(args, key))) {
            throw new TypeError(`Operation requires exactly: ${keys.join(', ')}`);
        }
        record.inFlight++;
        try {
            const data = await approved.invoke(record.instance, args);
            return { success: true, arbiter: record.name, capability, data,
                evidence: approved.evidence, externallyVerified: false };
        } finally {
            record.inFlight--;
        }
    }

    async unload(name) {
        const approved = approvedArbiter(name);
        const record = approved && this.#managed.get(approved.file);
        if (!record) throw new Error('Only loader-owned, approved on-demand arbiters may be unloaded');
        if (!this.#ownsRegistration(record)) throw new Error('Arbiter registration ownership changed');
        if (record.inFlight || record.state === 'unloading') throw new Error('Arbiter is busy');
        record.state = 'unloading';
        try {
            const stopped = await record.instance.shutdown();
            if (stopped === false || stopped?.success === false || record.instance.ready !== false) throw new Error('Arbiter teardown did not complete');
            if (!this.#ownsRegistration(record)) throw new Error('Arbiter registration changed during teardown');
            this.messageBroker.unregisterArbiter(record.name);
            if (this.messageBroker.getArbiter(record.name)) throw new Error('Arbiter unregister did not complete');
            this.#managed.delete(approved.file);
            return { success: true, arbiter: record.name, status: 'unregistered', teardownCompleted: true };
        } catch (error) {
            record.state = 'cleanup_failed';
            throw error;
        }
    }

    /**
     * Return the full inventory: every capability and what can provide it.
     * Used by SOMA to know what she's capable of (loaded or loadable).
     */
    getInventory() {
        const result = Object.create(null);
        for (const [cap, entries] of Object.entries(this._manifest)) {
            const inventoryEntries = entries.filter(e => !approvedArbiter(e.file)).map(e => ({
                file:   e.file,
                cls:    e.cls,
                status: this.messageBroker?.getArbiter?.(e.cls)?.instance ? 'registered' : 'available',
                approvedOnDemand: false,
                discoverable: true,
                runnable: false,
                canLoad: false,
                availability: 'catalog_only',
                lastLoadFailed: e.status === 'failed',
                error:  e.error  || null,
            }));
            if (inventoryEntries.length) result[cap] = inventoryEntries;
        }
        for (const approved of APPROVED_ARBITERS) {
            const { capability, file, name } = approved;
            const record = this.#managed.get(file);
            const runnable = this.#canInvoke(record, approved);
            const availability = runnable ? 'runnable' : record ? 'managed_not_ready' : this.#loadAvailability(approved);
            (result[capability] ||= []).push({ file, cls: name, approvedOnDemand: true,
                discoverable: true, runnable, canLoad: availability === 'load_required', availability,
                status: record ? (this.#ownsRegistration(record) ? record.state : 'registration_changed')
                    : (this.messageBroker?.getArbiter?.(name) ? 'registered' : 'available') });
        }
        return result;
    }

    /**
     * Load multiple arbiters in parallel (phased loading).
     */
    async batchLoad(filenames, extraDeps = {}) {
        console.log(`[ArbiterLoader] 📦 Batch loading ${filenames.length} arbiters...`);
        const results = await Promise.allSettled(
            filenames.map(f => this.loadTrustedFile(f, extraDeps))
        );
        
        const succeeded = results.filter(r => r.status === 'fulfilled' && r.value).length;
        console.log(`[ArbiterLoader] ✅ Batch complete: ${succeeded}/${filenames.length} succeeded.`);
        return results.map(r => r.status === 'fulfilled' ? r.value : null);
    }

    // ── Internal: Loading ────────────────────────────────────────────────

    async _loadEntry(entry, extraDeps = {}, approved = null) {
        // Boot services must never borrow a disposable on-demand instance.
        if (!approved && this.#managed.has(entry.file)) return null;
        const pending = this._loading.get(entry.file);
        if (pending) return pending.onDemand === Boolean(approved) ? pending.promise : null;

        const promise = this._doLoad(entry, extraDeps, approved).finally(() => this._loading.delete(entry.file));
        this._loading.set(entry.file, { promise, onDemand: Boolean(approved) });
        return promise;
    }

    async _doLoad(entry, extraDeps = {}, approved = null) {
        let instance;
        try {
            const filePath = await this._resolveSource(entry.file);
            let reviewedSource;
            if (approved) {
                if (!this.messageBroker?.getArbiter || !this.messageBroker?.unregisterArbiter || !this.messageBroker?.registerArbiter) {
                    throw new Error('On-demand lifecycle requires a complete broker');
                }
                reviewedSource = await fs.readFile(filePath, 'utf8');
                if (arbiterSourceHash(reviewedSource) !== approved.sourceHash) {
                    throw new Error('On-demand arbiter source has changed since review');
                }
            }
            console.log(`[ArbiterLoader] 🔌 Lazy-loading ${entry.file} (${entry.cls})...`);

            // Dynamic import — works for .js ESM files
            let Cls;
            if (approved) {
                // Import the checked bytes, not a second read or a cached import of the path.
                const mod = await import(`data:text/javascript;base64,${Buffer.from(reviewedSource).toString('base64')}`);
                Cls = mod[entry.cls];
            } else if (entry.file.endsWith('.cjs')) {
                const mod = this._require(filePath);
                Cls = mod[entry.cls] || mod.default || mod;
            } else {
                const mod = await import(pathToFileURL(filePath).href);
                Cls = mod[entry.cls] || mod.default;
            }

            if (!Cls || typeof Cls !== 'function') {
                throw new Error(`Could not find class "${entry.cls}" in ${entry.file}`);
            }

            // Build deps from system + extras + dependency overrides
            const deps = approved ? {} : this._buildDeps(entry.cls, extraDeps);

            // Instantiate
            instance = new Cls({ name: entry.cls, ...deps });

            // Initialize (try multiple patterns)
            if (typeof instance.initialize === 'function') {
                if (!approved && instance.initialize.length > 0) {
                    if (await instance.initialize(this.system) === false) throw new Error('Arbiter declined initialization');
                } else {
                    if (await instance.initialize() === false) throw new Error('Arbiter declined initialization');
                }
            } else if (typeof instance.onInitialize === 'function') {
                await instance.onInitialize();
            } else if (typeof instance.onActivate === 'function') {
                await instance.onActivate();
            }

            if (approved && (instance.ready !== true || typeof instance.shutdown !== 'function'
                || typeof instance[approved.method] !== 'function' || this.messageBroker.getArbiter(approved.name))) {
                throw new Error('Approved arbiter is not ready or its registration is already owned');
            }

            // Register with MessageBroker so future getArbitersByCapability() finds it
            if (this.messageBroker?.registerArbiter) {
                const allEntries = Object.values(this._manifest).flat();
                const myCaps = allEntries
                    .filter(e => e.file === entry.file)
                    .reduce((caps, e) => {
                        if (e.capabilities) caps.push(...e.capabilities);
                        return caps;
                    }, []);

                this.messageBroker.registerArbiter(instance.name || entry.cls, {
                    instance,
                    capabilities: approved ? [approved.capability] : [...new Set(myCaps)],
                    lobe: entry.lobe || null,
                    role: entry.role || null,
                    loadedBy: 'ArbiterLoader',
                });
            }

            if (approved) {
                const record = { name: approved.name, instance, state: 'initialized', inFlight: 0 };
                if (!this.#ownsRegistration(record)) throw new Error('Broker did not register the approved instance');
                this.#managed.set(entry.file, record);
            } else {
                entry.status = 'initialized';
                delete entry.error;
                this._saveManifest().catch(() => {});
            }

            console.log(`[ArbiterLoader] ✅ ${entry.cls} loaded and registered`);
            return instance;

        } catch (err) {
            console.warn(`[ArbiterLoader] ❌ Failed to load ${entry.file}: ${err.message}`);
            if (approved) {
                try { await instance?.shutdown?.(); }
                catch (error) { console.warn('[ArbiterLoader] On-demand cleanup failed:', error.message); }
                if (instance && this.messageBroker?.getArbiter?.(approved.name)?.instance === instance) this.messageBroker.unregisterArbiter(approved.name);
            } else {
                entry.status = 'failed';
                entry.error  = err.message;
                this._saveManifest().catch(() => {});
            }
            return null;
        }
    }

    async _resolveSource(filename) {
        if (typeof filename !== 'string' || !/^[a-zA-Z0-9_-]+\.(?:js|cjs)$/.test(filename)) throw new Error('Invalid arbiter filename');
        const root = await fs.realpath(path.join(__dirname, '..'));
        const directory = resolveWithinRoot(root, await fs.realpath(ARBITERS_DIR), 'Arbiter source directory');
        const resolved = resolveWithinRoot(directory, await fs.realpath(path.join(directory, filename)), 'Arbiter source');
        if (!(await fs.stat(resolved)).isFile()) throw new Error('Arbiter source must be a file');
        return resolved;
    }

    _buildDeps(clsName, extras = {}) {
        const deps = {};
        
        // 1. Standard Dependencies from system
        for (const key of STD_DEPS) {
            if (this.system[key] !== undefined) deps[key] = this.system[key];
        }
        
        // 2. Specialized Dependency Overrides
        const overrides = this._dependencyMap[clsName] || [];
        for (const key of overrides) {
            if (this.system[key] !== undefined) {
                deps[key] = this.system[key];
            } else {
                const lowerKey = key.charAt(0).toLowerCase() + key.slice(1);
                if (this.system[lowerKey] !== undefined) {
                    deps[key] = this.system[lowerKey];
                }
            }
        }

        // 3. Infrastructure singletons (CRITICAL: ensure these are always present)
        deps.system        = this.system;
        deps.messageBroker = this.messageBroker || this.system.messageBroker;
        deps.rootPath      = this.system.rootPath || process.cwd();
        
        return { ...deps, ...extras };
    }

    // ── Internal: Manifest ───────────────────────────────────────────────

    async _loadManifest() {
        try {
            const raw = await fs.readFile(MANIFEST_FILE, 'utf8').catch(() => '{}');
            this._manifest = JSON.parse(raw);
            if (typeof this._manifest !== 'object') this._manifest = {};
        } catch {
            this._manifest = {};
        }
    }

    async _saveManifest() {
        try {
            await fs.mkdir(path.dirname(MANIFEST_FILE), { recursive: true });
            await fs.writeFile(MANIFEST_FILE, JSON.stringify(this._manifest, null, 2));
        } catch { /* non-fatal */ }
    }

    async rebuildManifest() {
        const count = await this._buildManifest();
        if (!Number.isInteger(count)) throw new Error('Manifest rebuild did not complete');
        return count;
    }

    /**
     * Scan all arbiter files and build capability → entry map.
     * Uses regex on source text — no importing, no execution.
     * Preserves verified/failed status from previous runs.
     */
    async _buildManifest() {
        if (this._isBuilding) {
            console.log('[ArbiterLoader] 🛡️ Blocked recursive manifest build request.');
            return;
        }
        this._isBuilding = true;
        let files;
        try {
            const entries = await fs.readdir(ARBITERS_DIR);
            files = entries.filter(f => f.endsWith('.js') || f.endsWith('.cjs'));
        } catch (err) {
            console.warn('[ArbiterLoader] Could not read arbiters dir:', err.message);
            this._isBuilding = false;
            return;
        }

        // Build a fresh map, but preserve status from existing entries
        const fresh = Object.create(null);

        const addEntry = (capability, entry) => {
            if (!fresh[capability]) fresh[capability] = [];
            // Don't duplicate
            if (!fresh[capability].find(e => e.file === entry.file)) {
                fresh[capability].push(entry);
            }
        };

        // Process in batches of 10 with an event-loop yield between batches.
        // Without this, scanning 169 files back-to-back saturates the I/O queue
        // and makes the HTTP event loop unresponsive during boot.
        const BATCH_SIZE = 10;
        const oldEntries = Object.values(this._manifest).flat();
        for (let i = 0; i < files.length; i += BATCH_SIZE) {
            const batch = files.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (file) => {
                const scanned = await this._scanFile(file);
                if (!scanned) return;
                const old = oldEntries.find(e => e.file === file);
                if (old?.status) {
                    scanned.status = old.status;
                    if (old.error) scanned.error = old.error;
                }
                const caps = (scanned.capabilities && scanned.capabilities.length > 0)
                    ? scanned.capabilities
                    : ['_general'];
                for (const cap of caps) {
                    addEntry(cap, { ...scanned });
                }
            }));
            // Yield to event loop between batches so HTTP requests can be served
            await new Promise(resolve => setImmediate(resolve));
        }

        this._manifest = fresh;
        await this._saveManifest();
        this._isBuilding = false;
        console.log(`[ArbiterLoader] 📋 Manifest rebuilt: ${files.length} files → ${Object.keys(fresh).length} capabilities`);
        return Object.keys(fresh).length;
    }

    /**
     * Scan a single file with regex. Returns entry object or null.
     */
    async _scanFile(filename) {
        let src;
        try {
            src = await fs.readFile(await this._resolveSource(filename), 'utf8');
        } catch {
            return null;
        }

        // Extract class name — look for class matching baseName of filename first, fallback to first class
        const baseName = filename.replace(/\.(js|cjs)$/, '');
        const exactClassRegex = new RegExp(`(?:export\\s+(?:default\\s+)?)?class\\s+(${baseName})\\b`);
        let clsMatch = src.match(exactClassRegex);
        if (!clsMatch) {
            clsMatch = src.match(/(?:export\s+(?:default\s+)?)?class\s+(\w+)/);
        }
        if (!clsMatch) {
            const funcMatch = src.match(/(?:export\s+(?:default\s+)?)?function\s+([A-Z]\w+)/);
            if (funcMatch) clsMatch = funcMatch;
        }
        if (!clsMatch) return null; // Not a class or factory constructor, skip
        const cls = clsMatch[1];

        // Extract capabilities — `ArbiterCapability.FOO` or string literals in capabilities array
        const capMatches = [...src.matchAll(/ArbiterCapability\.(\w+)/g)];
        const capabilities = [...new Set(capMatches.map(m => {
            // Convert SCREAMING_SNAKE to kebab-case to match CapabilityRegistry values
            return m[1].toLowerCase().replace(/_/g, '-');
        }))];

        // Also extract string capabilities: e.g. capabilities: ['foo', 'bar']
        const stringCapMatch = src.match(/capabilities\s*:\s*\[([^\]]+)\]/);
        if (stringCapMatch) {
            const rawCaps = stringCapMatch[1].match(/['"`]([\w-]+)['"`]/g);
            if (rawCaps) {
                for (const rc of rawCaps) {
                    capabilities.push(rc.replace(/['"`]/g, '').toLowerCase());
                }
            }
        }

        // If no explicit capabilities found, derive a functional capability from the name
        if (capabilities.length === 0) {
            const derived = baseName
                .replace(/Arbiter$/, '')
                .replace(/([a-z])([A-Z])/g, '$1-$2')
                .toLowerCase();
            if (derived && derived !== '_general') {
                capabilities.push(derived);
            }
        }

        // Extract role
        const roleMatch = src.match(/ArbiterRole\.(\w+)/);
        const role = roleMatch ? roleMatch[1].toLowerCase() : null;

        // Extract lobe
        const lobeMatch = src.match(/lobe:\s*['"](\w+)['"]/);
        const lobe = lobeMatch ? lobeMatch[1] : null;

        return { file: filename, cls, capabilities: [...new Set(capabilities)], role, lobe, status: null };
    }
}

export default ArbiterLoader;
