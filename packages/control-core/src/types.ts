import type {
  ParseIntentResult,
  SnapshotDataEnvelope,
  TrackASemanticIntent,
} from '@openfob/model-gateway';

export type RoomMode = 'observing' | 'directed' | 'discussing' | 'host_transfer_pending';

export type TaskState =
  | 'idle'
  | 'drafting'
  | 'awaiting_approval'
  | 'pending_commit'
  | 'executing'
  | 'stopping'
  | 'paused'
  | 'unknown';

export type MemberRole = 'owner' | 'participant';

export type HostTransferAction = 'request' | 'accept' | 'cancel' | 'reclaim';

export type ProposalStatus =
  | 'draft'
  | 'approved'
  | 'executing'
  | 'executed'
  | 'invalidated'
  | 'cancelled';

export interface ProposalItem {
  itemId: string;
  track: 'browser' | 'desktop';
  intent: string;
  target: string;
  expectedOld?: string;
  value?: string;
  risk: 'L0' | 'L1' | 'L1_PRIME';
  sourceTurns: string[];
}

export interface ProposalRecord {
  proposalId: string;
  roomId: string;
  revision: number;
  roomSessionId: string;
  epoch: number;
  approverMemberId: string;
  ownerVerified: boolean;
  items: ProposalItem[];
  status: ProposalStatus;
  invalidatedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemberRecord {
  memberId: string;
  roomId: string;
  userId: string;
  deviceId: string;
  nickname: string;
  role: MemberRole;
  admitted: boolean;
  canBeDirected: boolean;
  removed: boolean;
  connected: boolean;
  tokenHash: string;
  tokenIssuedAt: string;
  disconnectedAt: string | null;
  admittedAt: string | null;
  removedAt: string | null;
}

export interface PublicMemberView {
  memberId: string;
  userId: string;
  deviceId: string;
  nickname: string;
  role: MemberRole;
  admitted: boolean;
  canBeDirected: boolean;
  removed: boolean;
  connected: boolean;
  admittedAt: string | null;
  removedAt: string | null;
  disconnectedAt: string | null;
}

export interface PairingCodeRecord {
  code: string;
  daemonId: string;
  roomId: string;
  createdAt: string;
  expiresAt: string;
  consumed: boolean;
  consumedAt: string | null;
  failedAttempts: number;
}

export interface DeviceCredentialRecord {
  deviceId: string;
  daemonId: string;
  roomId: string;
  ownerMemberId: string;
  tokenHash: string;
  issuedAt: string;
  revoked: boolean;
}

export interface PendingHostTransfer {
  transferId: string;
  fromMemberId: string;
  toMemberId: string;
  requestedAt: string;
  expiresAt: string;
  previousMode: Exclude<RoomMode, 'host_transfer_pending'>;
  epoch: number;
}

export interface RoomRecord {
  roomId: string;
  roomSessionId: string;
  epoch: number;
  mode: RoomMode;
  taskState: TaskState;
  ownerMemberId: string | null;
  hostMemberId: string | null;
  grantHolderMemberId: string | null;
  grantExpiresAt: string | null;
  pendingGrantHolderMemberId: string | null;
  pendingGrantTtlMs: number | null;
  pendingStopId: string | null;
  stopAckReceived: boolean;
  reobservedAfterStop: boolean;
  pendingTransfer: PendingHostTransfer | null;
  highSensitivityMode: boolean;
  daemonId: string | null;
  daemonConnected: boolean;
  daemonLastHeartbeatAt: string | null;
  livekitRoomName: string;
  livekitRoomGeneration: number;
  inviteToken: string;
  createdAt: string;
  updatedAt: string;
}

export interface RoomSnapshot {
  roomId: string;
  roomSessionId: string;
  epoch: number;
  mode: RoomMode;
  taskState: TaskState;
  ownerMemberId: string | null;
  hostMemberId: string | null;
  grantHolderMemberId: string | null;
  grantExpiresAt: string | null;
  pendingGrantHolderMemberId: string | null;
  pendingStopId: string | null;
  stopAckReceived: boolean;
  reobservedAfterStop: boolean;
  pendingTransfer: PendingHostTransfer | null;
  highSensitivityMode: boolean;
  daemonId: string | null;
  daemonConnected: boolean;
  livekitRoomName: string;
  livekitRoomGeneration: number;
  members: PublicMemberView[];
  proposals: ProposalRecord[];
}

export interface AuditEventRecord {
  id: number;
  eventType: string;
  roomId: string;
  roomSessionId: string;
  epoch: number;
  actorId: string | null;
  targetId: string | null;
  outcome: 'ok' | 'rejected' | 'dropped' | 'system';
  reason: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

// ============================================================================
// Control Event Contracts (v0.4 §11)
// ============================================================================

export interface MemberAdmittedEvent {
  type: 'member.admitted';
  roomSessionId: string;
  memberId: string;
  byOwner: string;
  canBeDirected: boolean;
  epoch: number;
}

export interface HostTransferEvent {
  type: 'host.transfer';
  roomSessionId: string;
  action: HostTransferAction;
  from: string;
  to: string;
  epoch: number;
  transferId?: string;
}

export interface GrantChangedEvent {
  type: 'grant.changed';
  roomSessionId: string;
  holder: string | null;
  epoch: number;
  expires: string | null;
}

export interface TurnFinalInput {
  turnId: string;
  roomSessionId: string;
  trackSid: string;
  sender: string;
  startedEpoch: number;
  epoch: number;
  mode: RoomMode;
  text: string;
}

export interface TurnFinalResult {
  accepted: boolean;
  turnId: string;
  roomSessionId: string;
  epoch: number;
  sender: string;
  text: string;
  dropReason?: string;
}

export interface ProposalApprovedEvent {
  type: 'proposal.approved';
  roomSessionId: string;
  proposalId: string;
  revision: number;
  items: ProposalItem[];
  approver: string;
  ownerVerified: boolean;
  epoch: number;
}

export interface StopRequestEvent {
  type: 'stop.request';
  roomSessionId: string;
  stopId: string;
  epoch: number;
  by: string;
  reason: string;
}

export interface StopAckInput {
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
  blockedAtMs?: number;
  localBlockLatencyMs?: number;
  browserAlive?: boolean;
}

export interface StopAckBroadcastEvent {
  type: 'stop.ack';
  roomSessionId: string;
  stopId: string;
  epoch: number;
  by: string;
  lastStep: StopAckInput['lastStep'];
  inFlight: StopAckInput['inFlight'];
  state: 'paused';
  staysPaused: boolean;
  blockedAtMs?: number;
  localBlockLatencyMs?: number;
  browserAlive?: boolean;
}

export interface OwnerResumedEvent {
  type: 'owner.resumed';
  roomSessionId: string;
  epoch: number;
  byOwner: string;
}

export interface EpochSyncEvent {
  type: 'epoch.sync';
  roomSessionId: string;
  epoch: number;
  reason: string;
}

export interface ObserveRequestEvent {
  type: 'observe.request';
  roomSessionId: string;
  epoch: number;
  stopId: string;
}

export interface ObserveAckInput {
  roomSessionId: string;
  epoch: number;
  stopId: string;
  frameId: number;
  pageUrl?: string;
  snapshot?: SnapshotDataEnvelope;
}

// ============================================================================
// Daemon Execution & Receipt-Loss Recovery RPC Contracts (v0.4 §09 & §11)
// ============================================================================

export interface DaemonObserveRequestMessage {
  type: 'daemon.observe.request';
  requestId: string;
  roomSessionId: string;
  epoch: number;
}

export interface DaemonObserveResponseMessage {
  type: 'daemon.observe.response';
  requestId: string;
  roomSessionId: string;
  epoch: number;
  ok: boolean;
  observation?: SnapshotDataEnvelope;
  error?: string;
}

export interface DaemonStepRequestMessage {
  type: 'step.request';
  roomSessionId: string;
  runId: string;
  stepId: string;
  epoch: number;
  track: 'browser';
  frameId?: number;
  workspaceUrl?: string;
  payload: Record<string, unknown>;
}

export interface DaemonStepResultMessage {
  type: 'step.result';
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

export interface DaemonStepStatusRequestMessage {
  type: 'step.status.request';
  requestId: string;
  roomSessionId: string;
  epoch: number;
  stepId: string;
}

export interface DaemonStepStatusResponseMessage {
  type: 'step.status.response';
  requestId: string;
  roomSessionId: string;
  epoch: number;
  stepId: string;
  found: boolean;
  status: 'executing' | 'succeeded' | 'failed' | 'unknown' | 'not_found';
  result: Omit<DaemonStepResultMessage, 'type'> | null;
  observation: SnapshotDataEnvelope | null;
  error?: string;
}

export interface DirectedCommandOptions {
  /** Override stepId for deterministic tests. */
  stepId?: string;
  /** Override runId for grouping steps. */
  runId?: string;
  /** Timeout waiting for `step.result` before triggering receipt-loss recovery (default 4000ms). */
  stepResultTimeoutMs?: number;
  /** Optional delay inserted after parse and before step.request dispatch (for mid-planning e-stop tests). */
  beforeDispatchDelayMs?: number;
  /** Optional slow-typing flag passed to `set_text` for mid-execution e-stop tests. */
  slowly?: boolean;
}

export interface DirectedCommandResult {
  turnResult: TurnFinalResult;
  status:
    | 'turn_dropped'
    | 'clarify'
    | 'rejected_l2'
    | 'aborted_before_dispatch'
    | 'succeeded'
    | 'recovered_succeeded'
    | 'failed'
    | 'unknown_paused';
  stepId?: string;
  intent?: TrackASemanticIntent;
  parseResult?: ParseIntentResult;
  stepResult?: Omit<DaemonStepResultMessage, 'type'> | null;
  receiptRecovered?: boolean;
  duplicateDispatches: number;
  reason?: string;
  timingsMs: {
    observeMs?: number;
    parseMs?: number;
    executeMs?: number;
    recoveryMs?: number;
    totalMs: number;
  };
}

export type ControlBroadcastEvent =
  | MemberAdmittedEvent
  | HostTransferEvent
  | GrantChangedEvent
  | ProposalApprovedEvent
  | StopRequestEvent
  | StopAckBroadcastEvent
  | OwnerResumedEvent
  | EpochSyncEvent
  | ObserveRequestEvent
  | {
      type: 'turn.final.accepted';
      roomSessionId: string;
      epoch: number;
      turnId: string;
      sender: string;
      text: string;
    }
  | {
      type: 'turn.final.dropped';
      roomSessionId: string;
      epoch: number;
      turnId: string;
      sender: string;
      reason: string;
    }
  | {
      type: 'room.state';
      snapshot: RoomSnapshot;
    };

export class ControlCoreError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ControlCoreError';
    this.code = code;
    this.details = details;
  }
}
