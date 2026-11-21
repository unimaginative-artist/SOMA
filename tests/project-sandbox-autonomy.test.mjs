/**
 * tests/project-sandbox-autonomy.test.mjs
 * 
 * Verifies that Phase 2 Project Sandbox Autonomy functions correctly:
 * 1. write_file can write code and web files inside workspace/projects/
 * 2. Core system infrastructure outside workspace/data/docs/research remains blocked
 * 3. launch_project_server starts a local HTTP server and serves scaffolded files
 * 4. Path traversal outside project sandbox is forbidden
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import toolRegistry from '../core/ToolRegistry.js';
import { loadTools } from '../server/loaders/tools.js';
import { projectServerManager } from '../core/tools/ProjectServerTool.js';

async function fetchHttp(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        }).on('error', reject);
    });
}

async function fetchRawHttp(port, rawPath) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: rawPath,
            method: 'GET'
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        req.end();
    });
}

async function runTests() {
    console.log('🧪 Starting Project Sandbox Autonomy Tests...\n');

    await loadTools({});

    const testProjectDir = 'workspace/projects/test-pong-game';
    const testFileRel = path.join(testProjectDir, 'index.html');
    const testFileAbs = path.resolve(process.cwd(), testFileRel);

    // Clean up any stale test dir
    await fs.rm(path.resolve(process.cwd(), testProjectDir), { recursive: true, force: true });

    // Test 1: Writing inside workspace/projects/ succeeds
    console.log('Test 1: Writing project files inside workspace/projects/');
    const writeFileTool = toolRegistry.getTool('write_file');
    assert.ok(writeFileTool, 'write_file tool should be registered');

    const htmlContent = '<!DOCTYPE html><html><head><title>Pong</title></head><body><h1>Pong Game</h1><canvas id="game"></canvas></body></html>';
    const writeResult = await writeFileTool.execute({ path: testFileRel, content: htmlContent });
    assert.equal(writeResult, 'Success', `write_file should succeed in workspace/projects/ but returned: ${writeResult}`);

    const readBack = await fs.readFile(testFileAbs, 'utf8');
    assert.equal(readBack, htmlContent, 'Written content should match exactly');
    console.log('✅ Test 1 passed\n');

    // Test 2: Writing into protected system paths is blocked
    console.log('Test 2: Verifying core system paths remain blocked for write_file');
    const blockedResult = await writeFileTool.execute({ path: 'server/routes/maliciousRoute.js', content: 'console.log("hacked")' });
    assert.ok(typeof blockedResult === 'string' && blockedResult.includes('Access Denied'), 'Writing to server/routes should be denied');
    console.log('✅ Test 2 passed\n');

    // Test 3: launch_project_server serves files over HTTP
    console.log('Test 3: Serving project via launch_project_server');
    const serverResult = await projectServerManager.launchServer({ projectDir: testProjectDir });
    assert.ok(serverResult.success, 'Server should launch successfully');
    assert.ok(serverResult.url.startsWith('http://localhost:'), 'Server should return localhost URL');

    const httpResponse = await fetchHttp(`${serverResult.url}/index.html`);
    assert.equal(httpResponse.status, 200, 'HTTP GET /index.html should return 200 OK');
    assert.equal(httpResponse.headers['content-type'], 'text/html', 'Content-Type should be text/html');
    assert.equal(httpResponse.body, htmlContent, 'Served content should match index.html');
    console.log(`✅ Test 3 passed (served at ${serverResult.url})\n`);

    // Test 4: Path traversal protection
    console.log('Test 4: Verifying path traversal is rejected with 403');
    const traversalResponse = await fetchRawHttp(serverResult.port, '/../package.json');
    assert.equal(traversalResponse.status, 403, 'Path traversal should return 403 Forbidden');
    console.log('✅ Test 4 passed\n');

    // Clean up server and test dir
    await projectServerManager.stopServer(serverResult.port);
    await fs.rm(path.resolve(process.cwd(), testProjectDir), { recursive: true, force: true });

    console.log('🎉 ALL PHASE 2 TESTS PASSED!');
}

runTests().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
