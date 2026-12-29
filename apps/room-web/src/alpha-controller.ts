import { execFile, type ChildProcess } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { AlphaPlan, ExecutorMode } from '@openfob/model-gateway';
const run=promisify(execFile);
export type AlphaObservation={capturedAt:string;title:string;url:string;summary:string;elements:Array<{ref:string;role:string;label:string;selector:string}>;textPreview:string};
export interface AlphaExecutor { observe():Promise<AlphaObservation>; execute(action:AlphaPlan,signal?:AbortSignal):Promise<unknown>; close?():Promise<void>; }
export class BrowserAlphaExecutor implements AlphaExecutor { private browser:any; private page:any; constructor(private startUrl='http://127.0.0.1:14100/'){ }
 private async ensure(){if(this.page)return; const pw:any=await (new Function('return import(\"playwright\")') as ()=>Promise<any>)(); this.browser=await pw.chromium.launch({headless:false}); this.page=await this.browser.newPage(); await this.page.goto(this.startUrl);}
 async observe():Promise<AlphaObservation>{await this.ensure();const title=await this.page.title(),url=this.page.url(),text=await this.page.locator('body').innerText().catch(()=>''),elements=await this.page.locator('button,input,textarea,select,a,[role]').evaluateAll((els:any[])=>els.slice(0,100).map((e,i)=>({ref:`e${i+1}`,role:e.getAttribute('role')||e.tagName.toLowerCase(),label:e.getAttribute('aria-label')||e.getAttribute('name')||e.innerText||'',selector:e.id?`#${e.id}`:`${e.tagName.toLowerCase()}:nth-of-type(${i+1})`}))); return {capturedAt:new Date().toISOString(),title,url,summary:text.slice(0,500),elements,textPreview:text.slice(0,2000)};}
 async execute(action:AlphaPlan,signal?:AbortSignal){await this.ensure();if(signal?.aborted)throw new Error('aborted');const a=action.args as any; switch(action.tool){case'navigate':if(!/^https?:\/\//i.test(a.url))throw new Error('only http/https URLs');await this.page.goto(a.url);break;case'click':await this.page.locator(a.selector||`text=${a.text||''}`).click();break;case'fill':await this.page.locator(a.selector||`[aria-label="${a.label}"]`).fill(String(a.value??''));break;case'scroll':await this.page.mouse.wheel(0,(a.direction==='up'?-1:1)*Number(a.amount||500));break;case'press_key':await this.page.keyboard.press(String(a.key));break;case'noop':break;default:throw new Error('tool not allowed');}return this.observe();}
 async close(){await this.browser?.close();}
}
export class DesktopAlphaExecutor implements AlphaExecutor { readonly file='/tmp/openfob-collab-doc.txt'; private child?:ChildProcess; constructor(){ }
 private async ensure(){try{await readFile(this.file,'utf8')}catch{await mkdir(dirname(this.file),{recursive:true});await writeFile(this.file,'OpenFob 协作文档\n请在此编辑。\n')} await run('open',['-a','TextEdit',this.file]);}
 private async osa(script:string,signal?:AbortSignal){if(signal?.aborted)throw new Error('aborted');const p=execFile('osascript',['-e',script]);this.child=p;if(signal)signal.addEventListener('abort',()=>p.kill('SIGKILL'),{once:true});const out=await new Promise<string>((res,rej)=>{let s='';p.stdout?.on('data',d=>s+=d);p.once('error',rej);p.once('exit',(c)=>c===0?res(s.trim()):rej(new Error(`osascript exit ${c}`)));});this.child=undefined;return out;}
 async observe(){await this.ensure();const text=await readFile(this.file,'utf8');const title='openfob-collab-doc.txt';return {capturedAt:new Date().toISOString(),title,url:'file://'+this.file,summary:text.slice(0,500),elements:[],textPreview:text};}
 async execute(action:AlphaPlan,signal?:AbortSignal){await this.ensure();const a=action.args as any;let text=await readFile(this.file,'utf8');switch(action.tool){case'set_text':text=String(a.text??'');break;case'append_text':text+=String(a.text??'');break;case'replace_text':text=text.split(String(a.find??'')).join(String(a.replace??''));break;case'clear_text':text='';break;case'noop':break;default:throw new Error('tool not allowed');}await writeFile(this.file,text);await this.osa(`tell application "TextEdit" to activate`,signal);return this.observe();}
 async close(){this.child?.kill('SIGKILL');}
}
export function createAlphaExecutor(mode:ExecutorMode,url?:string):AlphaExecutor{return mode==='browser'?new BrowserAlphaExecutor(url):new DesktopAlphaExecutor();}
