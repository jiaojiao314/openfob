import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type ExecutorMode = 'browser' | 'desktop';
export type AlphaPlan = { summaryZh: string; riskLevel: 'L1'|'L2'; tool: string; args: Record<string, unknown>; reasonZh?: string };
export type PlannerInput = { utterance: string; executorMode: ExecutorMode; observation: unknown };
const browserTools = new Set(['navigate','click','fill','scroll','press_key','noop']);
const desktopTools = new Set(['set_text','append_text','replace_text','clear_text','noop']);
const destructive = /(删除|清空|支付|付款|下单|提交|发布|保存|发送|上传|下载|注销|退出|设置|系统|delete|payment|publish|send|upload|download|system)/i;
function guard(plan: AlphaPlan, mode: ExecutorMode): AlphaPlan {
  const valid = typeof plan.summaryZh==='string' && (plan.riskLevel==='L1'||plan.riskLevel==='L2') && typeof plan.tool==='string' && plan.args && typeof plan.args==='object';
  if (!valid) throw new Error('planner output JSON schema invalid');
  if (plan.tool.startsWith(`${mode}.`) || plan.tool.startsWith(`${mode}=`)) plan.tool = plan.tool.slice(mode.length + 1);
  if (!(mode==='browser'?browserTools:desktopTools).has(plan.tool)) throw new Error(`tool not allowed: ${plan.tool}`);
  if (mode==='browser' && plan.tool==='navigate' && (typeof plan.args.url!=='string' || !/^https?:\/\//i.test(plan.args.url))) plan.riskLevel='L2';
  const haystack = `${plan.summaryZh} ${plan.reasonZh??''} ${JSON.stringify(plan.args)}`;
  if (destructive.test(haystack)) plan.riskLevel='L2';
  return plan;
}
function parse(raw: string, mode: ExecutorMode): AlphaPlan { const start=raw.indexOf('{'), end=raw.lastIndexOf('}'); if(start<0||end<start) throw new Error('planner returned no JSON'); return guard(JSON.parse(raw.slice(start,end+1)),mode); }
export interface Planner { readonly provider:string; readonly model:string; plan(input:PlannerInput, signal?:AbortSignal):Promise<AlphaPlan>; }
export class CodexLocalPlanner implements Planner {
 readonly provider='codex-local'; readonly model='Codex (本地)';
  lastMode: 'fast'|'default' = 'fast';
 async plan(input:PlannerInput, signal?:AbortSignal):Promise<AlphaPlan>{
  const dir=await mkdtemp(join(tmpdir(),'openfob-plan-')); const out=join(dir,'result.json');
  const prompt=`你是OpenFob严格安全规划器。仅输出单个JSON对象，不要markdown。输入：${JSON.stringify(input)}。允许工具 browser=${[...browserTools]} desktop=${[...desktopTools]}。输出字段 summaryZh,riskLevel(L1/L2),tool,args,可选reasonZh。任何破坏性、支付、发布、删除、发送、系统设置或非http导航必须L2。`;
  const runOnce = (fast:boolean) => new Promise<void>((resolve,reject)=>{
   const args=['exec','--ephemeral','--skip-git-repo-check','--sandbox','read-only',...(fast?['-c','service_tier="fast"']:[]),'--output-last-message',out,prompt];
   const child=spawn('/Users/macmini_ai-agent/.npm-global/bin/codex',args,{stdio:'ignore'}); let timer:NodeJS.Timeout|undefined;
   const abort=()=>{child.kill('SIGKILL');reject(new Error('planner aborted'));}; if(signal?.aborted)return abort(); signal?.addEventListener('abort',abort,{once:true});
   timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('planner timeout'));},30000); child.once('error',reject); child.once('exit',code=>{if(timer)clearTimeout(timer); code===0?resolve():reject(new Error(`planner exit ${code}`));});
  });
  try { try { await runOnce(true); this.lastMode='fast'; } catch (e) { if(signal?.aborted)throw e; this.lastMode='default'; await runOnce(false); } return parse(await readFile(out,'utf8'),input.executorMode); } finally { await rm(dir,{recursive:true,force:true}); }
 }
}
export class OpenAICompatiblePlanner implements Planner {
 readonly provider='openai-compatible'; readonly model:string; constructor(private baseUrl=process.env.OPENFOB_AI_BASE_URL!, private apiKey=process.env.OPENFOB_AI_API_KEY!, model=process.env.OPENFOB_AI_MODEL||'qwen3.6'){this.model=model;}
 async plan(input:PlannerInput, signal?:AbortSignal):Promise<AlphaPlan>{ const r=await fetch(`${this.baseUrl.replace(/\/$/,'')}/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${this.apiKey}`},body:JSON.stringify({model:this.model,temperature:0,messages:[{role:'user',content:`仅输出JSON。${JSON.stringify(input)}`}]}),signal}); if(!r.ok)throw new Error(`planner HTTP ${r.status}`); const j=await r.json() as any; return parse(j.choices?.[0]?.message?.content||'',input.executorMode); }
}
export function createAlphaPlanner(): Planner { return process.env.OPENFOB_AI_BASE_URL&&process.env.OPENFOB_AI_API_KEY?new OpenAICompatiblePlanner():new CodexLocalPlanner(); }
export { guard as validateAlphaPlan };
