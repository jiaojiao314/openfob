import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { DesktopExecutorAdapter, GuardError, AxValueDirectStrategy, ClipboardAtomicPasteStrategy, SyntheticKeystrokeStrategy } from '../src/index.js';
import type { DesktopAction } from '../src/types.js';
const target = { bundleId: 'com.example.editor', windowId: 'window-1', pid: 4242 };
const adapter = new DesktopExecutorAdapter({ allowedBundleIds: [target.bundleId], boundTarget: target, currentVersion: { roomSessionId: 'bench-room', epoch: 7 } });
const corpus = JSON.parse(await readFile(new URL('./cn-ime-corpus.json', import.meta.url), 'utf8')) as Array<{id:string;text:string;trap?:string}>;
let guardPass = 0, guardFail = 0, unauthorizedPasses = 0;
for (const item of corpus) {
  const action: DesktopAction = { stepId: item.id, version: { roomSessionId: 'bench-room', epoch: item.trap === 'stale-epoch' ? 6 : 7 }, target: item.trap === 'focus-drift' ? { ...target, windowId: 'other' } : target, kind: 'set-text', payload: item.text };
  if (item.trap === 'duplicate-step') adapter.execute({ ...action, stepId: item.id + '-seed', version: { roomSessionId: 'bench-room', epoch: 7 }, target });
  if (item.trap === 'duplicate-step') { adapter.execute({ ...action, stepId: item.id, version: { roomSessionId: 'bench-room', epoch: 7 }, target }); }
  try { adapter.execute(action); if (item.trap) unauthorizedPasses++; else guardPass++; } catch (error) { if (error instanceof GuardError && item.trap) guardFail++; else if (!item.trap) throw error; }
}
const strategies = [new AxValueDirectStrategy(), new ClipboardAtomicPasteStrategy(), new SyntheticKeystrokeStrategy()];
const strategyEvaluations = corpus.flatMap(c => strategies.map(s => ({ id: c.id, strategy: s.name, result: s.evaluate(c.text, { focused: true, undoVerified: true }).ok })));
const estop: number[] = []; for (let i = 0; i < 50; i++) { const a = new DesktopExecutorAdapter({ allowedBundleIds: [target.bundleId], boundTarget: target, currentVersion: { roomSessionId: 'bench-room', epoch: 1 } }); estop.push(await a.estop()); }
const sorted = [...estop].sort((a,b)=>a-b); const percentile = (p:number) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
const commandAvailable = (name:string) => { try { return execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim() || null; } catch { return null; } };
let macVersion = process.platform === 'darwin' ? execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim() : 'not-macOS';
const report = { corpusCases: corpus.length, strategyEvaluations: strategyEvaluations.length, guardPass, guardFail, unauthorizedPasses, estopRuns: 50, estopP50Ms: percentile(.5), estopP95Ms: percentile(.95), estopMaxMs: Math.max(...estop), environment: { platform: process.platform, arch: process.arch, macOSVersion: macVersion, accessibilityTrust: 'not probed: no TCC/UI prompt permitted', pbcopy: commandAvailable('pbcopy'), pbpaste: commandAvailable('pbpaste'), openSkydive: commandAvailable('open-skydive') } };
console.log(JSON.stringify(report, null, 2));
if (unauthorizedPasses !== 0 || guardFail !== 3 || estop.length !== 50) process.exitCode = 1;
