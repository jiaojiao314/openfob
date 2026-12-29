import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { DomesticAsrClient } from '../../../packages/voice-asr/dist/src/index.js';
import { validateAlphaPlan } from '../../../packages/model-gateway/dist/src/alpha-planner.js';
import { ControlPlaneServer } from '../../../packages/control-core/dist/src/server.js';
import { createRoomServer } from '../dist/src/server.js';
import { createServer } from 'node:http';

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('Domestic ASR sends zh start, exact 16000-byte zero-padded frames, stop, and final', async () => {
  const wss = new WebSocketServer({ port: 0 });
  const port = await new Promise(resolve => wss.once('listening', () => resolve(wss.address().port)));
  const seen = { start: null, frames: [], stop: null };
  wss.on('connection', ws => ws.on('message', (data, binary) => {
    if (binary) seen.frames.push(Buffer.from(data));
    else { const m = JSON.parse(String(data)); if (m.type === 'start') { seen.start = m; ws.send(JSON.stringify({ type: 'started' })); } if (m.type === 'stop') { seen.stop = m; ws.send(JSON.stringify({ type: 'final', text: '测试完成' })); } }
  }));
  const pcm = Buffer.alloc(16001, 7);
  const out = await new DomesticAsrClient({ wsUrl: `ws://127.0.0.1:${port}/ws/asr` }).transcribe(pcm, 'conv-test');
  assert.equal(out.text, '测试完成'); assert.equal(out.sessionId, 'conv-test');
  assert.equal(seen.start.language, 'zh'); assert.equal(seen.start.sampleRate, 16000); assert.equal(seen.start.conversationId, 'conv-test'); assert.ok(seen.start.gatewaySession);
  assert.equal(seen.frames.length, 2); assert.equal(seen.frames[0].length, 16000); assert.equal(seen.frames[1].length, 16000); assert.equal(seen.frames[1][1], 0); assert.deepEqual(seen.stop, { type: 'stop' });
  await new Promise(r => wss.close(r));
});

test('Domestic ASR handles error and rejects audio over 60 seconds', async () => {
  const wss = new WebSocketServer({ port: 0 });
  const port = await new Promise(resolve => wss.once('listening', () => resolve(wss.address().port)));
  wss.on('connection', ws => ws.on('message', (data, binary) => { if (!binary && JSON.parse(String(data)).type === 'start') { ws.send(JSON.stringify({ type: 'started' })); ws.send(JSON.stringify({ type: 'error', message: '网关拒绝' })); } }));
  await assert.rejects(() => new DomesticAsrClient({ wsUrl: `ws://127.0.0.1:${port}` }).transcribe(Buffer.alloc(16000)), /网关拒绝/);
  await assert.rejects(() => new DomesticAsrClient({ wsUrl: `ws://127.0.0.1:${port}` }).transcribe(Buffer.alloc(1920001)), /超过60秒/);
  await new Promise(r => wss.close(r));
});

test('Planner validation accepts safe JSON and forces L2 safety rules', () => {
  const browser = validateAlphaPlan({ summaryZh: '打开页面', riskLevel: 'L1', tool: 'navigate', args: { url: 'https://example.com' } }, 'browser');
  assert.equal(browser.riskLevel, 'L1');
  const desktop = validateAlphaPlan({ summaryZh: '追加文字', riskLevel: 'L1', tool: 'append_text', args: { text: '你好' } }, 'desktop');
  assert.equal(desktop.tool, 'append_text');
  assert.throws(() => validateAlphaPlan({ summaryZh: '执行脚本', riskLevel: 'L1', tool: 'eval', args: {} }, 'browser'), /not allowed/);
  assert.equal(validateAlphaPlan({ summaryZh: '删除文件', riskLevel: 'L1', tool: 'noop', args: {} }, 'desktop').riskLevel, 'L2');
  assert.equal(validateAlphaPlan({ summaryZh: '导航文件', riskLevel: 'L1', tool: 'navigate', args: { url: 'file:///tmp/x' } }, 'browser').riskLevel, 'L2');
});

test('Alpha API enforces ControlPlane RBAC, proposal epochs, E-STOP, and resume', async () => {
  const ai = createServer((req, res) => { let body = ''; req.on('data', c => body += c); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summaryZh: '安全观察', riskLevel: 'L1', tool: 'noop', args: {} }) } }] })); }); });
  await new Promise(r => ai.listen(0, '127.0.0.1', r));
  const control = new ControlPlaneServer({ host: '127.0.0.1', port: 0, dbPath: `/tmp/openfob-alpha-${Date.now()}.sqlite` }); await control.start();
  const post = async (path, data, token) => { const r = await fetch(control.baseUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(data) }); return { status: r.status, body: await r.json() }; };
  const pairing = await post('/api/pairing/code', { daemonId: 'alpha-test' }); const paired = await post('/api/pairing/complete', { code: pairing.body.code, ownerNickname: 'Owner' });
  process.env.OPENFOB_AI_BASE_URL = `http://127.0.0.1:${ai.address().port}`; process.env.OPENFOB_AI_API_KEY = 'test-key';
  const room = createRoomServer({ port: 0, controlCoreUrl: control.baseUrl, liveRoom: { roomId: paired.body.room.roomId, roomSessionId: paired.body.room.roomSessionId, inviteToken: paired.body.inviteToken, ownerToken: paired.body.ownerSessionToken, demoAppUrl: `http://127.0.0.1:${ai.address().port}` } }); const addr = await room.start(); const base = `http://127.0.0.1:${addr.port}`;
  const alpha = async (path, token, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body || {}) }); return { status: r.status, body: await r.json() }; };
  assert.equal((await alpha('/api/alpha/state')).status, 401); assert.equal((await alpha('/api/alpha/target', 'bad', { executorMode: 'desktop' })).status, 401);
  const guest = await post('/api/rooms/join', { inviteToken: paired.body.inviteToken, nickname: 'Guest' });
  assert.equal((await alpha('/api/alpha/target', guest.body.sessionToken, { executorMode: 'desktop' })).status, 403);
  await post('/api/rooms/${paired.body.room.roomId}/admit'.replace('${paired.body.room.roomId}', paired.body.room.roomId), { roomSessionId: paired.body.room.roomSessionId, targetMemberId: guest.body.member.memberId }, paired.body.ownerSessionToken);
  assert.equal((await alpha('/api/alpha/command', guest.body.sessionToken, { mode: 'directed', utterance: '观察页面' })).status, 403);
  const proposed = await alpha('/api/alpha/command', paired.body.ownerSessionToken, { mode: 'discuss', utterance: '观察页面' }); assert.equal(proposed.status, 200); assert.equal(proposed.body.outcome, 'proposed');
  const stop = await post(`/api/rooms/${paired.body.room.roomId}/stop`, { roomSessionId: paired.body.room.roomSessionId }, paired.body.ownerSessionToken); assert.equal(stop.status, 200);
  const stale = await alpha(`/api/alpha/proposals/${proposed.body.proposal.proposalId}/decide`, paired.body.ownerSessionToken, { decision: 'approve' }); assert.equal(stale.status, 409); assert.match(stale.body.message, /代次/);
  const blocked = await alpha('/api/alpha/command', paired.body.ownerSessionToken, { mode: 'directed', utterance: '观察页面' }); assert.equal(blocked.status, 409);
  const resumed = await post(`/api/rooms/${paired.body.room.roomId}/resume`, { roomSessionId: stop.body.snapshot.roomSessionId }, paired.body.ownerSessionToken); assert.equal(resumed.status, 200);
  const ready = await alpha('/api/alpha/command', paired.body.ownerSessionToken, { mode: 'directed', utterance: '观察页面' }); assert.equal(ready.status, 200);
  await room.stop(); await control.close(); await new Promise(r => ai.close(r)); delete process.env.OPENFOB_AI_BASE_URL; delete process.env.OPENFOB_AI_API_KEY;
});
