import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ControlPlaneServer} from '../../../packages/control-core/dist/src/server.js';
import {createRoomServer} from '../dist/src/server.js';

const post=async(url,path,body,token)=>{const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body??{})}); const d=await r.json(); assert.ok(r.ok,`${r.status} ${JSON.stringify(d)}`); return d;};

test('room-web Live Proxy Mode wires pairing, admission, grant, estop and proposals', async()=>{
 const dir=await mkdtemp(join(tmpdir(),'openfob-room-')); const core=new ControlPlaneServer({dbPath:join(dir,'control.sqlite'),port:0}); await core.start();
 const code=await post(core.baseUrl,'/api/pairing/code',{daemonId:'daemon-room'});
 const paired=await post(core.baseUrl,'/api/pairing/complete',{code:code.code,ownerNickname:'Owner'});
 const room=paired.room, owner=paired.ownerSessionToken;
 const guest=await post(core.baseUrl,'/api/rooms/join',{inviteToken:paired.inviteToken,nickname:'Guest'});
 const roomWeb=createRoomServer({port:0,controlCoreUrl:core.baseUrl,controlCoreToken:owner}); const addr=await roomWeb.start(); const base=`http://127.0.0.1:${addr.port}`;
 const state=await (await fetch(`${base}/api/proxy/api/rooms/${room.roomId}`,{headers:{authorization:`Bearer ${owner}`}})).json(); assert.equal(state.roomId,room.roomId);
 const admitted=await post(core.baseUrl,`/api/rooms/${room.roomId}/admit`,{roomSessionId:room.roomSessionId,targetMemberId:guest.member.memberId},owner); assert.ok(admitted.snapshot.epoch>room.epoch);
 const current=admitted.snapshot; const grant=await post(core.baseUrl,`/api/rooms/${room.roomId}/grant`,{roomSessionId:current.roomSessionId,targetMemberId:guest.member.memberId},owner); assert.equal(grant.snapshot.pendingGrantHolderMemberId,guest.member.memberId);
 const proposal=await post(core.baseUrl,`/api/rooms/${room.roomId}/proposals`,{roomSessionId:grant.snapshot.roomSessionId,items:[{track:'browser',intent:'set_text',target:'e1',value:'Hi',risk:'L1',sourceTurns:['t1']}]},owner); assert.equal(proposal.proposal.status,'draft');
 const stopped=await post(core.baseUrl,`/api/rooms/${room.roomId}/stop`,{roomSessionId:grant.snapshot.roomSessionId,reason:'voice'},owner); assert.equal(stopped.snapshot.stopAckReceived,false); assert.equal(stopped.snapshot.pendingStopId!==null,true);
 await roomWeb.stop(); await core.close(); await rm(dir,{recursive:true,force:true});
});
