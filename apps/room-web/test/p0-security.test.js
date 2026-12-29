import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRoomServer } from '../dist/src/server.js';

test('proxy rejects foreign origin and fixed token wins over client authorization', async () => {
  let seen;
  const upstream = http.createServer((req, res) => { seen = req.headers.authorization; res.writeHead(200, {'content-type':'application/json'}); res.end('{}'); });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;
  const app = createRoomServer({port:0, controlCoreUrl:`http://127.0.0.1:${port}`, controlCoreToken:'server-token', allowedOrigins:['http://127.0.0.1:14100']});
  const addr = await app.start();
  const denied = await fetch(`http://127.0.0.1:${addr.port}/api/proxy/health`, {headers:{origin:'http://evil.test', authorization:'Bearer spoof'}});
  assert.equal(denied.status, 403);
  const ok = await fetch(`http://127.0.0.1:${addr.port}/api/proxy/health`, {headers:{authorization:'Bearer spoof'}});
  assert.equal(ok.status, 200); assert.equal(seen, 'Bearer server-token');
  await app.stop(); await new Promise((resolve) => upstream.close(resolve));
});

test('unauthenticated websocket upgrade is rejected before upstream connection', async () => {
  const upstream = http.createServer(); let connections = 0; upstream.on('connection', () => connections++);
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;
  const app = createRoomServer({port:0, controlCoreUrl:`http://127.0.0.1:${port}`, allowedOrigins:['http://127.0.0.1:14100']}); const addr=await app.start();
  const status = await new Promise((resolve) => { const s=net.connect(addr.port,'127.0.0.1',()=>s.write(`GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)); let d=''; s.on('data',b=>d+=b); s.on('close',()=>resolve(Number(d.split(' ')[1]))); });
  assert.equal(status,401); assert.equal(connections,0); await app.stop(); await new Promise((resolve) => upstream.close(resolve));
});

test('multi-user proxy passes each member authorization independently', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => { seen.push(req.headers.authorization); res.writeHead(200, {'content-type':'application/json'}); res.end('{}'); });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const app = createRoomServer({port:0, controlCoreUrl:`http://127.0.0.1:${upstream.address().port}`, allowedOrigins:['http://127.0.0.1:14100']});
  const addr = await app.start();
  for (const token of ['member-a-token', 'member-b-token']) {
    const response = await fetch(`http://127.0.0.1:${addr.port}/api/proxy/health`, {headers:{authorization:`Bearer ${token}`}});
    assert.equal(response.status, 200);
  }
  assert.deepEqual(seen, ['Bearer member-a-token', 'Bearer member-b-token']);
  await app.stop(); await new Promise((resolve) => upstream.close(resolve));
});
