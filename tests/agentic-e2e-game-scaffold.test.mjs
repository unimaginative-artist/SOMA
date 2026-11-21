/**
 * tests/agentic-e2e-game-scaffold.test.mjs
 * 
 * Full End-to-End Verification of SOMA's Autonomous Agentic Execution:
 * 1. User prompts: "build me a pong game in html5"
 * 2. InteractiveAgenticBridge identifies the directive and prepares the goal
 * 3. SomaAgenticExecutor executes real tools:
 *    - write_file scaffolds HTML5 canvas game in workspace/projects/e2e-pong
 *    - launch_project_server boots static preview server
 * 4. Verifies physical disk creation and HTTP live status
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { InteractiveAgenticBridge } from '../core/InteractiveAgenticBridge.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';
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

async function runE2ETest() {
    console.log('🎮 Starting End-to-End Game Scaffolding & Agentic Verification...\n');

    // 1. Initialize Executor & Bridge
    const executor = new SomaAgenticExecutor({ maxIterations: 10 });
    executor.initialize({});
    executor.brain = { name: 'MockBrain', provider: 'deepseek' };

    const bridge = new InteractiveAgenticBridge();
    bridge.initialize({ agenticExecutor: executor });

    // 2. Simulate User Directive in Discord
    const userPrompt = 'build me a pong game in html5';
    console.log(`Step 1: User prompt received: "${userPrompt}"`);
    assert.equal(bridge.isDirective(userPrompt), true, 'Bridge should detect build directive');

    const task = bridge.resolveTask(userPrompt);
    assert.equal(task.kind, 'app_build');
    const projectDir = task.targetDir;
    const projectDirAbs = path.resolve(process.cwd(), projectDir);
    await fs.rm(projectDirAbs, { recursive: true, force: true });
    console.log(`Step 2: Task resolved -> Kind: ${task.kind}, Target: ${task.targetDir}`);

    const goal = bridge.createGoal(task, { author: 'Owner', isAdmin: true });
    console.log(`Step 3: Goal generated -> ID: ${goal.id}, Priority: ${goal.priority}`);

    // 3. Execute autonomously through SomaAgenticExecutor's REAL execute(goal) ReAct loop
    console.log('Step 4: Executing real autonomous tool operations via executor.execute(goal)...');

    const pongHtml = `<!DOCTYPE html>
<html>
<head><title>SOMA Pong</title><style>canvas { background: #111; }</style></head>
<body>
<h1>SOMA Pong</h1>
<canvas id="gameCanvas" width="600" height="400"></canvas>
<script src="game.js"></script>
</body>
</html>`;

    const pongJs = `// SOMA Canvas Pong Game
const canvas = document.getElementById('gameCanvas');
const ctx = canvas.getContext('2d');
let ballX = 300, ballY = 200, dx = 4, dy = 4;
function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#00ffcc';
    ctx.beginPath();
    ctx.arc(ballX, ballY, 8, 0, Math.PI * 2);
    ctx.fill();
    ballX += dx; ballY += dy;
    if (ballX < 0 || ballX > canvas.width) dx = -dx;
    if (ballY < 0 || ballY > canvas.height) dy = -dy;
    requestAnimationFrame(draw);
}
draw();`;

    // Mock direct API reasoning stream to drive the ReAct cycle through real _dispatchTool
    let stepCount = 0;
    executor._callDirectAPI = async (systemPrompt, userPrompt) => {
        stepCount++;
        if (stepCount === 1) {
            return {
                text: `THINK: Scaffolding HTML5 Canvas pong game structure.\nTOOL: write_file\nARGS: ${JSON.stringify({ path: `${projectDir}/index.html`, content: pongHtml })}`,
                provider: 'deepseek'
            };
        }
        if (stepCount === 2) {
            return {
                text: `THINK: Implementing game loop in game.js.\nTOOL: write_file\nARGS: ${JSON.stringify({ path: `${projectDir}/game.js`, content: pongJs })}`,
                provider: 'deepseek'
            };
        }
        if (stepCount === 3) {
            return {
                text: `THINK: Launching preview server to verify live application delivery.\nTOOL: launch_project_server\nARGS: ${JSON.stringify({ projectDir })}`,
                provider: 'deepseek'
            };
        }
        if (stepCount === 4) {
            return {
                text: `THINK: Inspecting created index.html before final completion.\nTOOL: read_file\nARGS: ${JSON.stringify({ path: `${projectDir}/index.html` })}`,
                provider: 'deepseek'
            };
        }
        return {
            text: `DONE: yes\nRESULT: Pong game scaffolded successfully in ${projectDir} with index.html, game.js, and live preview server.\nFALSIFICATION_TEST: file ${projectDir}/index.html exists and game.js exists and preview server responds\nTEST_RESULT: true`,
            provider: 'deepseek'
        };
    };

    // Real ReAct loop execution
    const executionResult = await executor.execute(goal, { interactive: true });
    console.log(`Execution finished with state: ${executionResult.state || (executionResult.done ? 'completed' : 'in_progress')}`);
    assert.equal(executionResult.done, true, `Executor should complete goal without scope errors. Errors: ${JSON.stringify(executionResult.errors)}`);
    assert.ok(executionResult.toolsUsed.includes('write_file'), 'Tools used should include write_file');
    assert.ok(executionResult.toolsUsed.includes('launch_project_server'), 'Tools used should include launch_project_server');

    // 4. Verify physical disk files
    console.log('Step 5: Physical disk verification...');
    const htmlOnDisk = await fs.readFile(path.join(projectDirAbs, 'index.html'), 'utf8');
    const jsOnDisk = await fs.readFile(path.join(projectDirAbs, 'game.js'), 'utf8');
    assert.equal(htmlOnDisk, pongHtml);
    assert.equal(jsOnDisk, pongJs);
    console.log('✅ Physical disk files verified on disk!');

    // 5. Verify live preview server booted by launch_project_server during the loop
    console.log('Step 6: Verifying live preview server status...');
    const serverStatus = projectServerManager.getStatus(projectDir);
    assert.ok(serverStatus && serverStatus.running, 'Preview server must be running');
    console.log(`✅ Live project preview running at: ${serverStatus.url}`);

    // Verify HTTP live delivery
    const httpRes = await fetchHttp(`${serverStatus.url}/index.html`);
    assert.equal(httpRes.status, 200);
    assert.ok(httpRes.body.includes('SOMA Pong'));

    const jsHttpRes = await fetchHttp(`${serverStatus.url}/game.js`);
    assert.equal(jsHttpRes.status, 200);
    assert.ok(jsHttpRes.body.includes('ballX'));
    console.log('✅ HTTP endpoints verified live!');

    // Cleanup server and test files
    await projectServerManager.stopServer(serverStatus.port);
    await fs.rm(projectDirAbs, { recursive: true, force: true });

    console.log('\n🎉 END-TO-END AUTONOMOUS AGENTIC EXECUTION FULLY VERIFIED!');
}

runE2ETest().catch(err => {
    console.error('❌ E2E Test failed:', err);
    process.exit(1);
});
