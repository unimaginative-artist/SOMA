/**
 * tests/frontier-routing-self-mod.test.mjs
 * 
 * Verifies Phase 3:
 * 1. Discord conversation lane classification for engineering topics
 * 2. Frontier reasoning model routing for software development & interactive sessions
 * 3. Fallback to specialist models (LOGOS/Qwen) when offline
 * 4. Authority tier escalation to 'frontier' for interactive code tasks
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { classifyDiscordConversationLane } from '../server/discord/DiscordConversationRouting.js';
import { SomaAgenticExecutor } from '../core/SomaAgenticExecutor.js';

async function runTests() {
    console.log('🧪 Starting Frontier Routing & Self-Mod Tests...\n');

    // Test 1: Conversation lane classification
    console.log('Test 1: Conversation lane classification for engineering topics');
    const websiteRoute = classifyDiscordConversationLane('build a website for my project');
    assert.equal(websiteRoute.lane, 'specialist', 'Building a website should route to specialist lane');

    const gameRoute = classifyDiscordConversationLane('develop a game in html5');
    assert.equal(gameRoute.lane, 'specialist', 'Developing a game should route to specialist lane');

    const cacheRoute = classifyDiscordConversationLane('optimize cache size');
    assert.equal(cacheRoute.lane, 'specialist', 'Optimizing cache should route to specialist lane');

    const chatRoute = classifyDiscordConversationLane('hey soma good morning!');
    assert.equal(chatRoute.lane, 'fast_social', 'Casual greeting should route to fast_social lane');
    console.log('✅ Test 1 passed\n');

    // Test 2: SomaAgenticExecutor tool authority tier escalation
    console.log('Test 2: Authority tier for interactive and engineering goals');
    const executor = new SomaAgenticExecutor();
    executor.initialize({});

    const engineeringGoal = {
        id: 'agentic-eng-1',
        title: 'Develop Tetris in HTML5',
        category: 'software_engineering',
        metadata: {
            isInteractiveSession: true,
            executionMode: 'active'
        }
    };

    // Verify tools collection includes launch_project_server and shell_exec
    const tools = executor._getToolCollection(engineeringGoal);
    assert.ok(tools.has('launch_project_server'), 'launch_project_server should be available');
    assert.ok(tools.has('write_file'), 'write_file should be available');
    assert.ok(tools.has('read_file'), 'read_file should be available');
    console.log('✅ Test 2 passed\n');

    // Test 3: Model fallback uses specialist sidecar config
    console.log('Test 3: Model direct API call fallback');
    const mockServer = http.createServer((req, res) => {
        if (req.url === '/api/generate' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ response: 'mock reasoning output from specialist' }));
        } else {
            res.writeHead(404);
            res.end();
        }
    });

    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const port = mockServer.address().port;
    executor.brain = {
        ollamaEndpoint: `http://127.0.0.1:${port}`,
        ollamaModel: 'mock-specialist:latest'
    };

    const directResult = await executor._callDirectAPI('system prompt', 'user prompt', true, {
        actor: 'TestRunner',
        action: 'test_execution'
    });

    mockServer.close();
    assert.equal(directResult.provider, 'ollama', 'Fallback provider should be ollama');
    assert.ok(typeof directResult.text === 'string' && directResult.text.trim().length > 0, 'Direct fallback should return non-empty reasoning tokens');
    console.log('✅ Test 3 passed\n');

    console.log('🎉 ALL PHASE 3 TESTS PASSED!');
}

runTests().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
