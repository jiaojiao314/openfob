import { mkdtemp, mkdir, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDemoServer } from '../apps/demo-app/dist/src/server.js';
import { ControlPlaneServer } from '../packages/control-core/dist/src/server.js';
import { HostDaemon, HostDaemonControlBridge } from '../packages/host-daemon/dist/src/index.js';
import { createRoomServer } from '../apps/room-web/dist/src/server.js';

export interface LanDevRoomOptions { host?: string; roomPort?: number; controlPort?: number; demoPort?: number; headless?: boolean; logFile?: string; smokeExit?: boolean; }
export interface LanDevRoomHandle { room: ReturnType<typeof createRoomServer>; control: ControlPlaneServer; demo: Awaited<ReturnType<typeof startDemoServer>>; daemon: HostDaemon; bridge: HostDaemonControlBridge; roomId: string; roomSessionId: string; epoch: number; pairingCode: string; ownerSessionToken: string; inviteToken: string; close(): Promise<void>; }

async function eventLog(path: string, event: Record<string, unknown>): Promise<void> { await appendFile(path, JSON.stringify({at:new Date().toISOString(),...event})+'\n'); }
export async function startLanDevRoom(options: LanDevRoomOptions = {}): Promise<LanDevRoomHandle> {
  const host=options.host ?? process.env.HOST ?? '127.0.0.1';
  const dir=await mkdtemp(join(tmpdir(),'openfob-lan-room-'));
  const logFile=options.logFile ?? join(dir,'lan-dev-room.jsonl'); await mkdir(join(logFile,'..'),{recursive:true});
  const demo=await startDemoServer({host:'127.0.0.1',port:options.demoPort ?? 14102});
  const control=new ControlPlaneServer({host:'127.0.0.1',port:options.controlPort ?? 14101,dbPath:join(dir,'control.sqlite')}); await control.start();
  const post=async(path:string,data:unknown)=>{const r=await fetch(control.baseUrl+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});if(!r.ok)throw new Error(`${r.status} ${await r.text()}`);return await r.json() as any;};
  const pairing=await post('/api/pairing/code',{daemonId:'lan-dev-room-daemon'}); const paired=await post('/api/pairing/complete',{code:pairing.code,ownerNickname:'Owner'});
  const daemon=new HostDaemon({dbPath:join(dir,'daemon.sqlite'),roomSessionId:paired.roomSessionId,initialEpoch:paired.epoch,workspaceUrl:demo.url,allowedDomains:['127.0.0.1','localhost'],headless:options.headless ?? true}); await daemon.start();
  const bridge=new HostDaemonControlBridge({daemon,wsUrl:control.wsUrl,daemonId:paired.deviceCredential.daemonId,roomId:paired.room.roomId,deviceCredentialToken:paired.deviceCredential.credentialToken}); await bridge.connect();
  const allowedOrigins=[`http://${host}:${options.roomPort ?? 14100}`,'http://127.0.0.1:'+String(options.roomPort ?? 14100),'http://localhost:'+String(options.roomPort ?? 14100)];
  const room=createRoomServer({host,port:options.roomPort ?? 14100,controlCoreUrl:control.baseUrl,controlCoreToken:paired.ownerSessionToken,allowedOrigins}); const roomAddr=await room.start(); if ((options.roomPort ?? 14100)===0) { allowedOrigins.push(`http://${host}:${roomAddr.port}`,`http://127.0.0.1:${roomAddr.port}`,`http://localhost:${roomAddr.port}`); }
  await eventLog(logFile,{type:'stack.started',roomId:paired.room.roomId,roomSessionId:paired.roomSessionId,epoch:paired.epoch});
  const close=async()=>{await eventLog(logFile,{type:'stack.stopping'});await bridge.disconnect();await daemon.shutdown();await room.stop();await control.close();await demo.close();await rm(dir,{recursive:true,force:true});};
  return {room,control,demo,daemon,bridge,roomId:paired.room.roomId,roomSessionId:paired.roomSessionId,epoch:paired.epoch,pairingCode:pairing.code,ownerSessionToken:paired.ownerSessionToken,inviteToken:paired.inviteToken,close};
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg=(name:string, fallback?:string)=>{const i=process.argv.indexOf(name);return i>=0?process.argv[i+1]:fallback;};
  const opts:LanDevRoomOptions={host:arg('--host',process.env.HOST||'127.0.0.1'),roomPort:Number(arg('--room-port','14100')),controlPort:Number(arg('--control-port','14101')),demoPort:Number(arg('--demo-port','14102')),headless:arg('--headless','true')!=='false',logFile:arg('--log-file'),smokeExit:process.argv.includes('--smoke-exit')};
  const app=await startLanDevRoom(opts); const addr=app.room.server.address() as {port:number};
  console.log(JSON.stringify({roomUrl:`http://${opts.host}:${addr.port}`,roomId:app.roomId,roomSessionId:app.roomSessionId,epoch:app.epoch,pairingCode:app.pairingCode,ownerSessionToken:app.ownerSessionToken,inviteToken:app.inviteToken,logFile:opts.logFile,stepResultTimeoutMs:4000,heartbeatTimeoutMs:3000}));
  if(opts.smokeExit){await fetch(`http://127.0.0.1:${addr.port}/api/proxy/health`);await app.close();process.exit(0);}
  const stop=()=>{void app.close().then(()=>process.exit(0));};process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
