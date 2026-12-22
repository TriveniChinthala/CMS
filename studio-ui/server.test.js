import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from './server.js';

const token = 'test-service-token-configured-only-on-express';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return 'http://127.0.0.1:' + server.address().port;
}

test('proxies only Studio routes and attaches the service credential on the server', async (t) => {
  const requests = [];
  const apiUrl = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push([req.url, req.headers.authorization, req.headers['idempotency-key'], Buffer.concat(chunks).toString()]);
    res.writeHead(req.url === '/v1/jobs' ? 202 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }));
  const studio = await listen(t, createServer(createApp({ apiUrl, token })));

  const page = await fetch(studio);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Workflow builder/);
  const script = await fetch(studio + '/studio.js');
  assert.ok(!(await script.text()).includes(token));

  const tools = await fetch(studio + '/api/tools', { headers: { Authorization: 'Bearer browser-token' } });
  assert.equal(tools.headers.get('cache-control'), 'no-store');
  assert.equal(tools.status, 200);

  const body = '{"workflow_id":"demo","workflow_version":1,"inputs":{}}';
  const reply = await fetch(studio + '/api/jobs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'studio-run' }, body,
  });
  assert.equal(reply.status, 202);
  assert.deepEqual(requests, [
    ['/v1/workflows/tools', 'Bearer ' + token, undefined, ''],
    ['/v1/jobs', 'Bearer ' + token, 'studio-run', body],
  ]);

  assert.equal((await fetch(studio + '/api/tools', { headers: { Origin: 'https://elsewhere.test' } })).status, 403);
  assert.equal((await fetch(studio + '/api/jobs', { method: 'POST' })).status, 400);
  assert.equal((await fetch(studio + '/api/jobs/invalid-id/result')).status, 400);
  assert.equal((await fetch(studio + '/api/unregistered')).status, 404);
  assert.equal(requests.length, 2);
});
