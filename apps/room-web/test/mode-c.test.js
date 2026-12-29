import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAlphaPlan } from '@openfob/model-gateway';
import { createRoomServer } from '../dist/src/server.js';

test('Mode C vision coordinates are strictly bounded', () => {
  assert.throws(() => validateAlphaPlan({summaryZh:'点击',riskLevel:'L1',tool:'vision_click',args:{normX:.019,normY:.5}},'vision'), /coordinate/);
  assert.throws(() => validateAlphaPlan({summaryZh:'点击',riskLevel:'L1',tool:'vision_click',args:{normX:.5,normY:.981}},'vision'), /coordinate/);
  assert.equal(validateAlphaPlan({summaryZh:'点击',riskLevel:'L1',tool:'vision_click',args:{normX:.5,normY:.5}},'vision').riskLevel,'L1');
});
test('Mode C dangerous hotkeys and low confidence require L2', () => {
  assert.equal(validateAlphaPlan({summaryZh:'退出',riskLevel:'L1',tool:'vision_hotkey',args:{key:'Q',modifiers:['CMD']}},'vision').riskLevel,'L2');
  assert.equal(validateAlphaPlan({summaryZh:'点击',riskLevel:'L1',confidence:.59,tool:'vision_click',args:{normX:.5,normY:.5}},'vision').riskLevel,'L2');
});
test('Mode C vision frame requires member Bearer authentication', async () => {
  const room=createRoomServer({port:0}); const addr=await room.start(); const url=`http://127.0.0.1:${addr.port}/api/alpha/vision-frame`;
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url,{headers:{authorization:'Bearer guest-u'}})).status,403);
  await room.stop();
});
test('Mode C E-STOP invalidates pending vision proposals', async () => {
  const room=createRoomServer({port:0}); const addr=await room.start(); const base=`http://127.0.0.1:${addr.port}`;
  await fetch(base+'/api/estop',{method:'POST'});
  const state=await (await fetch(base+'/api/alpha/state',{headers:{authorization:'Bearer owner'}})).json();
  assert.equal(state.caller.paused,true);
  assert.equal(state.pendingProposals.every(p=>p.status==='invalidated'),true);
  await room.stop();
});
