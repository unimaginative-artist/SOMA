import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// /api/soma/steve/chat must return shell commands the model proposed, never run them.
test('steve/chat returns model-proposed shell actions without running them', async t => {
    const marker = path.join(os.tmpdir(), `soma-steve-marker-${process.pid}-${Date.now()}.txt`);
    t.after(() => fs.rmSync(marker, { force: true }));
    const cmd = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"`;
    const steveArbiter = { processChat: async () => ({ response: 'ok', actions: [cmd, '', 42] }) };

    const createRoutes = (await import('../server/routes/somaRoutes.js')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/soma', createRoutes({ steveArbiter }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));

    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/soma/steve/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hello' }), signal: AbortSignal.timeout(5000)
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.proposedActions, [cmd]);
    assert.equal(body.actions.length, 1);
    assert.equal(body.actions[0].success, false);
    assert.equal(body.actions[0].proposed, true);
    assert.equal(fs.existsSync(marker), false, 'the proposed command must not have run');
});
