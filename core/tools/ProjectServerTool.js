/**
 * core/tools/ProjectServerTool.js
 * 
 * Local Development Server Launcher for SOMA Projects.
 * Allows autonomous agents to preview and serve scaffolded websites and games
 * on a local port with automatic MIME types, returning clickable URLs for the user.
 */

import http from 'http';
import fs from 'fs';
import path from 'path';

const MIME_TYPES = {
    '.html': 'text/html',
    '.htm':  'text/html',
    '.css':  'text/css',
    '.js':   'text/javascript',
    '.mjs':  'text/javascript',
    '.json': 'application/json',
    '.png':  'image/png',
    '.jpg':  'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif':  'image/gif',
    '.svg':  'image/svg+xml',
    '.ico':  'image/x-icon',
    '.wav':  'audio/wav',
    '.mp3':  'audio/mpeg',
    '.wasm': 'application/wasm'
};

class ProjectServerManager {
    constructor() {
        this.servers = new Map(); // port -> { server, rootDir, startedAt }
    }

    /**
     * Launch or reuse a local web server for a project directory.
     */
    async launchServer({ projectDir, port = 0 }) {
        const root = path.resolve(process.cwd(), projectDir || 'workspace/projects');
        if (!fs.existsSync(root)) {
            throw new Error(`Project directory does not exist: ${projectDir}`);
        }

        // If a server already exists on this port or for this root, return its URL
        for (const [activePort, info] of this.servers.entries()) {
            if (info.rootDir === root) {
                return {
                    success: true,
                    url: `http://localhost:${activePort}`,
                    port: activePort,
                    rootDir: root,
                    alreadyRunning: true
                };
            }
        }

        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                let rawPath = req.url.split('?')[0];
                let reqPath;
                try {
                    reqPath = decodeURIComponent(rawPath);
                } catch {
                    reqPath = rawPath;
                }

                // Path traversal protection: forbid '..' anywhere in request path
                if (reqPath.includes('..') || rawPath.includes('..')) {
                    res.writeHead(403, { 'Content-Type': 'text/plain' });
                    res.end('403 Forbidden');
                    return;
                }

                if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
                
                const filePath = path.normalize(path.join(root, reqPath));
                const relative = path.relative(root, filePath);
                if (relative.startsWith('..') || path.isAbsolute(relative)) {
                    res.writeHead(403, { 'Content-Type': 'text/plain' });
                    res.end('403 Forbidden');
                    return;
                }

                fs.stat(filePath, (err, stats) => {
                    if (err || !stats.isFile()) {
                        res.writeHead(404, { 'Content-Type': 'text/plain' });
                        res.end('404 Not Found');
                        return;
                    }

                    const ext = path.extname(filePath).toLowerCase();
                    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

                    res.writeHead(200, {
                        'Content-Type': contentType,
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'no-cache'
                    });

                    fs.createReadStream(filePath).pipe(res);
                });
            });

            server.on('error', (err) => {
                reject(err);
            });

            server.listen(port, '127.0.0.1', () => {
                const assignedPort = server.address().port;
                this.servers.set(assignedPort, {
                    server,
                    rootDir: root,
                    startedAt: Date.now()
                });

                resolve({
                    success: true,
                    url: `http://localhost:${assignedPort}`,
                    port: assignedPort,
                    rootDir: root,
                    alreadyRunning: false
                });
            });
        });
    }

    /**
     * Stop a running server.
     */
    async stopServer(port) {
        const info = this.servers.get(Number(port));
        if (!info) return { success: false, reason: 'Server not found' };

        return new Promise((resolve) => {
            info.server.close(() => {
                this.servers.delete(Number(port));
                resolve({ success: true, port: Number(port) });
            });
        });
    }

    /**
     * List all active project servers.
     */
    listServers() {
        return [...this.servers.entries()].map(([port, info]) => ({
            port,
            url: `http://localhost:${port}`,
            rootDir: info.rootDir,
            uptimeSec: Math.floor((Date.now() - info.startedAt) / 1000)
        }));
    }

    /**
     * Get running status for a project directory.
     */
    getStatus(projectDir) {
        const root = path.resolve(process.cwd(), projectDir || 'workspace/projects');
        for (const [port, info] of this.servers.entries()) {
            if (info.rootDir === root) {
                return {
                    running: true,
                    port,
                    url: `http://localhost:${port}`,
                    rootDir: info.rootDir
                };
            }
        }
        return { running: false };
    }
}

export const projectServerManager = new ProjectServerManager();

export const launchProjectServerTool = {
    name: 'launch_project_server',
    description: 'Launch a local static web server to preview an HTML/JS/CSS game or website built in workspace/projects/. Returns live http://localhost:port URL.',
    parameters: {
        type: 'object',
        properties: {
            projectDir: {
                type: 'string',
                description: 'Relative path to project directory, e.g. workspace/projects/snake-game'
            },
            port: {
                type: 'number',
                description: 'Optional port number (default: auto-assigned free port)'
            }
        },
        required: ['projectDir']
    },
    execute: async ({ projectDir, port = 0 }) => {
        try {
            return await projectServerManager.launchServer({ projectDir, port });
        } catch (err) {
            return { error: err.message };
        }
    }
};

export default launchProjectServerTool;
