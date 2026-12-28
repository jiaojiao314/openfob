// @ts-nocheck
import http from 'node:http';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicDir = join(root, 'public');

function now(){ return new Date().toISOString(); }
function json(res, status, body){ res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}); res.end(JSON.stringify(body)); }
async function body(req){ let b=''; for await (const c of req) b += c; try{return b?JSON.parse(b):{};}catch{return{};} }

export class RoomSimulator {
  constructor(){
    this.room = { roomId:'demo-room', roomSessionId:randomUUID(), epoch:1, mode:'directed', taskState:'idle', ownerMemberId:'owner', hostMemberId:'host-p', grantHolderMemberId:null, pendingStopId:null, stopAckReceived:true, reobservedAfterStop:true, pairingCode:'482913', emergencyStopped:false };
    this.members = [
      {memberId:'owner', nickname:'Owner', role:'owner', admitted:true, connected:true, canBeDirected:false, viewOnly:false},
      {memberId:'host-p', nickname:'Host-P', role:'participant', admitted:true, connected:true, canBeDirected:true, viewOnly:false},
      {memberId:'speaker-a', nickname:'Speaker A', role:'participant', admitted:true, connected:true, canBeDirected:false, viewOnly:false},
      {memberId:'speaker-b', nickname:'Speaker B', role:'participant', admitted:true, connected:true, canBeDirected:false, viewOnly:false},
      {memberId:'guest-u', nickname:'Guest-U', role:'participant', admitted:false, connected:true, canBeDirected:false, viewOnly:true}
    ];
    this.proposals = [{proposalId:'proposal-1', targetRef:'signup.title', intent:'Change heading to weekend course', value:'Weekend course', risk:'L1', roomSessionId:this.room.roomSessionId, epoch:1, status:'draft', author:'Speaker A'}];
    this.audit = [{id:1, type:'room.created', text:'Demo room created', at:now(), epoch:1}];
    this.seq=2;
  }
  snapshot(){ return {...this.room, members:this.members, proposals:this.proposals, audit:this.audit.slice(-30), barriers:{stopAck:this.room.stopAckReceived, observeAck:this.room.reobservedAfterStop}}; }
  event(type,text,actor='system'){ this.audit.push({id:this.seq++,type,text,actor,at:now(),epoch:this.room.epoch}); }
  bump(text){ this.room.epoch++; this.event('epoch.bump',text); }
  pairing(){ this.room.pairingCode=String(Math.floor(100000+Math.random()*900000)); this.event('pairing.code',`New one-time pairing code ${this.room.pairingCode}`); return this.room.pairingCode; }
  admit(id, ok=true){ const m=this.members.find(x=>x.memberId===id); if(!m) throw Error('member not found'); m.admitted=ok; m.viewOnly=!ok; if(ok){m.canBeDirected=false; this.bump(`Admitted ${m.nickname}`);} this.event(ok?'member.admitted':'member.rejected',`${ok?'Admitted':'Rejected'} ${m.nickname}`,'owner'); return m; }
  transfer(id){ const m=this.members.find(x=>x.memberId===id); if(!m||!m.admitted) throw Error('member must be admitted'); this.room.hostMemberId=id; this.room.mode='host_transfer_pending'; this.bump(`Host transfer requested to ${m.nickname}`); this.proposals.forEach(p=>{if(p.epoch!==this.room.epoch)p.status='invalidated';}); this.room.mode='directed'; this.event('host.transferred',`Host is now ${m.nickname}`); return m; }
  reclaim(){ this.room.hostMemberId='owner'; this.bump('Owner reclaimed host'); this.proposals.forEach(p=>p.status='invalidated'); this.event('host.reclaimed','Owner reclaimed host'); }
  grant(id){ if(!this.members.find(m=>m.memberId===id&&m.admitted)) throw Error('member must be admitted'); this.room.grantHolderMemberId=id; this.event('grant.changed',`Granted speaking to ${id}`,'host-p'); }
  estop(){ this.room.emergencyStopped=true; this.room.taskState='paused'; this.room.pendingStopId=randomUUID(); this.room.stopAckReceived=false; this.room.reobservedAfterStop=false; this.bump('Emergency stop engaged'); this.event('stop.request','E-Stop engaged'); setTimeout(()=>{this.room.stopAckReceived=true;this.event('stop.ack','Host daemon acknowledged stop');},20); }
  resume(){ if(!this.room.emergencyStopped) return; this.room.emergencyStopped=false; this.room.taskState='idle'; this.room.pendingStopId=null; this.room.reobservedAfterStop=true; this.bump('Owner resumed from emergency stop'); this.event('room.resumed','Owner resumed execution','owner'); }
  observe(){this.room.reobservedAfterStop=true;this.event('observe.ack','Fresh snapshot observed');}
  proposal(data){ const p={proposalId:randomUUID(),targetRef:data.targetRef||'signup.title',intent:data.intent||'Proposed change',value:data.value||'',risk:data.risk||'L1',roomSessionId:this.room.roomSessionId,epoch:this.room.epoch,status:'draft',author:data.author||'Speaker A'}; this.proposals.push(p); this.room.taskState='awaiting_approval'; this.event('proposal.created',p.intent,p.author); return p; }
  decide(id,status){const p=this.proposals.find(x=>x.proposalId===id);if(!p)throw Error('proposal not found');if(p.epoch!==this.room.epoch){p.status='invalidated';throw Error('proposal epoch is stale');}p.status=status;this.room.taskState=status==='approved'?'executing':'idle';this.event('proposal.'+status,`${status} ${p.intent}`,'host-p');return p;}
}

export function createRoomServer(options={}){
 const sim = options.simulator || new RoomSimulator();
 const controlCoreUrl = options.controlCoreUrl || process.env.CONTROL_CORE_URL;
 const controlCoreToken = options.controlCoreToken || process.env.CONTROL_CORE_TOKEN;
 const server = http.createServer(async (req,res)=>{
   const u = new URL(req.url||'/', `http://${req.headers.host||'localhost'}`);
   if(u.pathname.startsWith('/api/')){
    if(controlCoreUrl && u.pathname.startsWith('/api/proxy/')){
      try { const target = new URL(u.pathname.slice('/api/proxy'.length)+u.search, controlCoreUrl); const upstream=await fetch(target,{method:req.method,headers:{'content-type':req.headers['content-type']||'', ...(controlCoreToken ? {authorization:`Bearer ${controlCoreToken}`} : {}), ...(req.headers.authorization ? {authorization:req.headers.authorization} : {})},body:['GET','HEAD'].includes(req.method)?undefined:await body(req).then(JSON.stringify)}); const text=await upstream.text(); res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json'}); return res.end(text); } catch(e){ return json(res,502,{error:String(e)}); }
    }
    try {
      if(req.method==='GET'&&u.pathname==='/api/state') return json(res,200,sim.snapshot());
      if(req.method==='POST'&&u.pathname==='/api/pairing') return json(res,200,{code:sim.pairing()});
      const admit=u.pathname.match(/^\/api\/members\/([^/]+)\/(admit|reject)$/); if(req.method==='POST'&&admit)return json(res,200,sim.admit(admit[1],admit[2]==='admit'));
      if(req.method==='POST'&&u.pathname==='/api/host/transfer'){const d=await body(req);return json(res,200,sim.transfer(d.memberId));}
      if(req.method==='POST'&&u.pathname==='/api/host/reclaim'){sim.reclaim();return json(res,200,sim.snapshot());}
      if(req.method==='POST'&&u.pathname==='/api/grant'){const d=await body(req);sim.grant(d.memberId);return json(res,200,sim.snapshot());}
      if(req.method==='POST'&&u.pathname==='/api/estop'){sim.estop();return json(res,200,sim.snapshot());}
      if(req.method==='POST'&&u.pathname==='/api/resume'){sim.resume();return json(res,200,sim.snapshot());}
      if(req.method==='POST'&&u.pathname==='/api/observe-ack'){sim.observe();return json(res,200,sim.snapshot());}
      if(req.method==='POST'&&u.pathname==='/api/proposals'){return json(res,201,sim.proposal(await body(req)));}
      const decision=u.pathname.match(/^\/api\/proposals\/([^/]+)\/(approve|reject)$/); if(req.method==='POST'&&decision)return json(res,200,sim.decide(decision[1],decision[2]==='approve'?'approved':'cancelled'));
      return json(res,404,{error:'Not found'});
    } catch(e){ return json(res,400,{error:e.message||String(e)}); }
   }
   if(req.method==='GET' && (u.pathname==='/'||u.pathname==='/index.html')){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end(await readFile(join(publicDir,'index.html')));}
   if(req.method==='GET' && u.pathname==='/app.js'){res.writeHead(200,{'content-type':'text/javascript; charset=utf-8'});return res.end(await readFile(join(publicDir,'app.js')));}
   if(req.method==='GET' && u.pathname==='/styles.css'){res.writeHead(200,{'content-type':'text/css; charset=utf-8'});return res.end(await readFile(join(publicDir,'styles.css')));}
   res.writeHead(404);res.end('Not found');
 });

 server.on('upgrade',(req, clientSocket, head)=>{
   if (!controlCoreUrl || !(req.url === '/ws' || req.url?.startsWith('/ws?') || req.url?.startsWith('/api/proxy/ws'))) { clientSocket.destroy(); return; }
   try {
     const upstream = new URL(controlCoreUrl);
     const targetPath = req.url.startsWith('/api/proxy/ws') ? req.url.slice('/api/proxy'.length) : req.url;
     const headers = Object.entries(req.headers).filter(([k])=>k !== 'host').map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):v ?? ''}`).join('\r\n');
     const upstreamSocket = net.connect(Number(upstream.port || (upstream.protocol === 'https:' ? 443 : 80)), upstream.hostname);
     const cleanup=()=>{if(!clientSocket.destroyed)clientSocket.destroy();if(!upstreamSocket.destroyed)upstreamSocket.destroy();};
     upstreamSocket.once('connect',()=>{upstreamSocket.write(`GET ${targetPath} HTTP/1.1\r\nHost: ${upstream.host}\r\n${headers}\r\n\r\n`);if(head.length)upstreamSocket.write(head);clientSocket.pipe(upstreamSocket);upstreamSocket.pipe(clientSocket);});
     upstreamSocket.on('error',cleanup); clientSocket.on('error',cleanup); upstreamSocket.on('close',cleanup); clientSocket.on('close',cleanup);
   } catch { clientSocket.destroy(); }
 });
 return {server,simulator:sim,start(){return new Promise((resolve,reject)=>{server.once('error',reject);server.listen((options.port ?? Number(process.env.PORT) ?? 14100),()=>resolve(server.address()));});}, stop(){return new Promise(r=>server.close(()=>r()));}};
}

if(process.argv[1] && fileURLToPath(import.meta.url)===process.argv[1]){ const arg=process.argv.indexOf('--port'); const port=arg>=0?Number(process.argv[arg+1]):undefined; const c=process.argv.indexOf('--control-core-url'); const app=createRoomServer({port,controlCoreUrl:c>=0?process.argv[c+1]:undefined}); app.start().then(a=>console.log(`room-web listening on http://localhost:${a.port}`)); }
