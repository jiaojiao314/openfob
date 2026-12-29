import { mkdtemp, mkdir, appendFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile as readFileBuffer } from 'node:fs/promises';
import type { startDemoServer as StartDemoServer } from '../apps/demo-app/dist/src/server.js';
import type { ControlPlaneServer as ControlPlaneServerType } from '../packages/control-core/dist/src/server.js';
import type { HostDaemon as HostDaemonType, HostDaemonControlBridge as HostDaemonControlBridgeType } from '../packages/host-daemon/dist/src/index.js';
import type { createRoomServer as CreateRoomServer } from '../apps/room-web/dist/src/server.js';
import type { AlphaExecutor } from '../apps/room-web/dist/src/alpha-controller.js';
const { startDemoServer } = await import(new URL('../../apps/demo-app/dist/src/server.js', import.meta.url).href) as { startDemoServer: typeof StartDemoServer };
const { ControlPlaneServer } = await import(new URL('../../packages/control-core/dist/src/server.js', import.meta.url).href) as { ControlPlaneServer: typeof ControlPlaneServerType };
const { HostDaemon, HostDaemonControlBridge } = await import(new URL('../../packages/host-daemon/dist/src/index.js', import.meta.url).href) as { HostDaemon: typeof HostDaemonType; HostDaemonControlBridge: typeof HostDaemonControlBridgeType };
const { createRoomServer } = await import(new URL('../../apps/room-web/dist/src/server.js', import.meta.url).href) as { createRoomServer: typeof CreateRoomServer };

export interface LanDevRoomOptions { host?: string; roomPort?: number; controlPort?: number; demoPort?: number; headless?: boolean; logFile?: string; smokeExit?: boolean; tlsCert?: string; tlsKey?: string; livekitUrl?: string; livekitApiKey?: string; livekitApiSecret?: string; asrUrl?: string; }
export interface LanDevRoomHandle { room: ReturnType<typeof createRoomServer>; control: InstanceType<typeof ControlPlaneServer>; demo: Awaited<ReturnType<typeof startDemoServer>>; daemon: InstanceType<typeof HostDaemon>; bridge: InstanceType<typeof HostDaemonControlBridge>; roomId: string; roomSessionId: string; epoch: number; pairingCode: string; ownerSessionToken: string; inviteToken: string; logFile: string; close(): Promise<void>; }

async function eventLog(path: string, event: Record<string, unknown>): Promise<void> { await appendFile(path, JSON.stringify({at:new Date().toISOString(),...event})+'\n'); }
export async function startLanDevRoom(options: LanDevRoomOptions = {}): Promise<LanDevRoomHandle> {
  const host=options.host ?? process.env.HOST ?? '127.0.0.1';
  const dir=await mkdtemp(join(tmpdir(),'openfob-lan-room-'));
  const logFile=options.logFile ?? join(dir,'lan-dev-room.jsonl'); await mkdir(join(logFile,'..'),{recursive:true});
  const demo=await startDemoServer({host:'127.0.0.1',port:options.demoPort ?? 14102});
  const control=new ControlPlaneServer({host:'127.0.0.1',port:options.controlPort ?? 14101,dbPath:join(dir,'control.sqlite'),livekitUrl:options.livekitUrl,livekitApiKey:options.livekitUrl ? (options.livekitApiKey ?? 'devkey') : options.livekitApiKey,livekitApiSecret:options.livekitUrl ? (options.livekitApiSecret ?? 'secret') : options.livekitApiSecret}); await control.start();
  const post=async(path:string,data:unknown)=>{const r=await fetch(control.baseUrl+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});if(!r.ok)throw new Error(`${r.status} ${await r.text()}`);return await r.json() as any;};
  const pairing=await post('/api/pairing/code',{daemonId:'lan-dev-room-daemon'}); const paired=await post('/api/pairing/complete',{code:pairing.code,ownerNickname:'Owner'});
  const daemon=new HostDaemon({dbPath:join(dir,'daemon.sqlite'),roomSessionId:paired.roomSessionId,initialEpoch:paired.epoch,workspaceUrl:demo.url,allowedDomains:['127.0.0.1','localhost'],headless:options.headless ?? true}); await daemon.start();
  const bridge=new HostDaemonControlBridge({daemon,wsUrl:control.wsUrl,daemonId:paired.deviceCredential.daemonId,roomId:paired.room.roomId,deviceCredentialToken:paired.deviceCredential.credentialToken}); await bridge.connect();
  const secure=Boolean(options.tlsCert && options.tlsKey); const scheme=secure ? 'https' : 'http';
  const allowedOrigins=[`${scheme}://${host}:${options.roomPort ?? 14100}`,`${scheme}://127.0.0.1:${options.roomPort ?? 14100}`,`${scheme}://localhost:${options.roomPort ?? 14100}`];
  const room=createRoomServer({host,port:options.roomPort ?? 14100,controlCoreUrl:control.baseUrl,allowedOrigins,livekitUrl:options.livekitUrl,asrUrl:options.asrUrl,tls:secure ? {cert:await readFileBuffer(options.tlsCert!),key:await readFileBuffer(options.tlsKey!)} : undefined,liveRoom:{roomId:paired.room.roomId,roomSessionId:paired.roomSessionId,inviteToken:paired.inviteToken,pairingCode:pairing.code,demoAppUrl:demo.url,ownerToken:paired.ownerSessionToken}}); const roomAddr=await room.start(); if ((options.roomPort ?? 14100)===0) { allowedOrigins.push(`${scheme}://${host}:${roomAddr.port}`,`${scheme}://127.0.0.1:${roomAddr.port}`,`${scheme}://localhost:${roomAddr.port}`); }
  await eventLog(logFile,{type:'stack.started',roomId:paired.room.roomId,roomSessionId:paired.roomSessionId,epoch:paired.epoch});
  const close=async()=>{await eventLog(logFile,{type:'stack.stopping'});await bridge.disconnect();await daemon.shutdown();await room.stop();await control.close();await demo.close();await rm(dir,{recursive:true,force:true});};
  return {room,control,demo,daemon,bridge,logFile,roomId:paired.room.roomId,roomSessionId:paired.roomSessionId,epoch:paired.epoch,pairingCode:pairing.code,ownerSessionToken:paired.ownerSessionToken,inviteToken:paired.inviteToken,close};
}


async function runSmoke(app: LanDevRoomHandle, logFile: string): Promise<Record<string, unknown>> {
  const addr = app.room.server.address() as { port: number };
  const secure = typeof (app.room.server as any).setSecureContext === 'function';
  if (secure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const proxy = `${secure ? 'https' : 'http'}://127.0.0.1:${addr.port}/api/proxy`;
  const json = async (url: string, init: RequestInit = {}) => {
    const response = await fetch(url, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${app.ownerSessionToken}`, ...(init.headers ?? {}) } });
    const data = await response.json() as any;
    if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(data)}`);
    return data;
  };
  const roomBefore = await json(`${proxy}/api/rooms/${app.roomId}`);
  const guest = await json(`${app.control.baseUrl}/api/rooms/join`, { method: 'POST', body: JSON.stringify({ inviteToken: app.inviteToken, nickname: 'Smoke Guest' }) });
  const admitted = await json(`${proxy}/api/rooms/${app.roomId}/admit`, { method: 'POST', body: JSON.stringify({ roomSessionId: roomBefore.roomSessionId, targetMemberId: guest.member.memberId }) });
  const epoch = admitted.snapshot.epoch;
  const designated = await json(`${proxy}/api/rooms/${app.roomId}/host/designate`, { method: 'POST', body: JSON.stringify({ roomSessionId: admitted.snapshot.roomSessionId, targetMemberId: guest.member.memberId }) });
  let readySnapshot = designated.snapshot; for (let i = 0; i < 50 && (readySnapshot.stopAckReceived === false || readySnapshot.reobservedAfterStop === false); i++) { await new Promise((resolve) => setTimeout(resolve, 100)); readySnapshot = await json(`${proxy}/api/rooms/${app.roomId}`); }
  const granted = await json(`${app.control.baseUrl}/api/rooms/${app.roomId}/grant`, { method: 'POST', headers: { authorization: `Bearer ${guest.sessionToken}` }, body: JSON.stringify({ roomSessionId: readySnapshot.roomSessionId, targetMemberId: roomBefore.ownerMemberId }) });
  let commandReady = granted.snapshot; for (let i = 0; i < 50 && (commandReady.stopAckReceived === false || commandReady.reobservedAfterStop === false || commandReady.taskState === 'stopping'); i++) { await new Promise((resolve) => setTimeout(resolve, 100)); commandReady = await json(`${proxy}/api/rooms/${app.roomId}`); }
  const commandEpoch = commandReady.epoch;
  const stepId = `lan-smoke-${Date.now()}`;
  const command = await json(`${proxy}/api/rooms/${app.roomId}/command`, { method: 'POST', body: JSON.stringify({ turnId: `turn-${stepId}`, roomSessionId: granted.snapshot.roomSessionId, startedEpoch: commandEpoch, epoch: commandEpoch, mode: 'directed', text: '把主标题改成周末公开课', stepId, runId: `run-${stepId}`, stepResultTimeoutMs: 4000 }) });
  const readback = command.stepResult?.after?.value;
  if (readback !== '周末公开课' || command.stepResult?.readbackVerified !== true) throw new Error(`browser DOM readback failed: ${String(readback)}; command=${JSON.stringify(command)}`);
  const chromePid = app.daemon.browserHost.pid;
  const stop = await json(`${proxy}/api/rooms/${app.roomId}/stop`, { method: 'POST', body: JSON.stringify({ roomSessionId: granted.snapshot.roomSessionId, reason: 'LAN_SMOKE' }) });
  let stopSnapshot = stop.snapshot; for (let i = 0; i < 50 && stopSnapshot.stopAckReceived !== true; i++) { await new Promise((resolve) => setTimeout(resolve, 100)); stopSnapshot = await json(`${proxy}/api/rooms/${app.roomId}`); }
  if (stopSnapshot.stopAckReceived !== true || app.daemon.browserHost.pid !== chromePid) throw new Error('e-stop did not preserve browser process');
  const stopAck = { epoch: stopSnapshot.epoch, browserAlive: app.daemon.browserHost.pid === chromePid };
  const resumeEpoch = stopAck.epoch + 1;
  const resumeWait = app.control.waitForOwnerResumeAck(app.roomId, resumeEpoch, 5000);
  const resumed = await json(`${proxy}/api/rooms/${app.roomId}/resume`, { method: 'POST', body: JSON.stringify({ roomSessionId: stop.snapshot.roomSessionId }) });
  await resumeWait;
  const audit = await json(`${proxy}/api/rooms/${app.roomId}/audit?limit=200`);
  const events = audit.events ?? [];
  await eventLog(logFile, { type: 'smoke.command', roomSessionId: granted.snapshot.roomSessionId, epoch: commandEpoch, stepId, status: command.status ?? command.data?.status });
  await eventLog(logFile, { type: 'stop.ack', roomSessionId: app.roomSessionId, epoch: stopAck.epoch, stepId, browserAlive: stopAck.browserAlive });
  const logContents = await readFile(logFile, 'utf8'); if (!logContents.includes('stop.ack') || !logContents.includes(stepId) || !logContents.includes(app.roomSessionId)) throw new Error('JSONL event log proof is incomplete');
  const summary = { ok: true, logEvents: logContents.trim().split('\n').filter(Boolean).length, roomSessionId: app.roomSessionId, epoch, commandEpoch, stepId, commandStatus: command.status ?? command.data?.status, stopAck: true, browserAlive: stopAck.browserAlive, chromePid, resumedEpoch: resumed.snapshot?.epoch ?? resumeEpoch, auditEvents: events.length, logFile, stepResultTimeoutMs: 4000, heartbeatTimeoutMs: 3000 };
  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg=(name:string, fallback?:string)=>{const i=process.argv.indexOf(name);return i>=0?process.argv[i+1]:fallback;};
  const opts:LanDevRoomOptions={host:arg('--host',process.env.HOST||'127.0.0.1'),roomPort:Number(arg('--room-port','14100')),controlPort:Number(arg('--control-port','14101')),demoPort:Number(arg('--demo-port','14102')),headless:arg('--headless','true')!=='false',logFile:arg('--log-file'),smokeExit:process.argv.includes('--smoke-exit'),tlsCert:arg('--tls-cert'),tlsKey:arg('--tls-key'),livekitUrl:arg('--livekit-url'),livekitApiKey:arg('--livekit-api-key'),livekitApiSecret:arg('--livekit-api-secret'),asrUrl:arg('--asr-url',process.env.OPENFOB_ASR_URL)};
  const app=await startLanDevRoom(opts); const addr=app.room.server.address() as {port:number};
  const scheme=opts.tlsCert&&opts.tlsKey?'https':'http'; const startup={roomWebUrl:`${scheme}://${opts.host}:${addr.port}`,ownerUrl:`${scheme}://${opts.host}:${addr.port}/#owner=${app.ownerSessionToken}`,participantUrl:`${scheme}://${opts.host}:${addr.port}`,roomId:app.roomId,roomSessionId:app.roomSessionId,epoch:app.epoch,pairingCode:app.pairingCode,livekitEnabled:Boolean(opts.livekitUrl),ownerToken:app.ownerSessionToken,inviteToken:app.inviteToken,logFile:app.logFile,stepResultTimeoutMs:4000,heartbeatTimeoutMs:3000};
  console.log(JSON.stringify(startup));
  if(opts.smokeExit){try { const summary=await runSmoke(app, app.logFile); console.log(JSON.stringify(summary)); await app.close(); process.exit(0); } catch (error) { console.error(JSON.stringify({ok:false,error:String(error)})); await app.close(); process.exit(1); }}
  const stop=()=>{void app.close().then(()=>process.exit(0));};process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
