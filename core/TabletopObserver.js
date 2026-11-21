import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

/** Persistent passive media worker. Starting it never opens camera/microphone devices. */
export class TabletopObserver {
    constructor({ pythonPath = path.resolve('.soma_venv/Scripts/python.exe'),
        workerPath = path.resolve('appendages/provenance/tabletop_observer.py'), timeoutMs = 45_000 } = {}) {
        this.pythonPath = pythonPath;
        this.workerPath = workerPath;
        this.timeoutMs = timeoutMs;
        this.child = null;
        this.pending = new Map();
        this.lastError = null;
    }

    _start() {
        if (this.child) return;
        const child = spawn(this.pythonPath, ['-u', this.workerPath], {
            shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
        });
        this.child = child;
        const workerEpoch = randomUUID();
        let stderr = '';
        readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
            let message;
            try { message = JSON.parse(line); } catch { return; }
            const item = this.pending.get(message.requestId);
            if (!item) return;
            this.pending.delete(message.requestId);
            clearTimeout(item.timer);
            if (message.success) item.resolve({ ...message.result, workerEpoch });
            else item.reject(new Error(message.error || 'Table observer failed'));
        });
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
        const fail = error => {
            if (this.child !== child) return;
            this.child = null;
            this.lastError = error.message;
            for (const item of this.pending.values()) {
                clearTimeout(item.timer); item.reject(error);
            }
            this.pending.clear();
        };
        child.on('error', fail);
        child.stdin.on('error', fail);
        child.on('close', code => fail(new Error(stderr.trim() || `Table observer exited (${code})`)));
    }

    request(action, payload = {}) {
        if (this.pending.size >= 4) return Promise.reject(new Error('Observer busy; drop this frame and try the next one'));
        this._start();
        return new Promise((resolve, reject) => {
            const requestId = randomUUID();
            const timer = setTimeout(() => {
                this.stop('Table observer timed out; restart the observation stream');
            }, this.timeoutMs);
            this.pending.set(requestId, { resolve, reject, timer });
            const line = JSON.stringify({ ...payload, action, requestId });
            if (Buffer.byteLength(line) > 2 * 1024 * 1024) {
                clearTimeout(timer); this.pending.delete(requestId);
                reject(new Error('Observer request exceeds 2 MB')); return;
            }
            this.child.stdin.write(`${line}\n`);
        });
    }

    stop(reason = 'Table observer stopped') {
        const child = this.child;
        this.child = null;
        child?.kill();
        for (const item of this.pending.values()) {
            clearTimeout(item.timer); item.reject(new Error(reason));
        }
        this.pending.clear();
    }

    getStatus() {
        return { running: Boolean(this.child), pending: this.pending.size, lastError: this.lastError,
            mode: 'local_experimental_baseline', calibrated: false, opensDevices: false };
    }
}

export default TabletopObserver;
