import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';

const PROJECTS = path.resolve(process.cwd(), 'workspace', 'projects');

function inside(parent, candidate) {
    const relative = path.relative(parent, candidate);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export async function reaProjectDigest(projectDir) {
    const hash = createHash('sha256');
    const pending = [projectDir];
    while (pending.length) {
        const dir = pending.pop();
        const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isSymbolicLink()) throw new Error('REA project cannot contain symlinks');
            if (entry.isDirectory()) { pending.push(full); continue; }
            if (!entry.isFile() || !/\.(?:js|cjs|mjs|jsx|ts|tsx|html|css|json)$/i.test(entry.name)) continue;
            hash.update(path.relative(projectDir, full).replace(/\\/g, '/'));
            hash.update(await fs.readFile(full));
        }
    }
    return hash.digest('hex');
}

export async function runReaProject({ projectDir, testFile, evidenceDir = path.join(process.cwd(), 'data', 'knowledge', 'evidence'), timeoutMs = 120000, dockerExecutable, spawnImpl = spawn, projectsRoot = PROJECTS } = {}) {
    const project = await fs.realpath(path.resolve(projectDir || '')).catch(() => null);
    if (!project || !inside(path.resolve(projectsRoot), project)) throw new Error('REA execution requires a project inside workspace/projects');
    if (!testFile || path.isAbsolute(testFile) || !/\.(?:test|spec)\.(?:js|mjs|cjs)$/i.test(testFile)) {
        throw new Error('An explicit JavaScript test file is required');
    }
    const test = await fs.realpath(path.join(project, testFile)).catch(() => null);
    if (!test || !inside(project, test)) throw new Error('Test file escapes or is missing from the project');
    const sourceDigest = await reaProjectDigest(project);
    const docker = dockerExecutable || [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'),
        'docker'
    ].find(candidate => candidate === 'docker' || existsSync(candidate));
    const args = [
        'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--memory', '512m', '--cpus', '1', '--pids-limit', '128',
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--user', 'node', '-e', 'HOME=/tmp',
        '-e', 'SOMA_ISOLATED_TEST=true', '-v', `${project.replace(/\\/g, '/')}:/workspace:ro`,
        '-w', '/workspace', 'node:22-bookworm-slim', 'node', '--test', path.relative(project, test).replace(/\\/g, '/')
    ];
    const result = await new Promise(resolve => {
        let stdout = '', stderr = '', settled = false;
        const child = spawnImpl(docker, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const done = (exitCode, error = null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ exitCode, error, stdout: stdout.slice(-16000), stderr: stderr.slice(-16000) });
        };
        const timer = setTimeout(() => { child.kill(); done(null, 'Docker test timed out'); }, Math.min(Math.max(timeoutMs, 1000), 180000));
        child.stdout.on('data', data => { stdout = (stdout + data).slice(-32000); });
        child.stderr.on('data', data => { stderr = (stderr + data).slice(-32000); });
        child.on('error', error => done(null, error.message));
        child.on('close', code => done(code));
    });
    const receiptId = `rea-run-${randomUUID()}`;
    const evidencePath = path.join(evidenceDir, `${receiptId}.json`);
    const afterDigest = await reaProjectDigest(project);
    const receipt = { receiptId, projectDir: project, testFile: path.relative(project, test), sourceDigest,
        passed: result.exitCode === 0 && !result.error && sourceDigest === afterDigest, isolation: 'docker', network: 'none',
        exitCode: result.exitCode, error: result.error, stdout: result.stdout, stderr: result.stderr,
        at: new Date().toISOString() };
    await fs.mkdir(evidenceDir, { recursive: true });
    await fs.writeFile(evidencePath, JSON.stringify(receipt, null, 2));
    return { success: receipt.passed, passed: receipt.passed, evidencePath, receiptId,
        exitCode: receipt.exitCode, output: `${receipt.stdout}\n${receipt.stderr}`.slice(-3000), error: receipt.error };
}
