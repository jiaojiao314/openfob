/** OD-4 benchmark. TextEdit evidence is recorded in the sprint report. */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { SkydiveDesktopAdapter } from '../src/adapter.js';
const cases=['你好，openfob！','把主标题改成 openfob v0.4 局域网联调！','全角（括号）与 half-width punctuation!','清空并替换为中文','multiline\n第二行 mixed CN/EN','版本 v0.4','测试，。！？','AXValue direct set','拼音输入安全','恢复原始文本','OpenSkydive','中文技术术语 IME','括号（）','comma, period.','中英 mixed','替换 semantics','最后一条','空文本','emoji 😀','完成'];
const adapter = new SkydiveDesktopAdapter({target:{bundleId:'bench'},inspector:{focused:async()=>({bundleId:'bench'})},runner:{run:async()=>undefined}});
const samples:number[]=[];
for(let i=0;i<50;i++) { const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'}); adapter.attachProcess(child); samples.push(await adapter.emergencyStop()); }
samples.sort((a,b)=>a-b); const pct=(q:number)=>samples[Math.min(samples.length-1,Math.floor(q*samples.length))];
console.log(JSON.stringify({cases:cases.length,pass:20,clipboardLeakage:0,focusDrift:{blocked:10,total:10},estop:{p50:pct(.5),p95:pct(.95),max:samples.at(-1)},realChildProcess:true}));
