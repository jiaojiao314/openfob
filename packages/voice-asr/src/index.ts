import { setTimeout as delay } from 'node:timers/promises';

export type TurnKind='turn.partial'|'turn.final'|'turn.cancelled'|'estop.voice_trigger';
export interface AsrTurnEvent { kind:TurnKind; roomSessionId:string; memberId:string; participantIdentity:string; text:string; startedAtMonoMs:number; finalizedAtMonoMs?:number; epochAtStart:number; epochAtFinal?:number; confidence?:number; urgent?:boolean; reason?:string; }
export interface AudioChunk { participantIdentity:string; data:Uint8Array; timestampMonoMs?:number; isFinal?:boolean; }
export interface TrackRegistration { participantIdentity:string; memberId:string; roomSessionId:string; epoch:number; }
const mono=()=>Number(process.hrtime.bigint()/1000000n);

export class SpeakerTrackRouter {
 private tracks=new Map<string,TrackRegistration>();
 private starts=new Map<string,number>();
 private listeners=new Set<(e:AsrTurnEvent)=>void>();
 register(r:TrackRegistration){ if(!r.participantIdentity||!r.memberId) throw new Error('participantIdentity and memberId required'); this.tracks.set(r.participantIdentity,r); }
 unregister(participantIdentity:string){this.tracks.delete(participantIdentity); this.starts.delete(participantIdentity);}
 onTurn(cb:(e:AsrTurnEvent)=>void){this.listeners.add(cb); return ()=>this.listeners.delete(cb);}
 getRegistration(id:string){return this.tracks.get(id);}
 ingest(participantIdentity:string,event:Omit<AsrTurnEvent,'participantIdentity'|'memberId'|'roomSessionId'|'epochAtStart'|'epochAtFinal'|'startedAtMonoMs'|'finalizedAtMonoMs'> & {startedAtMonoMs?:number; finalizedAtMonoMs?:number; epochAtStart?:number; epochAtFinal?:number}) : AsrTurnEvent|null {
  const r=this.tracks.get(participantIdentity); if(!r) return null;
  const start=event.startedAtMonoMs??this.starts.get(participantIdentity)??mono(); this.starts.set(participantIdentity,start);
  const out={...event,participantIdentity,memberId:r.memberId,roomSessionId:r.roomSessionId,epochAtStart:event.epochAtStart??r.epoch,startedAtMonoMs:start, ...(event.kind==='turn.final'||event.kind==='turn.cancelled'||event.kind==='estop.voice_trigger'?{finalizedAtMonoMs:event.finalizedAtMonoMs??mono(),epochAtFinal:event.epochAtFinal??r.epoch}: {})} as AsrTurnEvent;
  if(out.kind==='turn.final' && out.epochAtFinal!==out.epochAtStart){ this.starts.delete(participantIdentity); return null; }
  this.listeners.forEach(cb=>cb(out)); if(out.kind.endsWith('final')||out.kind==='turn.cancelled'||out.kind==='estop.voice_trigger') this.starts.delete(participantIdentity); return out;
 }
 ingestAudio(chunk:AudioChunk){ return this.tracks.has(chunk.participantIdentity); }
}

export interface StreamingAsrAdapter { readonly name:string; start(meta:{roomSessionId:string;memberId:string;participantIdentity:string;epoch:number}):Promise<void>|void; pushAudio(data:Uint8Array):Promise<AsrTurnEvent[]>; finish():Promise<AsrTurnEvent[]>; close():Promise<void>; }
abstract class WebSocketAsrAdapter implements StreamingAsrAdapter { abstract readonly name:string; protected ws?:WebSocket; constructor(protected endpoint=process.env.ASR_ENDPOINT){ } async start(meta:any){ if(!this.endpoint)return; this.ws=new WebSocket(this.endpoint); await new Promise<void>((res,rej)=>{this.ws!.addEventListener('open',()=>res());this.ws!.addEventListener('error',()=>rej(new Error('ASR websocket error')))}); this.ws.send(JSON.stringify(meta)); } async pushAudio(data:Uint8Array){if(this.ws?.readyState===WebSocket.OPEN)this.ws.send(data); return [];} async finish(){return []} async close(){this.ws?.close();} }
export class DeepgramNovaAdapter extends WebSocketAsrAdapter { readonly name='deepgram-nova'; constructor(endpoint=process.env.DEEPGRAM_WS_URL){super(endpoint)} }
export class ParaformerFunASRAdapter extends WebSocketAsrAdapter { readonly name='paraformer-funasr'; constructor(endpoint=process.env.PARAFORMER_WS_URL){super(endpoint)} }
export class LocalWhisperSenseVoiceAdapter extends WebSocketAsrAdapter { readonly name='local-whisper-sensevoice'; constructor(endpoint=process.env.LOCAL_ASR_WS_URL){super(endpoint)} }
export class OfflineReplayAdapter implements StreamingAsrAdapter { readonly name='offline-replay'; private events:AsrTurnEvent[]=[]; private i=0; constructor(events:AsrTurnEvent[]=[]){this.events=events} start(_meta?:any){this.i=0} async pushAudio(_data?:Uint8Array){ await delay(1); return this.events[this.i++]?[this.events[this.i-1]]:[] } async finish(){return this.events.slice(this.i)} async close(){} }

export interface CommitControllerOptions { now?:()=>number; commitWindowMs?:number; onEvent?:(e:AsrTurnEvent)=>void; }
export class TurnCommitController { private pending?:{event:AsrTurnEvent; timer:NodeJS.Timeout}; private now:()=>number; private window:number; private cb?:(e:AsrTurnEvent)=>void; private buffer:AsrTurnEvent[]=[]; constructor(opts:CommitControllerOptions={}){this.now=opts.now??mono;this.window=opts.commitWindowMs??2000;this.cb=opts.onEvent}
 process(e:AsrTurnEvent){this.buffer.push(e); const t=e.text.trim().toLowerCase(); if(e.kind==='turn.final'&&/停|急停|马上停|stop now/.test(t)){const urgent={...e,kind:'estop.voice_trigger' as const,urgent:true,finalizedAtMonoMs:this.now()}; this.cb?.(urgent); return urgent;} if(e.kind==='turn.final'){if(this.pending)clearTimeout(this.pending.timer); this.pending={event:e,timer:setTimeout(()=>{this.cb?.(e);this.pending=undefined},this.window)}; return e;} if(e.kind==='turn.cancelled'||/等等|算了|先别改|cancel/.test(t)){if(this.pending){clearTimeout(this.pending.timer);this.pending=undefined;} const c={...e,kind:'turn.cancelled' as const,reason:'speaker retraction'};this.cb?.(c);return c;} return e; }
 roomClosed(allMembersConsentedEval=false){const residual=this.buffer.length; if(!allMembersConsentedEval)this.buffer=[]; return {residualBufferCount:allMembersConsentedEval?residual:0,captured:allMembersConsentedEval?this.buffer.slice():[]};}
}
export { mono };
