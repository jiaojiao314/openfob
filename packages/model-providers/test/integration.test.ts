import test from 'node:test';
import assert from 'node:assert/strict';
import { OfflineMockLLMAdapter } from '../src/index.js';

test('Discuss-then-Approve synthesis is guarded and typed', async () => {
  const adapter = new OfflineMockLLMAdapter();
  const observation = { kind:'page_observation_data_only' as const, frameId:7, pageUrl:null, pageTitle:null, nodes:[{ref:'e1',role:'textbox',name:'Title',value:''}] };
  const cards = await adapter.synthesizeProposal({roomSessionId:'rs-test',epoch:3,observation,turns:[{speakerId:'m1',role:'participant',text:'fill e1 to Hello',timestampMs:1},{speakerId:'m1',role:'participant',text:'delete e1',timestampMs:2}]});
  assert.equal(cards[0].status,'proposed');
  assert.equal(cards[0].intent?.targetRef,'e1');
  assert.equal(cards[1].status,'blocked');
  assert.equal(cards[1].risk,'L2');
});
