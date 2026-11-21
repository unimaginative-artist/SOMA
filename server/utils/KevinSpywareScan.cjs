'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const RELEASE = Object.freeze({
    version: '3.0.2', bytes: 7879062,
    sha256: '0b6df5f02c6b13256b735bfb55c1ef0a31ff0c762550910be9f66b4f5090dafb',
    url: 'https://github.com/interplains/Zero-Breach-Toolkit/releases/download/v3.0.2/zero-breach-toolkit.py'
});
const MODES = new Set(['default', 'full']);
// Supervisor environments can carry stale profile variables. Use the Windows token's profile.
function accountProfile() {
    try {
        const profile = os.userInfo().homedir;
        if (/^[a-z]:[\\/]/i.test(profile) && !/[\\/](?:systemprofile|serviceprofiles)(?:[\\/]|$)/i.test(profile)) return profile;
    } catch { /* No usable interactive account profile. */ }
    return null;
}
const profileHome = process.platform === 'win32' ? accountProfile() : null;
const providerRoot = profileHome ? path.join(profileHome, 'AppData', 'Local', 'Soma', 'KevinSpyware') : null;
const CAVEATS = {
    'feeds-missing': 'No separately refreshed indicator feeds were available.',
    'feeds-incomplete': 'Some published indicator feeds were missing or refused.',
    'freshness-unknown': 'Some indicator source dates are unknown.',
    stale: 'The indicator set is more than 30 days old.',
    'worth-a-look': 'Some observations need human interpretation and are not findings.'
};

function verifiedBundle(bytes) {
    return bytes.length === RELEASE.bytes && createHash('sha256').update(bytes).digest('hex') === RELEASE.sha256;
}

function summarizeScan(doc, exitCode, mode) {
    const { coverage, scope, verdict } = doc || {};
    const counts = [coverage?.checked_count, coverage?.gap_count, verdict?.hits_total, verdict?.findings_total, verdict?.references_total, verdict?.withdrawn_total];
    if (!MODES.has(mode) || doc?.schema_version !== '1.6' || doc.report_type !== 'sharing-summary'
        || doc.tool?.name !== 'zero-breach-toolkit'
        || ![RELEASE.version, `${RELEASE.version} (single-file build)`].includes(doc.tool.version)
        || scope?.scan_type !== mode || scope.phone !== false || typeof scope.cancelled !== 'boolean'
        || doc.training || doc.exit_code !== exitCode || ![0, 2, 3].includes(exitCode)
        || counts.some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid scan summary');
    const [checks, gaps, hits, findings, references, withdrawn] = counts;
    const allowedVerdicts = exitCode === 2 ? ['INDICATORS_FOUND'] : exitCode === 0
        ? ['NO_KNOWN_INDICATORS', 'REFERENCES_ONLY', 'WITHDRAWN_ONLY']
        : ['NO_KNOWN_INDICATORS_WITH_GAPS', 'REFERENCES_ONLY_WITH_GAPS', 'WITHDRAWN_ONLY_WITH_GAPS'];
    if (!allowedVerdicts.includes(verdict.status) || hits !== findings + references + withdrawn
        || (findings > 0) !== (exitCode === 2) || (exitCode === 0 && (gaps || scope.cancelled || !checks))) {
        throw new Error('Inconsistent scan summary');
    }
    const caveatIds = new Set((Array.isArray(doc.must_relay) ? doc.must_relay : []).map(row => row?.id));
    const caveats = Object.keys(CAVEATS).filter(id => caveatIds.has(id)).map(id => CAVEATS[id]);
    return {
        status: findings ? 'indicators_found' : gaps || exitCode === 3 || !checks || scope.cancelled ? 'incomplete' : 'no_actionable_matches',
        coverageIncomplete: Boolean(gaps || exitCode === 3 || !checks || scope.cancelled),
        checks, gaps, findings, references, withdrawn, caveats, version: RELEASE.version, mode
    };
}

function launch(python, script, output, mode, cwd, env) {
    return new Promise((resolve, reject) => {
        const proc = spawn(python, ['-I', '-B', '-X', 'utf8', script, '--scan-type', mode, '--no-menu', '--share-json', output],
            { cwd, env, shell: false, windowsHide: true, stdio: 'ignore', timeout: 45 * 60 * 1000 });
        proc.once('error', reject);
        proc.once('close', (code, signal) => signal ? reject(new Error('Scan interrupted')) : resolve(code));
    });
}

class KevinSpywareScan {
    constructor({ root = providerRoot, platform = process.platform, launchScan = launch, onFinished = () => {} } = {}) {
        this.root = root;
        this.platform = platform;
        this.launchScan = launchScan;
        this.onFinished = onFinished;
        this.current = { state: 'idle' };
    }

    async preparation() {
        if (this.platform !== 'win32') return { ready: false, reason: 'Windows host required' };
        if (!this.root) return { ready: false, reason: 'No usable Windows user profile' };
        let reason = 'The pinned Zero Breach provider is not set up for this Windows account';
        try {
            const settings = JSON.parse(await fs.readFile(path.join(this.root, 'provider.json'), 'utf8'));
            reason = 'The configured Python interpreter is unavailable to SOMA';
            const python = settings.python;
            if (typeof python !== 'string' || !path.isAbsolute(python) || !/^[a-z]:[\\/]/i.test(python)
                || /[\\/]WindowsApps[\\/]/i.test(python) || path.basename(python).toLowerCase() !== 'python.exe'
                || !(await fs.stat(python)).isFile()) throw new Error();
            reason = 'The pinned scanner bundle is missing or has the wrong size';
            const script = path.join(this.root, 'zero-breach-toolkit.py');
            const stat = await fs.lstat(script);
            if (!stat.isFile() || stat.size !== RELEASE.bytes) throw new Error();
            return { ready: true, script, python };
        } catch {
            return { ready: false, reason };
        }
    }

    async status() {
        const { ready, reason } = await this.preparation();
        return { ...this.current, ready, reason };
    }

    async start(mode) {
        if (!MODES.has(mode)) return { accepted: false, reason: 'invalid_mode' };
        if (this.current.state === 'running') return { accepted: false, reason: 'already_running' };
        const id = randomUUID();
        this.current = { state: 'running', id, mode, startedAt: new Date().toISOString() };
        const plan = await this.preparation();
        if (!plan.ready) {
            this.current = { state: 'idle' };
            return { accepted: false, reason: 'provider_unavailable' };
        }
        this.pending = this.run(plan, this.current);
        return { accepted: true, ...this.current };
    }

    async run(plan, record) {
        let temp;
        let result;
        const stage = { error: 'Scanner integrity check failed' };
        try {
            const bytes = await fs.readFile(plan.script);
            if (!verifiedBundle(bytes)) throw new Error();
            temp = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-kevin-scan-'));
            const script = path.join(temp, 'scan.py');
            const output = path.join(temp, 'summary.json');
            await fs.writeFile(script, bytes, { flag: 'wx', mode: 0o600 });
            // Do not inherit SOMA's credentials or Python configuration.
            const windows = process.env.SystemRoot || 'C:\\Windows';
            const env = { SystemRoot: windows, WINDIR: windows, PATH: path.join(windows, 'System32'),
                USERPROFILE: profileHome, LOCALAPPDATA: path.join(profileHome, 'AppData', 'Local'),
                APPDATA: path.join(profileHome, 'AppData', 'Roaming'), TEMP: temp, TMP: temp };
            stage.error = 'Scan stopped or did not produce a usable summary';
            const code = await this.launchScan(plan.python, script, output, record.mode, temp, env);
            const summary = await fs.lstat(output);
            if (!summary.isFile() || summary.size > 128 * 1024) throw new Error();
            result = summarizeScan(JSON.parse(await fs.readFile(output, 'utf8')), code, record.mode);
        } catch { /* No raw scanner output leaves the worker. */ }
        finally {
            if (temp) {
                try { await fs.rm(temp, { recursive: true, force: true }); }
                catch { stage.error = 'Temporary scan files could not be removed'; result = null; }
            }
            this.current = { ...record, finishedAt: new Date().toISOString(), ...(result
                ? { state: 'finished', result } : { state: 'failed', error: stage.error }) };
            this.onFinished(this.current);
        }
    }
}

module.exports = { KevinSpywareScan, RELEASE, providerRoot, verifiedBundle, summarizeScan };
