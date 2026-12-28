import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { DesktopAction, TargetBinding, Version } from './types.js';

export type AdapterOptions = { allowedBundleIds: readonly string[]; boundTarget: TargetBinding; currentVersion: Version; focusedTarget?: TargetBinding };
export class GuardError extends Error { constructor(public readonly code: string, message: string) { super(message); this.name = 'GuardError'; } }

export class DesktopExecutorAdapter {
  private readonly seen = new Set<string>();
  private version: Version;
  private focused: TargetBinding;
  private child?: ChildProcess;
  constructor(private readonly options: AdapterOptions) { this.version = { ...options.currentVersion }; this.focused = options.focusedTarget ?? options.boundTarget; }
  setFocusedTarget(target: TargetBinding): void { this.focused = target; }
  setVersion(version: Version): void {
    if (version.roomSessionId !== this.version.roomSessionId || version.epoch < this.version.epoch) throw new GuardError('stale-epoch', 'version is not monotonic for this room session');
    this.version = { ...version };
  }
  private guard(action: DesktopAction): void {
    if (!this.options.allowedBundleIds.includes(action.target.bundleId)) throw new GuardError('bundle-not-allowlisted', 'bundle id is not allowlisted');
    const expected = this.options.boundTarget;
    const same = (a: TargetBinding, b: TargetBinding) => a.bundleId === b.bundleId && a.windowId === b.windowId && a.pid === b.pid;
    if (!same(action.target, expected) || !same(this.focused, expected)) throw new GuardError('target-drift', 'focused or requested target differs from bound target');
    if (action.version.roomSessionId !== this.version.roomSessionId || action.version.epoch !== this.version.epoch) throw new GuardError('stale-epoch', 'action version does not match current version');
    if (this.seen.has(action.stepId)) throw new GuardError('duplicate-step', 'stepId was already consumed');
  }
  execute(action: DesktopAction): { accepted: true; stepId: string } { this.guard(action); this.seen.add(action.stepId); return { accepted: true, stepId: action.stepId }; }
  async startWorker(): Promise<void> { if (this.child && !this.child.killed) return; const worker = fileURLToPath(new URL('./estop-worker.js', import.meta.url)); this.child = fork(worker, [], { stdio: 'ignore' }); await new Promise<void>((resolve, reject) => { this.child!.once('spawn', () => resolve()); this.child!.once('error', reject); }); }
  async estop(): Promise<number> { await this.startWorker(); const child = this.child!; const start = process.hrtime.bigint(); child.kill('SIGKILL'); await new Promise<void>((resolve) => child.once('exit', () => resolve())); return Number(process.hrtime.bigint() - start) / 1e6; }
}
