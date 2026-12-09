import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// /api/soma/execute-tool must not run a tool when the approval system is missing.
async function serve(t, system) {
    const createRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/soma', createRoutes(system));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/soma`;
    return (body) => fetch(`${base}/execute-tool`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(3000)
    });
}

function registry(calls) {
    return { execute: async (tool, args) => { calls.push({ tool, args }); return { ok: true }; } };
}

test('execute-tool refuses (503) and runs nothing when the approval system is missing', async t => {
    const calls = [];
    const post = await serve(t, { toolRegistry: registry(calls) });
    const res = await post({ tool: 'write_file', args: { path: 'x.txt', content: 'x' } });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).success, false);
    assert.equal(calls.length, 0);
});

test('execute-tool still runs a low-risk tool when the approval system is present', async t => {
    const calls = [];
    const approvalSystem = {
        classifyTool: () => ({ riskType: 'file_read', riskScore: 0.1 }),
        requestApproval: async () => assert.fail('low risk must not prompt')
    };
    const post = await serve(t, { toolRegistry: registry(calls), approvalSystem });
    const res = await post({ tool: 'read_file', args: { path: 'x.txt' } });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
});

test('execute-tool does not run a high-risk tool the human denied', async t => {
    const calls = [];
    const approvalSystem = {
        classifyTool: () => ({ riskType: 'file_write', riskScore: 0.9 }),
        requestApproval: async () => ({ approved: false, reason: 'user_decision' })
    };
    const post = await serve(t, { toolRegistry: registry(calls), approvalSystem });
    const res = await post({ tool: 'write_file', args: { path: 'x.txt', content: 'x' } });
    assert.match((await res.json()).output, /DENIED/);
    assert.equal(calls.length, 0);
});
