import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

test('specialist warmup has a bounded residency', async t => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url === '/api/generate') {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const previous = process.env.SOMA_SPECIALIST_OLLAMA_ENDPOINT;
  process.env.SOMA_SPECIALIST_OLLAMA_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    if (previous === undefined) delete process.env.SOMA_SPECIALIST_OLLAMA_ENDPOINT;
    else process.env.SOMA_SPECIALIST_OLLAMA_ENDPOINT = previous;
  });
  const { ensureLocalSpecialistOllamaSidecar } = await import(`../core/LocalSpecialistOllamaSidecar.js?test=${Date.now()}`);
  await ensureLocalSpecialistOllamaSidecar();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].keep_alive, '5m');
});

