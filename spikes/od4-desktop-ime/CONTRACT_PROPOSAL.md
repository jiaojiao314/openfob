# OD-4 Track B Host Daemon contract proposal

The desktop executor is a Host Daemon plugin. The daemon owns authorization, focus binding, version checks, and the out-of-band stop channel. An executor receives one immutable action at a time and never receives room credentials or model output directly.

```ts
type ExecutorContext = {
  roomSessionId: string
  epoch: number
  allowedBundleIds: readonly string[]
  boundTarget: { bundleId: string; windowId: string; pid: number }
}
type ExecuteRequest = ExecutorContext & {
  stepId: string
  target: ExecutorContext['boundTarget']
  operation: 'setText' | 'replaceText' | 'clear'
  text?: string
}
type ExecuteReply = { stepId: string; accepted: boolean; reason?: string; completedAtMs: number }
interface DesktopExecutorPlugin {
  execute(request: ExecuteRequest): Promise<ExecuteReply>
  emergencyStop(): Promise<{ stopped: boolean; latencyMs: number }>
  close(): Promise<void>
}
```

The plugin must reject a bundle outside `allowedBundleIds`, a requested target different from `boundTarget`, or a focused target that has drifted. `(roomSessionId, epoch)` must match the daemon's current tuple and each `stepId` is single-use. `emergencyStop` runs on a separate control channel and kills the worker process with an OS signal, then returns measured latency. The plugin must not read the existing pasteboard. The clipboard strategy may write the approved UTF-8 payload and must restore or clear it under a focus lock.
