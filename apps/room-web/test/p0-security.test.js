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

test('live config and owner-only demo rollback', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { ControlPlaneServer } = await import('../../../packages/control-core/dist/src/server.js');
  const { startDemoServer } = await import('../../../apps/demo-app/dist/src/server.js');
  const dir = await mkdtemp(join(tmpdir(), 'openfob-live-config-'));
  const core = new ControlPlaneServer({ dbPath: join(dir, 'control.sqlite'), port: 0 }); await core.start();
  const codeRes = await fetch(`${core.baseUrl}/api/pairing/code`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({daemonId:'config-test'})}); const code = await codeRes.json();
  const pairRes = await fetch(`${core.baseUrl}/api/pairing/complete`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:code.code,ownerNickname:'Owner'})}); const pair = await pairRes.json();
  const guestRes = await fetch(`${core.baseUrl}/api/rooms/join`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({inviteToken:pair.inviteToken,nickname:'Guest'})}); const guest = await guestRes.json();
  const demo = await startDemoServer({host:'127.0.0.1',port:0});
  const app = createRoomServer({port:0,controlCoreUrl:core.baseUrl,liveRoom:{roomId:pair.room.roomId,roomSessionId:pair.roomSessionId,inviteToken:pair.inviteToken,demoAppUrl:demo.url,ownerToken:pair.ownerSessionToken}}); const addr = await app.start();
  const config = await (await fetch(`http://127.0.0.1:${addr.port}/api/config`)).json(); assert.equal(config.mode,'live'); assert.equal(config.roomId,pair.room.roomId); assert.equal(config.inviteToken,pair.inviteToken); assert.equal('ownerToken' in config,false);
  assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/demo/rollback`,{method:'POST'})).status,401);
  assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/demo/rollback`,{method:'POST',headers:{authorization:`Bearer ${guest.sessionToken}`}})).status,403);
  const ok = await fetch(`http://127.0.0.1:${addr.port}/api/demo/rollback`,{method:'POST',headers:{authorization:`Bearer ${pair.ownerSessionToken}`,'content-type':'application/json'},body:JSON.stringify({step:0})}); assert.equal(ok.status,200); assert.equal((await ok.json()).state.currentStep,0);
  await app.stop(); await demo.close(); await core.close(); await rm(dir,{recursive:true,force:true});
});
