import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import auditModule from '../server/utils/KevinSecurityAudit.cjs';
import spywareModule from '../server/utils/KevinSpywareScan.cjs';
import kevinRoutes, { allowKevinHostDiagnostic } from '../server/routes/kevinRoutes.js';
import { handleOperationalAction } from '../server/discord/DiscordOperationalCommands.js';

const { KevinSecurityAudit } = auditModule;
const { KevinSpywareScan, summarizeScan, RELEASE } = spywareModule;

test('failed port enumeration is unknown, not an empty successful result', async () => {
    const exec = async () => { throw Object.assign(new Error('sensitive system path'), { killed: true }); };
    const result = await new KevinSecurityAudit({ exec }).runAudit();
    assert.deepEqual(result.coverage.listeningPorts, { status: 'not_checked', reason: 'Listening-port check timed out' });
    assert.equal(result.summary.passed, false);
    assert.equal(result.summary.status, 'incomplete');
    assert.doesNotMatch(JSON.stringify(result), /sensitive system path/);
});

test('a successful empty port inventory is checked and a malformed inventory is not', async () => {
    const exec = stdout => async () => ({ stdout });
    const empty = process.platform === 'win32' ? '[]' : 'Active Internet connections\nProto Recv-Q Send-Q Local Address State';
    const audit = new KevinSecurityAudit({ exec: exec(empty) });
    assert.deepEqual((await audit.runAudit()).coverage.listeningPorts, { status: 'checked', count: 0 });
    assert.equal((await new KevinSecurityAudit({ exec: exec('nonsense') }).runAudit()).coverage.listeningPorts.status, 'not_checked');
});

test('local diagnostics require loopback and POST requires same-origin JSON', () => {
    const request = ({ method = 'POST', address = '127.0.0.1', headers = {} } = {}) => {
        const values = { host: '127.0.0.1:3001', origin: 'http://127.0.0.1:3001', 'sec-fetch-site': 'same-origin', ...headers };
        return { method, socket: { remoteAddress: address }, headers: values, get: key => values[key], is: schema => schema === 'application/json' };
    };
    assert.equal(allowKevinHostDiagnostic(request()), true);
    assert.equal(allowKevinHostDiagnostic(request({ address: '192.0.2.2' })), false);
    assert.equal(allowKevinHostDiagnostic(request({ headers: { 'x-forwarded-for': '127.0.0.1' } })), false);
    assert.equal(allowKevinHostDiagnostic(request({ headers: { origin: 'https://example.com' } })), false);
    assert.equal(allowKevinHostDiagnostic(request({ headers: { origin: '' } })), false);
    assert.equal(allowKevinHostDiagnostic(request({ headers: { host: 'evil.test:3001' } })), false);
});

test('real HTTP route rejects a forged origin and missing consent without scanning', async t => {
    const app = express();
    app.use(express.json());
    app.use('/api/kevin', kevinRoutes);
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = `${origin}/api/kevin/security/spyware`;
    const post = (origin, consent) => fetch(url, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'default', consent }) });
    assert.equal((await post('https://spoofed.invalid', true)).status, 403);
    assert.equal((await post(origin, false)).status, 400);
    assert.equal((await (await fetch(url)).json()).state, 'idle');
});

function sharingSummary(code = 0) {
    return { schema_version: '1.6', report_type: 'sharing-summary',
        tool: { name: 'zero-breach-toolkit', version: RELEASE.version },
        scope: { scan_type: 'default', phone: false, cancelled: false }, exit_code: code,
        verdict: { status: code === 2 ? 'INDICATORS_FOUND' : code === 3 ? 'NO_KNOWN_INDICATORS_WITH_GAPS' : 'NO_KNOWN_INDICATORS',
            hits_total: code === 2 ? 1 : 0, findings_total: code === 2 ? 1 : 0, references_total: 0, withdrawn_total: 0 },
        coverage: { checked_count: 12, gap_count: code === 3 ? 1 : 0 } };
}

test('findings, gaps and no matches are distinct, with no scanned text released', () => {
    const ok = { ...sharingSummary(), must_relay: [{ id: 'freshness-unknown', text: 'PRIVATE_ARTIFACT' }],
        raw: 'PRIVATE_ARTIFACT', next_steps: [{ text: 'PRIVATE_ARTIFACT' }] };
    const summary = summarizeScan(ok, 0, 'default');
    assert.equal(summary.status, 'no_actionable_matches');
    assert.match(summary.caveats[0], /unknown/);
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_ARTIFACT/);
    assert.equal(summarizeScan(sharingSummary(3), 3, 'default').coverageIncomplete, true);
    assert.equal(summarizeScan(sharingSummary(2), 2, 'default').status, 'indicators_found');
    assert.throws(() => summarizeScan(ok, 1, 'default'), /Invalid/);
    assert.throws(() => summarizeScan({ ...ok, training: { synthetic: true } }, 0, 'default'), /Invalid/);
    assert.throws(() => summarizeScan({ ...ok, coverage: { ...ok.coverage, gap_count: 1 } }, 0, 'default'), /Inconsistent/);
    assert.throws(() => summarizeScan({ ...ok, coverage: { ...ok.coverage, checked_count: 0 } }, 0, 'default'), /Inconsistent/);
});

test('missing provider and changed bundle fail closed before executing anything', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kevin-scan-fixture-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let calls = 0;
    const worker = new KevinSpywareScan({ root, platform: 'win32', launchScan: async () => { calls++; } });
    assert.equal((await worker.start('anything-else')).reason, 'invalid_mode');
    assert.equal((await worker.start('default')).reason, 'provider_unavailable');
    const script = path.join(root, 'wrong.py');
    await fs.writeFile(script, 'print("UNVERIFIED")');
    worker.preparation = async () => ({ ready: true, script, python: 'not-executed' });
    assert.equal((await worker.start('default')).accepted, true);
    await worker.pending;
    assert.equal(calls, 0);
    assert.equal((await worker.status()).state, 'failed');
    assert.match((await worker.status()).error, /integrity/);
});

test('pinned provider runs its real Windows CLI against a harmless selected file', {
    skip: process.env.SOMA_VERIFY_KEVIN_PROVIDER !== '1' || process.platform !== 'win32'
}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kevin-real-scanner-fixture-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const configured = new KevinSpywareScan();
    const plan = await configured.preparation();
    assert.equal(plan.ready, true, plan.reason);
    const target = path.join(root, 'fixture.txt');
    await fs.writeFile(target, 'Safe synthetic input. Not data from the host account.');
    let privateOutput;
    const worker = new KevinSpywareScan({ launchScan: async (python, script, output, mode, cwd, env) => {
        const describe = JSON.parse(execFileSync(python, ['-I', '-B', '-X', 'utf8', script, '--describe'], {
            cwd, env, timeout: 15000, windowsHide: true, encoding: 'utf8'
        }));
        assert.equal(describe.schema_version, '1.6');
        const args = ['-I', '-B', '-X', 'utf8', script, '--scan-type', 'targeted', '--target', target, '--no-menu', '--share-json', output];
        let code = 0;
        try { execFileSync(python, args, { cwd, env, timeout: 15000, windowsHide: true, stdio: 'ignore' }); }
        catch (error) { code = error.status; }
        const data = JSON.parse(await fs.readFile(output, 'utf8'));
        assert.equal(data.scope.scan_type, 'targeted');
        assert.ok(data.coverage.checked_count > 0);
        assert.equal(data.verdict.findings_total, 0);
        // Simulate the standard-mode envelope on the real parser output. No live host scan is performed.
        data.scope.scan_type = mode;
        await fs.writeFile(output, JSON.stringify(data));
        privateOutput = output;
        return code;
    } });
    assert.equal((await worker.start('default')).accepted, true);
    assert.equal((await worker.start('default')).reason, 'already_running');
    await worker.pending;
    assert.equal((await worker.status()).state, 'finished');
    await assert.rejects(fs.access(privateOutput), /ENOENT/);
});

test('SOMA can relay an on-demand configuration audit without starting Kevin or a device scan', async () => {
    const replies = [];
    let calls = 0;
    const arbiter = { _isSovereignOperator: () => false, system: { kevinArbiter: { isOnline: false, securityAudit: {
        async runAudit() { calls++; return { summary: { status: 'incomplete', critical: 0, warnings: 0 },
            coverage: { listeningPorts: { status: 'not_checked', reason: 'Listening-port check timed out' } }, findings: [] }; }
    } } } };
    const msg = { channelId: 'test-channel', author: { id: 'owner' }, reply: async value => replies.push(value.content || value) };
    await handleOperationalAction(arbiter, msg, "Run Kevin's configuration audit");
    assert.equal(calls, 0);
    arbiter._isSovereignOperator = () => true;
    await handleOperationalAction(arbiter, msg, "Run Kevin's configuration audit");
    assert.equal(calls, 1);
    assert.equal(arbiter.system.kevinArbiter.isOnline, false);
    assert.match(replies.at(-1), /Not checked: Listening-port check timed out/);
    assert.match(replies.at(-1), /not a malware scan/);
});
