import { spawn, type ChildProcess } from 'node:child_process';
import { SkydiveWhitelist, WhitelistError } from './whitelist.js';
export interface TargetWindow { bundleId: string; windowId?: number|string; windowTitle?: string; }
export interface WindowInspector { focused(): Promise<TargetWindow|null>; }
export interface ActRunner { run(line: string): Promise<unknown>; }
export interface ModifierReleaser { releaseAll(): Promise<void>|void; }
export interface AdapterOptions { target: TargetWindow; inspector: WindowInspector; runner: ActRunner; release?: ModifierReleaser; spawnProcess?: () => ChildProcess; }
export class SkydiveDesktopAdapter {
 private room?: string; private epoch = -1; private lastStep = -1; private stopped = false; private needsObserve = false; private child?: ChildProcess;
 readonly whitelist = new SkydiveWhitelist();
 constructor(private options: AdapterOptions) {}
 async observe(roomSessionId = this.room ?? '', epoch = this.epoch) { this.room = roomSessionId; this.epoch = epoch; this.needsObserve = false; this.whitelist.observe(); return this.options.inspector.focused(); }
 async act(roomSessionId: string, epoch: number, stepId: number, line: string) {
  if (this.needsObserve) throw new WhitelistError('REOBSERVE_REQUIRED','fresh observe required after stop');
  if (this.room !== undefined && (roomSessionId !== this.room || epoch < this.epoch)) throw new WhitelistError('EPOCH_REJECTED','room session or epoch is stale');
  if (stepId <= this.lastStep) throw new WhitelistError('STEP_REPLAY','stepId already executed');
  const focused = await this.options.inspector.focused();
  if (!focused || focused.bundleId !== this.options.target.bundleId || (this.options.target.windowId !== undefined && focused.windowId !== this.options.target.windowId) || (this.options.target.windowTitle !== undefined && focused.windowTitle !== this.options.target.windowTitle)) throw new WhitelistError('FOCUS_DRIFT_REJECTED','bound target is not focused');
  this.whitelist.authorize('act',{line}); this.room = roomSessionId; this.epoch = epoch; this.lastStep = stepId; return this.options.runner.run(line);
 }
 stop() { this.whitelist.stop(); this.stopped = true; this.needsObserve = true; this.options.release?.releaseAll(); }
 async emergencyStop() {
  const started = performance.now();
  const child = this.child;
  if (child && !child.killed) {
   await new Promise<void>((resolve) => {
    let settled = false; const done = () => { if (!settled) { settled = true; resolve(); } };
    child.once('exit', done); child.kill('SIGKILL'); setTimeout(done, 1000).unref();
   });
  }
  this.options.release?.releaseAll(); this.child = undefined;
  return performance.now() - started;
 }
 attachProcess(child: ChildProcess) { this.child = child; }
}
