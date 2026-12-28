export type Version = { roomSessionId: string; epoch: number };
export type TargetBinding = { bundleId: string; windowId: string; pid: number };
export type DesktopAction = { stepId: string; version: Version; target: TargetBinding; kind: string; payload?: unknown };
export type StrategyResult = { ok: boolean; output?: string; reason?: string; risks: string[] };
export interface ImeStrategy { readonly name: string; evaluate(input: string, context?: { focused: boolean; undoVerified?: boolean }): StrategyResult; }
