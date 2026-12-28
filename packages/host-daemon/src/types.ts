import type { TrackAIntent } from '@openfob/executor-playwright-mcp';

export type DaemonGateState = 'active' | 'paused';

export type StepStatus = 'executing' | 'succeeded' | 'failed' | 'unknown';

export interface SessionRecord {
  roomSessionId: string;
  epoch: number;
  state: DaemonGateState;
  updatedAt: string;
}

export interface StepRequest {
  roomSessionId: string;
  runId: string;
  stepId: string;
  epoch: number;
  track: 'browser';
  frameId?: number;
  workspaceUrl?: string;
  payload: TrackAIntent;
}

export interface StepResult {
  stepId: string;
  runId: string;
  roomSessionId: string;
  epoch: number;
  status: 'succeeded' | 'failed' | 'unknown';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  snapshotId?: string;
  frameId?: number;
  readbackVerified?: boolean;
  deduplicated?: boolean;
  reason?: string;
}

export interface StopRequest {
  roomSessionId: string;
  stopId: string;
  epoch: number;
  by: string;
  reason?: string;
}

export interface StopAck {
  roomSessionId: string;
  stopId: string;
  epoch: number;
  by: string;
  lastStep: {
    stepId: string;
    status: 'succeeded' | 'failed' | 'unknown';
  } | null;
  inFlight: {
    stepId: string;
    aborted: boolean;
    killedMcpPid: number | null;
  } | null;
  state: 'paused';
  blockedAtMs: number;
  localBlockLatencyMs: number;
  browserAlive: boolean;
}
