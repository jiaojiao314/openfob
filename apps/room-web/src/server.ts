import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo, Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DomesticAsrClient } from '@openfob/voice-asr';
import { createAlphaPlanner, type AlphaPlan, type ExecutorMode } from '@openfob/model-gateway';
import { createAlphaExecutor, type AlphaExecutor, type AlphaObservation } from './alpha-controller.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicDir = [join(root, 'public'), join(dirname(root), 'public')].find((candidate) => existsSync(candidate)) ?? join(root, 'public');

type RoomOptions = {
  port?: number;
  host?: string;
  controlCoreUrl?: string;
  controlCoreToken?: string;
  allowedOrigins?: string[];
  allowHostOrigin?: boolean;
  tlsRejectUnauthorized?: boolean;
  tls?: { cert: string | Buffer; key: string | Buffer };
  livekitUrl?: string;
  asrUrl?: string;
  simulator?: RoomSimulator;
  liveRoom?: { roomId: string; roomSessionId: string; inviteToken: string; pairingCode?: string; demoAppUrl?: string; ownerToken?: string };
};

function now(): string { return new Date().toISOString(); }
function json(res: http.ServerResponse, status: number, body: unknown): void { res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}); res.end(JSON.stringify(body)); }
async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> { let b=''; for await (const c of req) b += c; try { return b ? JSON.parse(b) as Record<string, unknown> : {}; } catch { return {}; } }

export class RoomSimulator {
  room = { roomId:'demo-room', roomSessionId:randomUUID(), epoch:1, mode:'directed', taskState:'idle', ownerMemberId:'owner', hostMemberId:'host-p', grantHolderMemberId:null as string|null, pendingStopId:null as string|null, stopAckReceived:true, reobservedAfterStop:true, pairingCode:'482913', emergencyStopped:false };
  members = [{memberId:'owner',nickname:'Owner',role:'owner',admitted:true,connected:true,canBeDirected:false,viewOnly:false},{memberId:'host-p',nickname:'Host-P',role:'participant',admitted:true,connected:true,canBeDirected:true,viewOnly:false},{memberId:'speaker-a',nickname:'Speaker A',role:'participant',admitted:true,connected:true,canBeDirected:false,viewOnly:false},{memberId:'speaker-b',nickname:'Speaker B',role:'participant',admitted:true,connected:true,canBeDirected:false,viewOnly:false},{memberId:'guest-u',nickname:'Guest-U',role:'participant',admitted:false,connected:true,canBeDirected:false,viewOnly:true}];
  proposals = [{proposalId:'proposal-1',targetRef:'signup.title',intent:'Change heading to weekend course',value:'Weekend course',risk:'L1',roomSessionId:this.room.roomSessionId,epoch:1,status:'draft',author:'Speaker A'}];
  audit: Array<Record<string, unknown>> = [{id:1,type:'room.created',text:'Demo room created',at:now(),epoch:1}];
  seq=2;
  snapshot(): unknown { return {...this.room,members:this.members,proposals:this.proposals,audit:this.audit.slice(-30),barriers:{stopAck:this.room.stopAckReceived,observeAck:this.room.reobservedAfterStop}}; }
  event(type:string,text:string,actor='system'): void { this.audit.push({id:this.seq++,type,text,actor,at:now(),epoch:this.room.epoch}); }
  bump(text:string): void { this.room.epoch++; this.event('epoch.bump',text); }
  pairing(): string { this.room.pairingCode=String(Math.floor(100000+Math.random()*900000)); this.event('pairing.code',`New one-time pairing code ${this.room.pairingCode}`); return this.room.pairingCode; }
  admit(id:string,ok=true): unknown { const m=this.members.find(x=>x.memberId===id); if(!m) throw Error('member not found'); m.admitted=ok; m.viewOnly=!ok; if(ok){m.canBeDirected=false;this.bump(`Admitted ${m.nickname}`);} this.event(ok?'member.admitted':'member.rejected',`${ok?'Admitted':'Rejected'} ${m.nickname}`,'owner'); return m; }
  transfer(id:string): unknown { const m=this.members.find(x=>x.memberId===id); if(!m||!m.admitted) throw Error('member must be admitted'); this.room.hostMemberId=id; this.room.mode='host_transfer_pending'; this.bump(`Host transfer requested to ${m.nickname}`); this.proposals.forEach(p=>{if(p.epoch!==this.room.epoch)p.status='invalidated';}); this.room.mode='directed'; this.event('host.transferred',`Host is now ${m.nickname}`); return m; }
  reclaim(): void { this.room.hostMemberId='owner';this.bump('Owner reclaimed host');this.proposals.forEach(p=>p.status='invalidated');this.event('host.reclaimed','Owner reclaimed host'); }
  grant(id:string): void { if(!this.members.find(m=>m.memberId===id&&m.admitted)) throw Error('member must be admitted'); this.room.grantHolderMemberId=id;this.event('grant.changed',`Granted speaking to ${id}`,'host-p'); }
  estop(): void { this.room.emergencyStopped=true;this.room.taskState='paused';this.room.pendingStopId=randomUUID();this.room.stopAckReceived=false;this.room.reobservedAfterStop=false;this.bump('Emergency stop engaged');this.event('stop.request','E-Stop engaged');setTimeout(()=>{this.room.stopAckReceived=true;this.event('stop.ack','Host daemon acknowledged stop');},20); }
  resume(): void { if(!this.room.emergencyStopped)return;this.room.emergencyStopped=false;this.room.taskState='idle';this.room.pendingStopId=null;this.room.reobservedAfterStop=true;this.bump('Owner resumed from emergency stop'); this.event('room.resumed','Owner resumed execution','owner'); }
  observe(): void { this.room.reobservedAfterStop=true;this.event('observe.ack','Fresh snapshot observed'); }
  proposal(data:Record<string, unknown>): unknown { const p={proposalId:randomUUID(),targetRef:(data.targetRef as string)||'signup.title',intent:(data.intent as string)||'Proposed change',value:(data.value as string)||'',risk:(data.risk as string)||'L1',roomSessionId:this.room.roomSessionId,epoch:this.room.epoch,status:'draft',author:(data.author as string)||'Speaker A'}; this.proposals.push(p);this.room.taskState='awaiting_approval';this.event('proposal.created',p.intent,p.author);return p; }
  decide(id:string,status:string): unknown { const p=this.proposals.find(x=>x.proposalId===id);if(!p)throw Error('proposal not found');if(p.epoch!==this.room.epoch){p.status='invalidated';throw Error('proposal epoch is stale');}p.status=status;this.room.taskState=status==='approved'?'executing':'idle';this.event('proposal.'+status,`${status} ${p.intent}`,'host-p');return p; }
}

async function rawBody(req: http.IncomingMessage): Promise<Buffer> { const chunks:Buffer[]=[]; for await (const c of req) chunks.push(Buffer.isBuffer(c)?c:Buffer.from(c)); return Buffer.concat(chunks); }

function originAllowed(req: http.IncomingMessage, options: RoomOptions, port: number): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  let parsed: URL;
  try { parsed = new URL(origin); } catch { return false; }
  const configured = options.allowedOrigins?.filter(Boolean) ?? [];
  if (configured.length) {
    if (configured.includes(origin)) return true;
    if (options.allowHostOrigin && parsed.host === String(req.headers.host || '')) return true;
    return false;
  }
  const host = parsed.hostname;
  const reqHost = String(req.headers.host || '').split(':')[0];
  return parsed.port === String(port) && ((host === '127.0.0.1' || host === 'localhost') && (reqHost === '127.0.0.1' || reqHost === 'localhost'));
}

function rejectUpgrade(socket: net.Socket | import('node:stream').Duplex, status: 401|403): void { socket.write(`HTTP/1.1 ${status} ${status===401?'Unauthorized':'Forbidden'}\r\nConnection: close\r\n\r\n`); socket.destroy(); }

export function createRoomServer(options: RoomOptions = {}) {
  const sim = options.simulator || new RoomSimulator();
  const controlCoreUrl = options.controlCoreUrl || process.env.CONTROL_CORE_URL;
  const controlCoreToken = options.controlCoreToken || process.env.CONTROL_CORE_TOKEN;
  const host = options.host || process.env.HOST || '127.0.0.1';
  let boundPort = options.port ?? (process.env.PORT ? Number(process.env.PORT) : 14100);
  let executorMode:ExecutorMode='browser'; let alphaExecutor:AlphaExecutor=createAlphaExecutor('browser', options.liveRoom?.demoAppUrl); let alphaObservation:AlphaObservation|undefined; const planner=createAlphaPlanner();
  const pendingProposals:Array<any>=[]; const alphaHistory:Array<any>=[]; let alphaTarget={url:options.liveRoom?.demoAppUrl||'http://127.0.0.1:14100/',appName:'TextEdit',windowTitle:''};
  const server = options.tls
    ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, async (req,res) => {
    await handleRequest(req, res);
  })
    : http.createServer(async (req,res) => {
    await handleRequest(req, res);
  });
  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url||'/',`http://${req.headers.host||'localhost'}`);
    if (u.pathname === '/api/config' && req.method === 'GET') {
      const base = controlCoreUrl ? { mode: 'live', roomId: options.liveRoom?.roomId ?? null, roomSessionId: options.liveRoom?.roomSessionId ?? null, inviteToken: options.liveRoom?.inviteToken ?? null, pairingCode: options.liveRoom?.pairingCode ?? null, hasDemoRollback: Boolean(options.liveRoom?.demoAppUrl), livekitEnabled: Boolean(options.livekitUrl), livekitPath: '/livekit' } : { mode: 'demo', livekitEnabled: Boolean(options.livekitUrl), livekitPath: '/livekit' };
      return json(res, 200, {...base, alphaEnabled:true, plannerName: process.env.OPENFOB_AI_BASE_URL ? (process.env.OPENFOB_AI_MODEL || 'OpenAI Compatible') : '本地 ChatGPT (Codex)', asrUrl: options.asrUrl || process.env.OPENFOB_ASR_URL || 'ws://219.151.181.20:9899/ws/asr'});
    }
    if (u.pathname === '/api/alpha/state' && req.method === 'GET') { const bearer=req.headers.authorization?.startsWith('Bearer '); if(!bearer)return json(res,401,{ok:false,message:'需要成员令牌'}); if(!alphaObservation)try{alphaObservation=await alphaExecutor.observe()}catch{}; return json(res,200,{ok:true,executorMode,target:{...alphaTarget,status:'ready'},observation:alphaObservation||null,planner:{provider:planner.provider,model:planner.model},asr:{endpoint:options.asrUrl||process.env.OPENFOB_ASR_URL||'ws://219.151.181.20:9899/ws/asr',lastStatus:'idle'},pendingProposals,history:alphaHistory}); }
    if (u.pathname === '/api/alpha/target' && req.method === 'POST') { const bearer=req.headers.authorization?.startsWith('Bearer '); if(!bearer)return json(res,401,{ok:false,message:'需要Owner令牌'}); const d=await body(req); if(d.executorMode!=='browser'&&d.executorMode!=='desktop')return json(res,400,{ok:false,message:'executorMode无效'}); await alphaExecutor.close?.(); executorMode=d.executorMode as ExecutorMode; alphaTarget={url:String(d.url||alphaTarget.url),appName:String(d.appName||'TextEdit'),windowTitle:''}; alphaExecutor=createAlphaExecutor(executorMode,alphaTarget.url); alphaObservation=await alphaExecutor.observe(); return json(res,200,{ok:true,state:{executorMode,target:alphaTarget,observation:alphaObservation,pendingProposals,history:alphaHistory}}); }
    if (u.pathname === '/api/alpha/observe' && req.method === 'POST') { if(!req.headers.authorization?.startsWith('Bearer '))return json(res,401,{ok:false,message:'需要成员令牌'}); alphaObservation=await alphaExecutor.observe(); return json(res,200,{ok:true,observation:alphaObservation,state:{executorMode,target:alphaTarget,pendingProposals,history:alphaHistory}}); }
    if (u.pathname === '/api/alpha/command' && req.method === 'POST') { if(!req.headers.authorization?.startsWith('Bearer '))return json(res,401,{ok:false,message:'需要成员令牌'}); const d=await body(req); if(!alphaObservation)alphaObservation=await alphaExecutor.observe(); let plan:AlphaPlan; try{plan=await planner.plan({utterance:String(d.utterance||''),executorMode,observation:alphaObservation});}catch(e){return json(res,422,{ok:false,message:'规划失败',hint:String(e)});} if(d.mode==='discuss'||plan.riskLevel==='L2'){const proposal={proposalId:randomUUID(),plan,epoch:sim.room.epoch,status:'pending'};pendingProposals.push(proposal);return json(res,200,{ok:true,outcome:'proposed',proposal,state:{executorMode,target:alphaTarget,observation:alphaObservation,pendingProposals,history:alphaHistory}});} const result=await alphaExecutor.execute(plan);alphaObservation=result as AlphaObservation;alphaHistory.push({at:now(),utterance:d.utterance,plan});return json(res,200,{ok:true,outcome:'executed',plan,result,state:{executorMode,target:alphaTarget,observation:alphaObservation,pendingProposals,history:alphaHistory}}); }
    const alphaDecision=u.pathname.match(/^\/api\/alpha\/proposals\/([^/]+)\/decide$/); if(alphaDecision&&req.method==='POST'){if(!req.headers.authorization?.startsWith('Bearer '))return json(res,401,{ok:false,message:'需要Owner令牌'});const d=await body(req);const p=pendingProposals.find(x=>x.proposalId===alphaDecision[1]);if(!p)return json(res,404,{ok:false,message:'提案不存在'});if(p.epoch!==sim.room.epoch)return json(res,409,{ok:false,message:'提案已过期'});if(d.decision==='reject'){p.status='rejected';return json(res,200,{ok:true,state:{pendingProposals,history:alphaHistory}});}const result=await alphaExecutor.execute(p.plan);alphaObservation=result as AlphaObservation;p.status='approved';alphaHistory.push({at:now(),plan:p.plan});return json(res,200,{ok:true,result,state:{executorMode,target:alphaTarget,observation:alphaObservation,pendingProposals,history:alphaHistory}});}
    if (u.pathname === '/api/asr/transcribe' && req.method === 'POST') {
      if (!originAllowed(req, options, boundPort)) return json(res, 403, {ok:false,code:'ORIGIN_FORBIDDEN',message:'来源校验失败',hint:'请从房间页面发起请求'});
      const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '';
      if (!bearer && controlCoreUrl) return json(res, 401, {ok:false,code:'UNAUTHORIZED',message:'需要房间成员令牌',hint:'请使用Bearer令牌'});
      const started=Date.now(); try { const pcm=await rawBody(req); const out=await new DomesticAsrClient({wsUrl:options.asrUrl}).transcribe(pcm); return json(res,200,{ok:true,text:out.text,engine:'domestic-9899',latencyMs:Date.now()-started,sessionId:out.sessionId}); } catch(e) { return json(res,502,{ok:false,code:'ASR_UNREACHABLE',message:'国内语音服务不可达',hint:String(e instanceof Error?e.message:e)}); }
    }
    if (u.pathname === '/api/demo/rollback' && req.method === 'POST' && controlCoreUrl && options.liveRoom?.demoAppUrl && options.liveRoom.roomId) {
      const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '';
      if (!bearer) return json(res, 401, { error: 'Authorization Bearer token required' });
      try {
        const roomResponse = await fetch(`${controlCoreUrl}/api/rooms/${encodeURIComponent(options.liveRoom.roomId)}`, { headers: { authorization: `Bearer ${bearer}` } });
        const room = await roomResponse.json() as { ownerMemberId?: string; me?: { memberId?: string }; members?: Array<{ memberId: string; role?: string }> };
        if (!roomResponse.ok) return json(res, roomResponse.status === 401 ? 401 : 403, room);
        if (options.liveRoom.ownerToken && bearer !== options.liveRoom.ownerToken) return json(res, 403, { error: 'Owner session required' });
        const caller = room.me?.memberId; const owner = room.ownerMemberId;
        if (!options.liveRoom.ownerToken && (!caller || (owner && caller !== owner))) return json(res, 403, { error: 'Owner session required' });
        const members = room.members ?? [];
        const callerRecord = members.find((member) => member.memberId === caller);
        if (callerRecord?.role && callerRecord.role !== 'owner') return json(res, 403, { error: 'Owner session required' });
        const rollbackBody = await body(req);
        const demoResponse = await fetch(`${options.liveRoom.demoAppUrl}/api/rollback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ step: Number(rollbackBody.step ?? 0) }) });
        const demoData = await demoResponse.json(); return json(res, demoResponse.status, demoData);
      } catch (error) { return json(res, 502, { error: String(error) }); }
    }
    if (u.pathname.startsWith('/api/')) {
      if (controlCoreUrl && u.pathname.startsWith('/api/proxy/')) {
        if (!originAllowed(req, options, boundPort)) return json(res,403,{error:'origin not allowed'});
        try {
          const target = new URL(u.pathname.slice('/api/proxy'.length)+u.search,controlCoreUrl);
          const auth = controlCoreToken ? `Bearer ${controlCoreToken}` : req.headers.authorization;
          const headers: Record<string,string> = {'content-type':req.headers['content-type']||''}; if (auth) headers.authorization=auth;
          const upstream=await fetch(target,{method:req.method,headers,body:['GET','HEAD'].includes(req.method||'GET')?undefined:JSON.stringify(await body(req))});
          const text=await upstream.text();res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json'});return res.end(text);
        } catch(e) { return json(res,502,{error:String(e)}); }
      }
      try {
        if(req.method==='GET'&&u.pathname==='/api/state') return json(res,200,sim.snapshot());
        if(req.method==='POST'&&u.pathname==='/api/pairing') return json(res,200,{code:sim.pairing()});
        const admit=u.pathname.match(/^\/api\/members\/([^/]+)\/(admit|reject)$/); if(req.method==='POST'&&admit)return json(res,200,sim.admit(admit[1],admit[2]==='admit'));
        if(req.method==='POST'&&u.pathname==='/api/host/transfer'){const d=await body(req);return json(res,200,sim.transfer(String(d.memberId)));}
        if(req.method==='POST'&&u.pathname==='/api/host/reclaim'){sim.reclaim();return json(res,200,sim.snapshot());}
        if(req.method==='POST'&&u.pathname==='/api/grant'){const d=await body(req);sim.grant(String(d.memberId));return json(res,200,sim.snapshot());}
        if(req.method==='POST'&&u.pathname==='/api/estop'){sim.estop();return json(res,200,sim.snapshot());}
        if(req.method==='POST'&&u.pathname==='/api/resume'){sim.resume();return json(res,200,sim.snapshot());}
        if(req.method==='POST'&&u.pathname==='/api/observe-ack'){sim.observe();return json(res,200,sim.snapshot());}
        if(req.method==='POST'&&u.pathname==='/api/proposals')return json(res,201,sim.proposal(await body(req)));
        const decision=u.pathname.match(/^\/api\/proposals\/([^/]+)\/(approve|reject)$/);if(req.method==='POST'&&decision)return json(res,200,sim.decide(decision[1],decision[2]==='approve'?'approved':'cancelled'));
        return json(res,404,{error:'Not found'});
      } catch(e) { return json(res,400,{error:e instanceof Error?e.message:String(e)}); }
    }
    if(req.method==='GET'&&(u.pathname==='/'||u.pathname==='/index.html')){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end(await readFile(join(publicDir,'index.html')));}
    if(req.method==='GET'&&u.pathname==='/app.js'){res.writeHead(200,{'content-type':'text/javascript; charset=utf-8'});return res.end(await readFile(join(publicDir,'app.js')));}
    if(req.method==='GET'&&u.pathname==='/styles.css'){res.writeHead(200,{'content-type':'text/css; charset=utf-8'});return res.end(await readFile(join(publicDir,'styles.css')));}
    if (options.livekitUrl && u.pathname.startsWith('/livekit')) {
      try {
        const target = new URL(u.pathname.slice('/livekit'.length) || '/', options.livekitUrl); target.search = u.search;
        const upstream = await fetch(target, { method: req.method, headers: req.headers as Record<string,string>, body: ['GET','HEAD'].includes(req.method || 'GET') ? undefined : req });
        res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
        if (upstream.body) { for await (const chunk of upstream.body as any) res.write(chunk); }
        return res.end();
      } catch (e) { return json(res, 502, { error: String(e) }); }
    }
    if(req.method==='GET'&&u.pathname==='/vendor/livekit-client.umd.js'){
      const candidates=[join(publicDir,'vendor','livekit-client.umd.js'),join(root,'vendor','livekit-client.umd.js')];
      const file=candidates.find((x)=>existsSync(x)); if(file){res.writeHead(200,{'content-type':'application/javascript; charset=utf-8'});return res.end(await readFile(file));}
    }
    res.writeHead(404);res.end('Not found');
  }
  server.on('upgrade',(req,clientSocket,head)=>{
    const requestUrl = new URL(req.url||'/',`http://${req.headers.host||'localhost'}`);
    if (options.livekitUrl && requestUrl.pathname.startsWith('/livekit')) {
      if (!originAllowed(req, options, boundPort)) return rejectUpgrade(clientSocket,403);
      const upstream = new URL(options.livekitUrl); const secure = upstream.protocol === 'https:' || upstream.protocol === 'wss:'; const port = Number(upstream.port) || (secure ? 443 : 80);
      const path = requestUrl.pathname.slice('/livekit'.length) || '/';
      const socket = secure ? tls.connect({ host: upstream.hostname, port, servername: upstream.hostname, rejectUnauthorized: options.tlsRejectUnauthorized ?? true }) : net.connect(port, upstream.hostname);
      const headers = Object.entries(req.headers).filter(([k]) => k !== 'host').map(([k,v]) => `${k}: ${Array.isArray(v)?v.join(', '):v ?? ''}`).join('\r\n');
      socket.once('connect', () => { socket.write(`GET ${path}${requestUrl.search} HTTP/1.1\r\nHost: ${upstream.host}\r\n${headers}\r\n\r\n`); if (head.length) socket.write(head); clientSocket.pipe(socket); socket.pipe(clientSocket); });
      socket.on('error', () => { if (!clientSocket.destroyed) clientSocket.destroy(); }); return;
    }
    if(!controlCoreUrl || !(requestUrl.pathname==='/ws'||requestUrl.pathname==='/api/proxy/ws')) { clientSocket.destroy(); return; }
    if(!originAllowed(req,options,boundPort)) return rejectUpgrade(clientSocket,403);
    const token=requestUrl.searchParams.get('token')?.trim();
    const bearer=req.headers.authorization?.startsWith('Bearer ')?req.headers.authorization.slice(7).trim():'';
    if(!token && !bearer && !controlCoreToken) return rejectUpgrade(clientSocket,401);
    try {
      const upstream=new URL(controlCoreUrl); const secure=upstream.protocol==='https:'||upstream.protocol==='wss:'; const port=Number(upstream.port)||(secure?443:80);
      const targetPath=requestUrl.pathname==='/api/proxy/ws'?`${requestUrl.pathname.slice('/api/proxy'.length)}${requestUrl.search}`:requestUrl.pathname+requestUrl.search;
      const headers=Object.entries(req.headers).filter(([k])=>!['host','authorization'].includes(k)).map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):v??''}`).join('\r\n');
      const auth=controlCoreToken?`Bearer ${controlCoreToken}`:(bearer?`Bearer ${bearer}`:undefined); const authLine=auth?`authorization: ${auth}\r\n`:'';
      const upstreamSocket = secure ? tls.connect({host:upstream.hostname,port,servername:upstream.hostname,rejectUnauthorized:options.tlsRejectUnauthorized ?? true}) : net.connect(port,upstream.hostname);
      const cleanup=()=>{if(!clientSocket.destroyed)clientSocket.destroy();if(!upstreamSocket.destroyed)upstreamSocket.destroy();};
      upstreamSocket.once('connect',()=>{upstreamSocket.write(`GET ${targetPath} HTTP/1.1\r\nHost: ${upstream.host}\r\n${authLine}${headers}\r\n\r\n`);if(head.length)upstreamSocket.write(head);clientSocket.pipe(upstreamSocket);upstreamSocket.pipe(clientSocket);});
      upstreamSocket.on('error',cleanup);clientSocket.on('error',cleanup);upstreamSocket.on('close',cleanup);clientSocket.on('close',cleanup);
    } catch { clientSocket.destroy(); }
  });
  return {server,simulator:sim,start(){return new Promise<AddressInfo>((resolve,reject)=>{server.once('error',reject);server.listen(options.port ?? (process.env.PORT ? Number(process.env.PORT) : 14100),host,()=>{boundPort=(server.address() as AddressInfo).port;resolve(server.address() as AddressInfo);});});},stop(){return new Promise<void>(r=>server.close(()=>r()));}};
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){const p=process.argv.indexOf('--port');const h=process.argv.indexOf('--host');const c=process.argv.indexOf('--control-core-url');const app=createRoomServer({port:p>=0?Number(process.argv[p+1]):undefined,host:h>=0?process.argv[h+1]:undefined,controlCoreUrl:c>=0?process.argv[c+1]:undefined});app.start().then(a=>console.log(`room-web listening on http://${a.address}:${a.port}`));}
