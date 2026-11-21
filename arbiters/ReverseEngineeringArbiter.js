/**
 * arbiters/ReverseEngineeringArbiter.js
 *
 * SOMA Reverse Engineering Arbiter
 * Runs local, evidence-producing REA inspection of applications, supported
 * binary artifacts, and saved network captures.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';

function resolveReaCliPath(explicitPath) {
    if (explicitPath) return fsSync.existsSync(explicitPath) ? explicitPath : null;
    const local = path.join(process.cwd(), 'node_modules', 'rea-agents', 'scripts', 'rea.mjs');
    if (fsSync.existsSync(local)) return local;
    const cacheRoot = process.env.npm_config_cache
        || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'npm-cache');
    const npxRoot = path.join(cacheRoot, '_npx');
    try {
        const installed = fsSync.readdirSync(npxRoot, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => path.join(npxRoot, entry.name, 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'))
            .filter(candidate => fsSync.existsSync(candidate))
            .sort((a, b) => fsSync.statSync(b).mtimeMs - fsSync.statSync(a).mtimeMs);
        return installed[0] || null;
    } catch { return null; }
}

export class ReverseEngineeringArbiter {
    constructor(config = {}) {
        this.name = config.name || 'ReverseEngineeringArbiter';
        this.system = config.system || null;
        this.logger = config.logger || console;
        this.evidenceDir = config.evidenceDir || path.join(process.cwd(), 'data', 'knowledge', 'evidence');
        this.cliPath = resolveReaCliPath(config.cliPath || process.env.SOMA_REA_CLI_PATH);
        this.maxOutputBytes = config.maxOutputBytes || 32 * 1024 * 1024;
    }

    async initialize() {
        await fs.mkdir(this.evidenceDir, { recursive: true });
        this.ready = Boolean(this.cliPath);
        if (this.ready) this.logger.log?.(`[${this.name}] REA CLI ready`);
        else this.logger.warn?.(`[${this.name}] REA CLI unavailable; set SOMA_REA_CLI_PATH or install rea-agents`);
        return this;
    }

    /**
     * Inspect a JavaScript / Electron application directory or ASAR bundle.
     * @param {Object} params
     * @param {string} params.targetPath - Absolute path to app directory or bundle
     * @param {string} [params.format='json'] - Verified evidence requires JSON
     * @returns {Promise<{ success: boolean, data?: any, error?: string }>}
     */
    async analyzeApplication({ targetPath, format = 'json' }) {
        if (!targetPath) throw new Error('targetPath is required');
        this.logger.log?.(`[${this.name}] 📦 Analyzing application: ${targetPath}`);

        if (format !== 'json') return { success: false, error: 'REA evidence requires JSON output' };
        const target = await fs.realpath(path.resolve(targetPath)).catch(() => null);
        if (!target) return { success: false, error: `REA target does not exist: ${targetPath}` };
        const stats = await fs.stat(target);
        if (!stats.isDirectory() && path.extname(target).toLowerCase() !== '.asar') {
            return { success: false, error: 'JavaScript application analysis requires a directory or ASAR bundle' };
        }
        return this._runReaCli(['analyze-javascript-application', target, '--format', 'json']);
    }

    /**
     * Inspect an offline binary layout where the installed REA provider supports it.
     * @param {Object} params
     * @param {string} params.binaryPath - Absolute path to a supported binary
     * @returns {Promise<{ success: boolean, data?: any, error?: string }>}
     */
    async inspectBinary({ binaryPath }) {
        if (!binaryPath) throw new Error('binaryPath is required');
        this.logger.log?.(`[${this.name}] ⚙️ Inspecting native binary: ${binaryPath}`);
        const target = await fs.realpath(path.resolve(binaryPath)).catch(() => null);
        if (!target || !(await fs.stat(target)).isFile()) {
            return { success: false, error: `REA binary does not exist: ${binaryPath}` };
        }
        return this._runReaCli(['inspect-binary-layout', target, '--format', 'json']);
    }

    async inspectManagedArtifact({ assemblyPath }) {
        if (!assemblyPath) throw new Error('assemblyPath is required');
        const target = await fs.realpath(path.resolve(assemblyPath)).catch(() => null);
        if (!target || !(await fs.stat(target)).isFile()) {
            return { success: false, error: `REA managed artifact does not exist: ${assemblyPath}` };
        }
        return this._runReaCli(['inspect-managed-artifact', target, '--format', 'json']);
    }

    /**
     * Inspect a saved network capture without fetching recorded URLs.
     * @param {Object} params
     * @param {string} params.capturePath - Absolute path to .har, .saz, or .qlog file
     * @returns {Promise<{ success: boolean, data?: any, error?: string }>}
     */
    async inspectNetworkCapture({ capturePath }) {
        if (!capturePath) throw new Error('capturePath is required');
        this.logger.log?.(`[${this.name}] 🌐 Inspecting network capture: ${capturePath}`);
        const target = await fs.realpath(path.resolve(capturePath)).catch(() => null);
        if (!target || !(await fs.stat(target)).isFile()) {
            return { success: false, error: `REA capture does not exist: ${capturePath}` };
        }
        const format = { '.har': 'har', '.saz': 'saz', '.qlog': 'qlog' }[path.extname(target).toLowerCase()];
        if (!format) return { success: false, error: 'REA capture must be a HAR, SAZ, or QLOG file' };
        return this._runReaCli(['inspect-web-network-capture', target, format, '--format', 'json']);
    }

    /**
     * Run the installed REA CLI directly, without cmd.exe, npx, or a shell.
     */
    _runReaCli(args, timeoutMs = 60000) {
        return new Promise((resolve) => {
            if (!this.cliPath) {
                resolve({ success: false, error: 'REA CLI is not installed; install rea-agents locally or set SOMA_REA_CLI_PATH' });
                return;
            }
            const child = spawn(process.execPath, [this.cliPath, ...args], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                shell: false
            });

            let stdout = '';
            let stderr = '';
            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };

            const timer = setTimeout(() => {
                child.kill();
                finish({ success: false, error: `REA operation timed out after ${timeoutMs}ms` });
            }, timeoutMs);

            child.stdout?.on('data', (d) => {
                stdout += d.toString();
                if (Buffer.byteLength(stdout) > this.maxOutputBytes) {
                    child.kill();
                    finish({ success: false, error: `REA evidence exceeded ${this.maxOutputBytes} bytes` });
                }
            });
            child.stderr?.on('data', (d) => { stderr = (stderr + d.toString()).slice(-16000); });

            child.on('close', async (code) => {
                if (settled) return;
                if (code !== 0) {
                    finish({ success: false, error: stderr || `REA exited with code ${code}` });
                    return;
                }
                try {
                    const parsed = JSON.parse(stdout);
                    if (!/^ev_[a-f0-9]+$/i.test(parsed?.evidence_id || '') || !parsed?.normalized_result) {
                        finish({ success: false, error: 'REA returned no verifiable evidence record' });
                        return;
                    }
                    await fs.mkdir(this.evidenceDir, { recursive: true });
                    const evidencePath = path.join(this.evidenceDir, `rea-${parsed.evidence_id}.json`);
                    await fs.writeFile(evidencePath, stdout);
                    finish({ success: true, source: 'local_rea_cli', evidenceId: parsed.evidence_id, evidencePath, data: parsed });
                } catch (error) {
                    finish({ success: false, error: `REA evidence could not be verified or persisted: ${error.message}` });
                }
            });

            child.on('error', (err) => {
                finish({ success: false, error: err.message });
            });
        });
    }
}

export default ReverseEngineeringArbiter;
