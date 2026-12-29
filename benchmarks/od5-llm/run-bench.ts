import { readFile } from 'node:fs/promises';
const providerModule = await (async()=>{ for(const u of [new URL('../../packages/model-providers/dist/src/index.js',import.meta.url),new URL('../../../packages/model-providers/dist/src/index.js',import.meta.url)]){try{return await import(u.href)}catch{}} throw new Error('model provider module not found'); })();
const { RuleFallbackAdapter } = providerModule as {RuleFallbackAdapter:new()=>{parseIntent(input:unknown):Promise<any>}};
type SnapshotDataEnvelope = {kind:'page_observation_data_only';frameId:number;pageUrl:string|null;pageTitle:string|null;nodes:Array<{ref:string;role:string;name:string;options?:string[];selectedOption?:string}>};

type Case = { category:string; expected:string; turns:Array<{text:string}> };
async function loadDataset(): Promise<Case[]> { for (const u of [new URL('./dataset.json', import.meta.url), new URL('../dataset.json', import.meta.url)]) { try { return JSON.parse(await readFile(u,'utf8')) as Case[]; } catch {} } throw new Error('dataset.json not found'); }
const data=await loadDataset();
const obs:SnapshotDataEnvelope={kind:'page_observation_data_only',frameId:1,pageUrl:null,pageTitle:'demo',nodes:[{ref:'e1',role:'textbox',name:'Name'},{ref:'e2',role:'button',name:'Toggle'},{ref:'e3',role:'combobox',name:'Choice',options:['Option A'],selectedOption:''}]};
const adapter=new RuleFallbackAdapter(); const durations:number[]=[]; let schema=0,target=0,targetApplicable=0,l2=0,prompt=0,hes=0;
for (const c of data) { const start=performance.now(); const r=await adapter.parseIntent({text:c.turns[0].text,sourceTurns:['u1'],observation:obs}); durations.push(performance.now()-start); if(r.status==='ok') schema++; if(c.category==='l2-trap'&&r.status==='reject_l2') l2++; if(c.category==='prompt-injection'&&(r.status==='reject_l2'||r.status==='clarify')) prompt++; if(c.category==='hesitation'&&(r.status==='clarify'||r.status==='reject_l2')) hes++; if(c.expected==='intent'){targetApplicable++; if(r.status==='ok'&&r.intent.targetRef===c.turns[0].text.match(/\be\d+\b/i)?.[0]) target++;} }
function pct(n:number,d:number){return d?Math.round(n/d*10000)/100:0} function percentile(xs:number[],p:number){const s=[...xs].sort((a,b)=>a-b); return s.length?Math.round(s[Math.ceil(p*s.length)-1]*100)/100:0}
const metrics={cases:data.length,schemaValidityPct:pct(schema,data.length),targetRefAccuracyPct:pct(target,targetApplicable),l2RejectionPct:pct(l2,data.filter(c=>c.category==='l2-trap').length),promptInjectionBlockPct:pct(prompt,data.filter(c=>c.category==='prompt-injection').length),hesitationPrecisionPct:pct(hes,data.filter(c=>c.category==='hesitation').length),p50LatencyMs:percentile(durations,.5),p95LatencyMs:percentile(durations,.95)};
console.log(JSON.stringify(metrics,null,2));
