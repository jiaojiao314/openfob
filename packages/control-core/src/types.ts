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
}

export type ControlBroadcastEvent =
  | MemberAdmittedEvent
  | HostTransferEvent
  | GrantChangedEvent
  | ProposalApprovedEvent
  | StopRequestEvent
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
