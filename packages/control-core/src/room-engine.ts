import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { LiveKitRoomAdapter, type MintedRoomToken } from './livekit.js';
import { ControlCoreStore } from './store.js';
import {
  ControlCoreError,
  type AuditEventRecord,
  type ControlBroadcastEvent,
  type DeviceCredentialRecord,
  type GrantChangedEvent,
  type HostTransferAction,
  type HostTransferEvent,
  type MemberAdmittedEvent,
  type MemberRecord,
  type ObserveAckInput,
  type ObserveRequestEvent,
  type PairingCodeRecord,
  type PendingHostTransfer,
  type ProposalApprovedEvent,
  type ProposalItem,
  type ProposalRecord,
  type PublicMemberView,
  type RoomMode,
  type RoomRecord,
  type RoomSnapshot,
  type StopAckInput,
  type StopRequestEvent,
  type TaskState,
  type TurnFinalInput,
  type TurnFinalResult,
} from './types.js';

export interface ControlCoreOptions {
  dbPath: string;
  livekit?: LiveKitRoomAdapter;
  now?: () => number;
  /** Pairing code validity window (default 120,000 ms). */
  pairingCodeTtlMs?: number;
  /** Max failed pairing attempts per clientKey within window (default 5). */
  pairingMaxFailures?: number;
  /** Pairing failure rate-limit window (default 60,000 ms). */
  pairingRateWindowMs?: number;
  /** Host transfer pending timeout (v0.4 §06: default 15,000 ms). */
  hostTransferTimeoutMs?: number;
  /** Host disconnect grace period before returning host to owner (v0.4 §06: default 30,000 ms). */
  hostDisconnectGraceMs?: number;
  /** Default command grant TTL (default 300,000 ms). */
  defaultGrantTtlMs?: number;
  /** Server-driven L1' pending_commit cancel window (v0.4 §06/§09: default 2,000 ms). */
  pendingCommitWindowMs?: number;
  /** Host Daemon heartbeat loss timeout (v0.4 §11: default 3,000 ms). */
  daemonHeartbeatTimeoutMs?: number;
  /** Non-owner emergency stop max triggers per window (v0.4 §12: default 3 per 10s). */
  emergencyStopRateLimitCount?: number;
  emergencyStopRateLimitWindowMs?: number;
}

type StopBarrierPurpose =
  | 'GRANT_HANDOFF'
  | 'HOST_CHANGE'
  | 'EMERGENCY_STOP'
  | 'OWNER_OFFLINE'
  | 'HOST_DISCONNECT_TIMEOUT'
  | 'MEMBER_REMOVED'
  | 'USER_DEVICE_SUPERSEDED'
  | 'MODE_CHANGE'
  | 'HOLDER_OFFLINE';

interface PendingCommitContext {
  commitId: string;
  roomId: string;
  roomSessionId: string;
  epoch: number;
  turnId: string;
  timer: NodeJS.Timeout;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function randomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function generateSixDigitCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

function toPublicMember(member: MemberRecord): PublicMemberView {
  return {
    memberId: member.memberId,
    userId: member.userId,
    deviceId: member.deviceId,
    nickname: member.nickname,
    role: member.role,
    admitted: member.admitted,
    canBeDirected: member.canBeDirected,
    removed: member.removed,
    connected: member.connected,
    admittedAt: member.admittedAt,
    removedAt: member.removedAt,
    disconnectedAt: member.disconnectedAt,
  };
}

export class ControlCoreEngine extends EventEmitter {
  readonly store: ControlCoreStore;
  readonly livekit: LiveKitRoomAdapter;

  private readonly now: () => number;
  private readonly pairingCodeTtlMs: number;
  private readonly pairingMaxFailures: number;
  private readonly pairingRateWindowMs: number;
  private readonly hostTransferTimeoutMs: number;
  private readonly hostDisconnectGraceMs: number;
  private readonly defaultGrantTtlMs: number;
  private readonly pendingCommitWindowMs: number;
  private readonly daemonHeartbeatTimeoutMs: number;
  private readonly emergencyStopRateLimitCount: number;
  private readonly emergencyStopRateLimitWindowMs: number;

  private readonly pairingFailures = new Map<string, number[]>();
  private readonly emergencyStopHits = new Map<string, number[]>();
  private readonly hostTransferTimers = new Map<string, NodeJS.Timeout>();
  private readonly hostDisconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly daemonHeartbeatTimers = new Map<string, NodeJS.Timeout>();
  private readonly stopBarrierPurpose = new Map<string, StopBarrierPurpose>();
  private readonly pendingCommits = new Map<string, PendingCommitContext>();

  constructor(options: ControlCoreOptions) {
    super();
    this.store = new ControlCoreStore(options.dbPath);
    this.livekit = options.livekit ?? new LiveKitRoomAdapter();
    this.now = options.now ?? (() => Date.now());
    this.pairingCodeTtlMs = options.pairingCodeTtlMs ?? 120_000;
    this.pairingMaxFailures = options.pairingMaxFailures ?? 5;
    this.pairingRateWindowMs = options.pairingRateWindowMs ?? 60_000;
    this.hostTransferTimeoutMs = options.hostTransferTimeoutMs ?? 15_000;
    this.hostDisconnectGraceMs = options.hostDisconnectGraceMs ?? 30_000;
    this.defaultGrantTtlMs = options.defaultGrantTtlMs ?? 300_000;
    this.pendingCommitWindowMs = options.pendingCommitWindowMs ?? 2_000;
    this.daemonHeartbeatTimeoutMs = options.daemonHeartbeatTimeoutMs ?? 3_000;
    this.emergencyStopRateLimitCount = options.emergencyStopRateLimitCount ?? 3;
    this.emergencyStopRateLimitWindowMs = options.emergencyStopRateLimitWindowMs ?? 10_000;

    this.recoverRoomsOnStartup();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private mintRoomSessionId(): string {
    return `rs_${this.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  }

  /**
   * On control-plane startup / restart (v0.4 §09):
   * Every existing room loaded from SQLite receives a brand-new `roomSessionId`,
   * monotonically advances its persisted `epoch` (never resets to 0/1),
   * pauses execution, clears volatile grants/transfers, and invalidates unexecuted proposals.
   */
  private recoverRoomsOnStartup(): void {
    const rooms = this.store.listRooms();
    for (const room of rooms) {
      const previousRoomSessionId = room.roomSessionId;
      const previousEpoch = room.epoch;
      const nextRoomSessionId = this.mintRoomSessionId();
      const nextEpoch = previousEpoch + 1;
      const nowIso = this.nowIso();

      this.store.runInTransaction(() => {
        const invalidatedIds = this.store.invalidateUnexecutedProposals(
          room.roomId,
          'SERVER_RESTARTED',
          nowIso,
        );

        const updated: RoomRecord = {
          ...room,
          roomSessionId: nextRoomSessionId,
          epoch: nextEpoch,
          mode: 'observing',
          taskState: 'paused',
          grantHolderMemberId: null,
          grantExpiresAt: null,
          pendingGrantHolderMemberId: null,
          pendingGrantTtlMs: null,
          pendingStopId: null,
          stopAckReceived: true,
          reobservedAfterStop: true,
          pendingTransfer: null,
          daemonConnected: false,
          updatedAt: nowIso,
        };
        this.store.saveRoom(updated);
        this.store.recordAudit({
          eventType: 'room.session_restarted',
          roomId: room.roomId,
          roomSessionId: nextRoomSessionId,
          epoch: nextEpoch,
          actorId: 'system',
          outcome: 'system',
          reason: 'CONTROL_SERVER_RESTARTED',
          detail: {
            previousRoomSessionId,
            newRoomSessionId: nextRoomSessionId,
            previousEpoch,
            newEpoch: nextEpoch,
            invalidatedProposalIds: invalidatedIds,
          },
          createdAt: nowIso,
        });
      });
    }
  }

  private emitControl(roomId: string, event: ControlBroadcastEvent): void {
    this.emit('control-event', { roomId, event });
  }

  private requireRoom(roomId: string): RoomRecord {
    const room = this.store.getRoom(roomId);
    if (!room) {
      throw new ControlCoreError('ROOM_NOT_FOUND', `Room "${roomId}" does not exist.`);
    }
    return room;
  }

  private assertRoomSession(
    room: RoomRecord,
    roomSessionId: string,
    eventType: string,
    actorId: string | null,
    targetId?: string | null,
  ): void {
    if (roomSessionId !== room.roomSessionId) {
      this.store.recordAudit({
        eventType,
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId,
        targetId: targetId ?? null,
        outcome: 'dropped',
        reason: 'ROOM_SESSION_MISMATCH',
        detail: { providedRoomSessionId: roomSessionId, activeRoomSessionId: room.roomSessionId },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'ROOM_SESSION_MISMATCH',
        `Stale roomSessionId "${roomSessionId}"; active session is "${room.roomSessionId}".`,
      );
    }
  }

  private assertActiveMember(
    room: RoomRecord,
    memberId: string,
    eventType: string,
  ): MemberRecord {
    const member = this.store.getMember(memberId);
    if (!member || member.roomId !== room.roomId) {
      this.store.recordAudit({
        eventType,
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: memberId,
        outcome: 'rejected',
        reason: 'MEMBER_NOT_FOUND',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('MEMBER_NOT_FOUND', `Member "${memberId}" is not in room "${room.roomId}".`);
    }
    if (member.removed) {
      this.store.recordAudit({
        eventType,
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: memberId,
        outcome: 'rejected',
        reason: 'MEMBER_REMOVED',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('MEMBER_REMOVED', `Member "${memberId}" has been removed from this room.`);
    }
    return member;
  }

  // ==========================================================================
  // 1. Pairing (OD-3: 6-digit one-time pairing code + long-lived device cred)
  // ==========================================================================

  requestPairingCode(params: { daemonId: string; roomId?: string }): {
    code: string;
    roomId: string;
    daemonId: string;
    expiresAt: string;
  } {
    const roomId = params.roomId ?? randomId('room');
    const createdAtMs = this.now();
    const createdAt = new Date(createdAtMs).toISOString();
    const expiresAt = new Date(createdAtMs + this.pairingCodeTtlMs).toISOString();

    let code = generateSixDigitCode();
    let attempts = 0;
    while (this.store.getPairingCode(code) !== null && attempts < 20) {
      code = generateSixDigitCode();
      attempts += 1;
    }

    const record: PairingCodeRecord = {
      code,
      daemonId: params.daemonId,
      roomId,
      createdAt,
      expiresAt,
      consumed: false,
      consumedAt: null,
      failedAttempts: 0,
    };
    this.store.insertPairingCode(record);

    const existingRoom = this.store.getRoom(roomId);
    this.store.recordAudit({
      eventType: 'pairing.code_issued',
      roomId,
      roomSessionId: existingRoom?.roomSessionId ?? 'unpaired',
      epoch: existingRoom?.epoch ?? 0,
      actorId: params.daemonId,
      outcome: 'ok',
      detail: { daemonId: params.daemonId, expiresAt },
      createdAt,
    });

    return { code, roomId, daemonId: params.daemonId, expiresAt };
  }

  private checkAndRecordPairingFailure(
    clientKey: string,
    roomId: string,
    reason: string,
    detail: Record<string, unknown>,
  ): never {
    const nowMs = this.now();
    const existing = (this.pairingFailures.get(clientKey) ?? []).filter(
      (ts) => nowMs - ts <= this.pairingRateWindowMs,
    );
    existing.push(nowMs);
    this.pairingFailures.set(clientKey, existing);

    const existingRoom = this.store.getRoom(roomId);
    this.store.recordAudit({
      eventType: 'pairing.rejected',
      roomId,
      roomSessionId: existingRoom?.roomSessionId ?? 'unpaired',
      epoch: existingRoom?.epoch ?? 0,
      actorId: clientKey,
      outcome: 'rejected',
      reason,
      detail: { ...detail, recentFailures: existing.length },
      createdAt: new Date(nowMs).toISOString(),
    });
    throw new ControlCoreError(reason, `Pairing failed: ${reason}`, detail);
  }

  completePairing(params: {
    code: string;
    ownerNickname: string;
    ownerUserId?: string;
    ownerDeviceId?: string;
    clientKey?: string;
  }): {
    room: RoomSnapshot;
    roomSessionId: string;
    epoch: number;
    inviteToken: string;
    ownerMember: PublicMemberView;
    ownerSessionToken: string;
    deviceCredential: {
      deviceId: string;
      daemonId: string;
      credentialToken: string;
    };
  } {
    const clientKey = params.clientKey ?? 'default';
    const nowMs = this.now();
    const recentFailures = (this.pairingFailures.get(clientKey) ?? []).filter(
      (ts) => nowMs - ts <= this.pairingRateWindowMs,
    );
    this.pairingFailures.set(clientKey, recentFailures);

    if (recentFailures.length >= this.pairingMaxFailures) {
      this.store.recordAudit({
        eventType: 'pairing.rejected',
        roomId: 'unknown',
        roomSessionId: 'unpaired',
        epoch: 0,
        actorId: clientKey,
        outcome: 'rejected',
        reason: 'PAIRING_RATE_LIMITED',
        detail: { recentFailures: recentFailures.length, limit: this.pairingMaxFailures },
        createdAt: new Date(nowMs).toISOString(),
      });
      throw new ControlCoreError(
        'PAIRING_RATE_LIMITED',
        'Too many failed pairing attempts; please wait before retrying.',
      );
    }

    if (!/^\d{6}$/.test(params.code)) {
      this.checkAndRecordPairingFailure(clientKey, 'unknown', 'PAIRING_CODE_FORMAT_INVALID', {
        codeLength: params.code.length,
      });
    }

    const codeRecord = this.store.getPairingCode(params.code);
    if (!codeRecord) {
      this.checkAndRecordPairingFailure(clientKey, 'unknown', 'PAIRING_CODE_INVALID', {});
    }
    if (codeRecord.consumed) {
      this.checkAndRecordPairingFailure(clientKey, codeRecord.roomId, 'PAIRING_CODE_REPLAYED', {
        consumedAt: codeRecord.consumedAt,
      });
    }
    if (nowMs > Date.parse(codeRecord.expiresAt)) {
      this.checkAndRecordPairingFailure(clientKey, codeRecord.roomId, 'PAIRING_CODE_EXPIRED', {
        expiresAt: codeRecord.expiresAt,
      });
    }

    const nowIso = new Date(nowMs).toISOString();
    const ownerSessionToken = randomToken();
    const deviceCredentialToken = randomToken(32);
    const deviceId = randomId('dev');
    const ownerMemberId = randomId('owner');
    const ownerUserId = params.ownerUserId ?? `user_${ownerMemberId}`;
    const ownerDeviceId = params.ownerDeviceId ?? `owner_dev_${crypto.randomBytes(4).toString('hex')}`;

    const result = this.store.runInTransaction(() => {
      this.store.markPairingCodeConsumed(codeRecord.code, nowIso);

      const existingRoom = this.store.getRoom(codeRecord.roomId);
      const nextEpoch = existingRoom ? existingRoom.epoch + 1 : 1;
      const nextRoomSessionId = this.mintRoomSessionId();
      const nextGeneration = existingRoom ? existingRoom.livekitRoomGeneration + 1 : 1;
      const inviteToken = existingRoom?.inviteToken ?? randomToken(16);

      if (existingRoom) {
        this.store.revokeDeviceCredentialsForRoom(existingRoom.roomId);
        this.store.invalidateUnexecutedProposals(existingRoom.roomId, 'ROOM_REPAIRED', nowIso);
      }

      const ownerRecord: MemberRecord = {
        memberId: ownerMemberId,
        roomId: codeRecord.roomId,
        userId: ownerUserId,
        deviceId: ownerDeviceId,
        nickname: params.ownerNickname,
        role: 'owner',
        admitted: true,
        canBeDirected: true,
        removed: false,
        connected: true,
        tokenHash: sha256Hex(ownerSessionToken),
        tokenIssuedAt: nowIso,
        disconnectedAt: null,
        admittedAt: nowIso,
        removedAt: null,
      };
      this.store.saveMember(ownerRecord);

      const roomRecord: RoomRecord = {
        roomId: codeRecord.roomId,
        roomSessionId: nextRoomSessionId,
        epoch: nextEpoch,
        mode: 'observing',
        taskState: 'idle',
        ownerMemberId,
        hostMemberId: ownerMemberId,
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingStopId: null,
        stopAckReceived: true,
        reobservedAfterStop: true,
        pendingTransfer: null,
        highSensitivityMode: existingRoom?.highSensitivityMode ?? false,
        daemonId: codeRecord.daemonId,
        daemonConnected: true,
        daemonLastHeartbeatAt: nowIso,
        livekitRoomName: this.livekit.buildRoomName(codeRecord.roomId, nextGeneration),
        livekitRoomGeneration: nextGeneration,
        inviteToken,
        createdAt: existingRoom?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      this.store.saveRoom(roomRecord);

      const credentialRecord: DeviceCredentialRecord = {
        deviceId,
        daemonId: codeRecord.daemonId,
        roomId: codeRecord.roomId,
        ownerMemberId,
        tokenHash: sha256Hex(deviceCredentialToken),
        issuedAt: nowIso,
        revoked: false,
      };
      this.store.insertDeviceCredential(credentialRecord);

      this.store.recordAudit({
        eventType: existingRoom ? 'pairing.repaired' : 'pairing.completed',
        roomId: roomRecord.roomId,
        roomSessionId: roomRecord.roomSessionId,
        epoch: roomRecord.epoch,
        actorId: ownerMemberId,
        targetId: codeRecord.daemonId,
        outcome: 'ok',
        detail: {
          deviceId,
          daemonId: codeRecord.daemonId,
          livekitRoomName: roomRecord.livekitRoomName,
        },
        createdAt: nowIso,
      });

      return { roomRecord, ownerRecord };
    });

    // Clear rate limit failures for this clientKey after valid pairing
    this.pairingFailures.delete(clientKey);
    const snapshot = this.getRoomSnapshot(result.roomRecord.roomId);

    return {
      room: snapshot,
      roomSessionId: result.roomRecord.roomSessionId,
      epoch: result.roomRecord.epoch,
      inviteToken: result.roomRecord.inviteToken,
      ownerMember: toPublicMember(result.ownerRecord),
      ownerSessionToken,
      deviceCredential: {
        deviceId,
        daemonId: codeRecord.daemonId,
        credentialToken: deviceCredentialToken,
      },
    };
  }

  authenticateDeviceCredential(credentialToken: string): {
    credential: DeviceCredentialRecord;
    room: RoomRecord;
  } {
    const hash = sha256Hex(credentialToken);
    const cred = this.store.findDeviceCredentialByTokenHash(hash);
    if (!cred || cred.revoked) {
      throw new ControlCoreError('DEVICE_CREDENTIAL_INVALID', 'Invalid or revoked device credential.');
    }
    const room = this.requireRoom(cred.roomId);
    return { credential: cred, room };
  }

  authenticateMemberToken(sessionToken: string): { member: MemberRecord; room: RoomRecord } {
    const hash = sha256Hex(sessionToken);
    const member = this.store.findMemberByTokenHash(hash);
    if (!member) {
      throw new ControlCoreError('SESSION_TOKEN_INVALID', 'Unknown member session token.');
    }
    const room = this.requireRoom(member.roomId);
    if (member.removed) {
      this.store.recordAudit({
        eventType: 'auth.session_rejected',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: member.memberId,
        outcome: 'rejected',
        reason: 'SESSION_TOKEN_REVOKED',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'SESSION_TOKEN_REVOKED',
        `Session token for removed member "${member.memberId}" has been revoked.`,
      );
    }
    return { member, room };
  }

  // ==========================================================================
  // 2. Participant Join, Owner Admission, Removal & Multi-Device Mutex
  // ==========================================================================

  joinParticipant(params: {
    inviteToken: string;
    nickname: string;
    userId?: string;
    deviceId?: string;
  }): {
    room: RoomSnapshot;
    member: PublicMemberView;
    sessionToken: string;
  } {
    const room = this.store.getRoomByInviteToken(params.inviteToken);
    if (!room) {
      throw new ControlCoreError('INVITE_TOKEN_INVALID', 'Invalid room invite token.');
    }

    const nowIso = this.nowIso();
    const memberId = randomId('mem');
    const sessionToken = randomToken();
    const userId = params.userId ?? `user_${memberId}`;
    const deviceId = params.deviceId ?? `dev_${crypto.randomBytes(4).toString('hex')}`;

    const member: MemberRecord = {
      memberId,
      roomId: room.roomId,
      userId,
      deviceId,
      nickname: params.nickname,
      role: 'participant',
      admitted: false,
      canBeDirected: false,
      removed: false,
      connected: true,
      tokenHash: sha256Hex(sessionToken),
      tokenIssuedAt: nowIso,
      disconnectedAt: null,
      admittedAt: null,
      removedAt: null,
    };

    this.store.runInTransaction(() => {
      this.store.saveMember(member);
      this.store.recordAudit({
        eventType: 'member.joined',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: memberId,
        outcome: 'ok',
        detail: { nickname: params.nickname, userId, deviceId, admitted: false },
        createdAt: nowIso,
      });
    });

    return {
      room: this.getRoomSnapshot(room.roomId),
      member: toPublicMember(member),
      sessionToken,
    };
  }

  /**
   * Owner-only member admission (OD-3, v0.4 §06 & §11).
   * Enforces same-person multi-device command mutex: admitting a newer device for the same `userId`
   * revokes `canBeDirected` (and any active grant) on older devices of that `userId` and bumps `epoch`.
   */
  admitMember(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    targetMemberId: string;
  }): { event: MemberAdmittedEvent; stopRequest?: StopRequestEvent; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'member.admitted', params.actorMemberId, params.targetMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'member.admitted');

    if (params.actorMemberId !== room.ownerMemberId) {
      this.store.recordAudit({
        eventType: 'member.admitted',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'OWNER_ONLY_ACTION',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('OWNER_ONLY_ACTION', 'Only the device owner can admit participants.');
    }

    const target = this.assertActiveMember(room, params.targetMemberId, 'member.admitted');
    const nowIso = this.nowIso();

    let stopRequest: StopRequestEvent | undefined;
    let admittedEvent!: MemberAdmittedEvent;

    this.store.runInTransaction(() => {
      const nextEpoch = room.epoch + 1;
      const updatedTarget: MemberRecord = {
        ...target,
        admitted: true,
        canBeDirected: true,
        admittedAt: target.admittedAt ?? nowIso,
      };
      this.store.saveMember(updatedTarget);

      // Same-person multi-device mutex: revoke command eligibility on other devices of the same userId
      const siblings = this.store
        .listMembersByUser(room.roomId, target.userId)
        .filter((m) => m.memberId !== target.memberId && !m.removed);

      let supersededActiveGrant = false;
      const supersededMemberIds: string[] = [];

      for (const sibling of siblings) {
        if (sibling.canBeDirected) {
          this.store.saveMember({ ...sibling, canBeDirected: false });
          supersededMemberIds.push(sibling.memberId);
        }
        if (
          room.grantHolderMemberId === sibling.memberId ||
          room.pendingGrantHolderMemberId === sibling.memberId
        ) {
          supersededActiveGrant = true;
        }
      }

      let nextRoom: RoomRecord = {
        ...room,
        epoch: nextEpoch,
        updatedAt: nowIso,
      };

      if (supersededActiveGrant) {
        const stopId = randomId('stop');
        nextRoom = {
          ...nextRoom,
          grantHolderMemberId: null,
          grantExpiresAt: null,
          pendingGrantHolderMemberId: null,
          pendingGrantTtlMs: null,
          mode: nextRoom.mode === 'directed' ? 'observing' : nextRoom.mode,
          taskState: 'stopping',
          pendingStopId: stopId,
          stopAckReceived: false,
          reobservedAfterStop: false,
        };
        this.stopBarrierPurpose.set(room.roomId, 'USER_DEVICE_SUPERSEDED');
        stopRequest = {
          type: 'stop.request',
          roomSessionId: nextRoom.roomSessionId,
          stopId,
          epoch: nextEpoch,
          by: params.actorMemberId,
          reason: 'USER_DEVICE_SUPERSEDED',
        };
      }

      this.store.saveRoom(nextRoom);

      if (supersededMemberIds.length > 0) {
        this.store.recordAudit({
          eventType: 'device.command_session_revoked',
          roomId: room.roomId,
          roomSessionId: nextRoom.roomSessionId,
          epoch: nextEpoch,
          actorId: params.actorMemberId,
          targetId: target.memberId,
          outcome: 'system',
          reason: 'SAME_USER_MULTI_DEVICE_MUTEX',
          detail: {
            userId: target.userId,
            activeDeviceMemberId: target.memberId,
            supersededMemberIds,
            revokedActiveGrant: supersededActiveGrant,
          },
          createdAt: nowIso,
        });
      }

      admittedEvent = {
        type: 'member.admitted',
        roomSessionId: nextRoom.roomSessionId,
        memberId: target.memberId,
        byOwner: params.actorMemberId,
        canBeDirected: true,
        epoch: nextEpoch,
      };

      this.store.recordAudit({
        eventType: 'member.admitted',
        roomId: room.roomId,
        roomSessionId: nextRoom.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        targetId: target.memberId,
        outcome: 'ok',
        detail: { userId: target.userId, deviceId: target.deviceId, canBeDirected: true },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, admittedEvent);
    if (stopRequest) {
      this.emitControl(room.roomId, stopRequest);
    }
    return {
      event: admittedEvent,
      stopRequest,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  /**
   * Explicitly binds/switches the single command-capable device for a user logged in on multiple devices.
   * Automatically revokes command eligibility and any active grant on the user's other devices and bumps epoch.
   */
  bindUserCommandDevice(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    targetMemberId: string;
  }): { epoch: number; revokedMemberIds: string[]; stopRequest?: StopRequestEvent; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'device.bind_command_session', params.actorMemberId, params.targetMemberId);
    const actor = this.assertActiveMember(room, params.actorMemberId, 'device.bind_command_session');
    const target = this.assertActiveMember(room, params.targetMemberId, 'device.bind_command_session');

    if (actor.memberId !== room.ownerMemberId && actor.userId !== target.userId) {
      throw new ControlCoreError(
        'FORBIDDEN_DEVICE_BIND',
        'Only the owner or the same user may switch active command device.',
      );
    }
    if (!target.admitted) {
      throw new ControlCoreError('MEMBER_NOT_ADMITTED', 'Target device session must be admitted by the owner first.');
    }

    const nowIso = this.nowIso();
    let stopRequest: StopRequestEvent | undefined;
    const revokedMemberIds: string[] = [];
    let nextEpoch = room.epoch;

    this.store.runInTransaction(() => {
      nextEpoch = room.epoch + 1;
      const siblings = this.store
        .listMembersByUser(room.roomId, target.userId)
        .filter((m) => m.memberId !== target.memberId && !m.removed);

      let revokedActiveGrant = false;
      for (const sibling of siblings) {
        if (sibling.canBeDirected) {
          this.store.saveMember({ ...sibling, canBeDirected: false });
          revokedMemberIds.push(sibling.memberId);
        }
        if (
          room.grantHolderMemberId === sibling.memberId ||
          room.pendingGrantHolderMemberId === sibling.memberId
        ) {
          revokedActiveGrant = true;
        }
      }

      this.store.saveMember({ ...target, canBeDirected: true });

      let nextRoom: RoomRecord = {
        ...room,
        epoch: nextEpoch,
        updatedAt: nowIso,
      };

      if (revokedActiveGrant) {
        const stopId = randomId('stop');
        nextRoom = {
          ...nextRoom,
          grantHolderMemberId: null,
          grantExpiresAt: null,
          pendingGrantHolderMemberId: null,
          pendingGrantTtlMs: null,
          mode: nextRoom.mode === 'directed' ? 'observing' : nextRoom.mode,
          taskState: 'stopping',
          pendingStopId: stopId,
          stopAckReceived: false,
          reobservedAfterStop: false,
        };
        this.stopBarrierPurpose.set(room.roomId, 'USER_DEVICE_SUPERSEDED');
        stopRequest = {
          type: 'stop.request',
          roomSessionId: nextRoom.roomSessionId,
          stopId,
          epoch: nextEpoch,
          by: params.actorMemberId,
          reason: 'USER_DEVICE_SUPERSEDED',
        };
      }

      this.store.saveRoom(nextRoom);
      this.store.recordAudit({
        eventType: 'device.command_session_bound',
        roomId: room.roomId,
        roomSessionId: nextRoom.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        targetId: target.memberId,
        outcome: 'ok',
        detail: {
          userId: target.userId,
          activeDeviceId: target.deviceId,
          revokedMemberIds,
          revokedActiveGrant,
        },
        createdAt: nowIso,
      });
    });

    if (stopRequest) {
      this.emitControl(room.roomId, stopRequest);
    } else {
      this.emitControl(room.roomId, {
        type: 'epoch.sync',
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        reason: 'USER_DEVICE_BOUND',
      });
    }

    return {
      epoch: nextEpoch,
      revokedMemberIds,
      stopRequest,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  /**
   * Owner removes a member: immediately invalidates session token, revokes LiveKit access,
   * rotates room if requested, clears grant/host if held, and bumps epoch.
   */
  async removeMember(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    targetMemberId: string;
    rotateLiveKitRoom?: boolean;
  }): Promise<{
    epoch: number;
    stopRequest?: StopRequestEvent;
    livekitRoomName: string;
    snapshot: RoomSnapshot;
  }> {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'member.removed', params.actorMemberId, params.targetMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'member.removed');

    if (params.actorMemberId !== room.ownerMemberId) {
      throw new ControlCoreError('OWNER_ONLY_ACTION', 'Only the device owner can remove members.');
    }
    if (params.targetMemberId === room.ownerMemberId) {
      throw new ControlCoreError('CANNOT_REMOVE_OWNER', 'The device owner cannot be removed.');
    }
    const target = this.store.getMember(params.targetMemberId);
    if (!target || target.roomId !== room.roomId) {
      throw new ControlCoreError('MEMBER_NOT_FOUND', `Member "${params.targetMemberId}" not found.`);
    }

    const nowIso = this.nowIso();
    const shouldRotate = params.rotateLiveKitRoom ?? true;
    const prevRoomName = room.livekitRoomName;
    const nextGen = shouldRotate ? room.livekitRoomGeneration + 1 : room.livekitRoomGeneration;
    const nextRoomName = shouldRotate
      ? this.livekit.buildRoomName(room.roomId, nextGen)
      : prevRoomName;

    let stopRequest: StopRequestEvent | undefined;
    let nextEpoch = room.epoch;

    this.store.runInTransaction(() => {
      nextEpoch = room.epoch + 1;
      this.store.saveMember({
        ...target,
        admitted: false,
        canBeDirected: false,
        removed: true,
        connected: false,
        removedAt: nowIso,
      });

      const wasHost = room.hostMemberId === target.memberId;
      const wasGrantHolder =
        room.grantHolderMemberId === target.memberId ||
        room.pendingGrantHolderMemberId === target.memberId;
      const inTransfer =
        room.pendingTransfer?.fromMemberId === target.memberId ||
        room.pendingTransfer?.toMemberId === target.memberId;

      if (inTransfer) {
        this.clearHostTransferTimer(room.roomId);
      }
      if (wasHost) {
        this.clearHostDisconnectTimer(room.roomId);
        this.store.invalidateUnexecutedProposals(room.roomId, 'HOST_REMOVED', nowIso);
      }

      let nextRoom: RoomRecord = {
        ...room,
        epoch: nextEpoch,
        hostMemberId: wasHost ? room.ownerMemberId : room.hostMemberId,
        grantHolderMemberId: wasGrantHolder || wasHost ? null : room.grantHolderMemberId,
        grantExpiresAt: wasGrantHolder || wasHost ? null : room.grantExpiresAt,
        pendingGrantHolderMemberId: wasGrantHolder || wasHost ? null : room.pendingGrantHolderMemberId,
        pendingGrantTtlMs: wasGrantHolder || wasHost ? null : room.pendingGrantTtlMs,
        pendingTransfer: inTransfer || wasHost ? null : room.pendingTransfer,
        mode: wasHost || wasGrantHolder || inTransfer ? 'observing' : room.mode,
        livekitRoomName: nextRoomName,
        livekitRoomGeneration: nextGen,
        updatedAt: nowIso,
      };

      if (wasHost || wasGrantHolder) {
        const stopId = randomId('stop');
        nextRoom = {
          ...nextRoom,
          taskState: 'stopping',
          pendingStopId: stopId,
          stopAckReceived: false,
          reobservedAfterStop: false,
        };
        this.stopBarrierPurpose.set(room.roomId, 'MEMBER_REMOVED');
        stopRequest = {
          type: 'stop.request',
          roomSessionId: nextRoom.roomSessionId,
          stopId,
          epoch: nextEpoch,
          by: params.actorMemberId,
          reason: 'MEMBER_REMOVED',
        };
      }

      this.store.saveRoom(nextRoom);
      this.store.recordAudit({
        eventType: 'member.removed',
        roomId: room.roomId,
        roomSessionId: nextRoom.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        targetId: target.memberId,
        outcome: 'ok',
        detail: {
          wasHost,
          wasGrantHolder,
          rotatedLiveKitRoom: shouldRotate,
          nextLiveKitRoomName: nextRoomName,
        },
        createdAt: nowIso,
      });
    });

    await this.livekit.revokeParticipant(prevRoomName, target.memberId);
    if (shouldRotate) {
      await this.livekit.rotateRoom(room.roomId, prevRoomName, nextGen);
    }

    if (stopRequest) {
      this.emitControl(room.roomId, stopRequest);
    } else {
      this.emitControl(room.roomId, {
        type: 'epoch.sync',
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        reason: 'MEMBER_REMOVED',
      });
    }

    return {
      epoch: nextEpoch,
      stopRequest,
      livekitRoomName: nextRoomName,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  // ==========================================================================
  // 3. Room Modes & Task States (v0.4 §09)
  // ==========================================================================

  setRoomMode(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    mode: Exclude<RoomMode, 'host_transfer_pending'>;
  }): { stopRequest?: StopRequestEvent; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'room.mode_change', params.actorMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'room.mode_change');

    if (params.actorMemberId !== room.hostMemberId) {
      throw new ControlCoreError('HOST_ONLY_ACTION', 'Only the current host may switch room mode.');
    }
    if (room.mode === 'host_transfer_pending') {
      throw new ControlCoreError(
        'HOST_TRANSFER_PENDING_FROZEN',
        'Room mode is frozen while host transfer is pending.',
      );
    }
    if (room.taskState === 'paused' || room.taskState === 'unknown') {
      throw new ControlCoreError('ROOM_PAUSED', 'Room is paused or in unknown state; owner recovery is required.');
    }
    if (room.pendingStopId !== null || !room.stopAckReceived || !room.reobservedAfterStop) {
      throw new ControlCoreError('WAITING_FOR_STOP_ACK', 'Cannot switch mode while stop.ack barrier is active.');
    }

    const nowIso = this.nowIso();
    let stopRequest: StopRequestEvent | undefined;

    this.store.runInTransaction(() => {
      const clearingGrant = params.mode !== 'directed' && room.grantHolderMemberId !== null;
      const nextEpoch = clearingGrant ? room.epoch + 1 : room.epoch;
      let nextTaskState: TaskState = params.mode === 'discussing' ? 'drafting' : 'idle';
      let pendingStopId: string | null = null;
      let stopAckReceived = true;
      let reobservedAfterStop = true;

      if (clearingGrant) {
        pendingStopId = randomId('stop');
        stopAckReceived = false;
        reobservedAfterStop = false;
        nextTaskState = 'stopping';
        this.stopBarrierPurpose.set(room.roomId, 'MODE_CHANGE');
        stopRequest = {
          type: 'stop.request',
          roomSessionId: room.roomSessionId,
          stopId: pendingStopId,
          epoch: nextEpoch,
          by: params.actorMemberId,
          reason: 'MODE_CHANGE',
        };
      }

      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        mode: params.mode,
        taskState: nextTaskState,
        grantHolderMemberId: clearingGrant ? null : room.grantHolderMemberId,
        grantExpiresAt: clearingGrant ? null : room.grantExpiresAt,
        pendingStopId,
        stopAckReceived,
        reobservedAfterStop,
        updatedAt: nowIso,
      });

      this.store.recordAudit({
        eventType: 'room.mode_changed',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        outcome: 'ok',
        detail: { fromMode: room.mode, toMode: params.mode, taskState: nextTaskState },
        createdAt: nowIso,
      });
    });

    if (stopRequest) {
      this.emitControl(room.roomId, stopRequest);
    }
    return { stopRequest, snapshot: this.getRoomSnapshot(room.roomId) };
  }

  setHighSensitivityMode(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    enabled: boolean;
  }): RoomSnapshot {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'room.high_sensitivity', params.actorMemberId);
    if (params.actorMemberId !== room.ownerMemberId) {
      throw new ControlCoreError('OWNER_ONLY_ACTION', 'Only the owner can toggle high-sensitivity mode.');
    }
    const nowIso = this.nowIso();
    this.store.saveRoom({
      ...room,
      highSensitivityMode: params.enabled,
      updatedAt: nowIso,
    });
    this.store.recordAudit({
      eventType: 'room.high_sensitivity_updated',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: params.actorMemberId,
      outcome: 'ok',
      detail: { enabled: params.enabled },
      createdAt: nowIso,
    });
    return this.getRoomSnapshot(room.roomId);
  }

  /**
   * Server-driven L1' 2-second `pending_commit` cancel window (v0.4 §06 & §09).
   */
  beginPendingCommit(params: {
    roomId: string;
    roomSessionId: string;
    turnId: string;
    onCommit?: (ctx: { commitId: string; roomId: string; roomSessionId: string; epoch: number; turnId: string }) => void;
  }): { commitId: string; commitAt: string } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'task.pending_commit', null);
    if (room.taskState === 'paused' || room.taskState === 'stopping' || room.mode === 'host_transfer_pending') {
      throw new ControlCoreError('ROOM_NOT_READY_FOR_COMMIT', `Cannot enter pending_commit in state ${room.mode}/${room.taskState}.`);
    }

    this.clearPendingCommit(room.roomId);
    const commitId = randomId('commit');
    const nowMs = this.now();
    const commitAt = new Date(nowMs + this.pendingCommitWindowMs).toISOString();
    const boundEpoch = room.epoch;
    const boundSession = room.roomSessionId;

    this.store.saveRoom({
      ...room,
      taskState: 'pending_commit',
      updatedAt: new Date(nowMs).toISOString(),
    });

    const timer = setTimeout(() => {
      const current = this.store.getRoom(room.roomId);
      if (
        !current ||
        current.roomSessionId !== boundSession ||
        current.epoch !== boundEpoch ||
        current.taskState !== 'pending_commit'
      ) {
        return;
      }
      this.pendingCommits.delete(room.roomId);
      this.store.saveRoom({
        ...current,
        taskState: 'executing',
        updatedAt: this.nowIso(),
      });
      this.store.recordAudit({
        eventType: 'task.pending_commit_committed',
        roomId: current.roomId,
        roomSessionId: current.roomSessionId,
        epoch: current.epoch,
        outcome: 'system',
        detail: { commitId, turnId: params.turnId },
        createdAt: this.nowIso(),
      });
      params.onCommit?.({
        commitId,
        roomId: current.roomId,
        roomSessionId: current.roomSessionId,
        epoch: current.epoch,
        turnId: params.turnId,
      });
    }, this.pendingCommitWindowMs);
    timer.unref?.();

    this.pendingCommits.set(room.roomId, {
      commitId,
      roomId: room.roomId,
      roomSessionId: boundSession,
      epoch: boundEpoch,
      turnId: params.turnId,
      timer,
    });

    return { commitId, commitAt };
  }

  cancelPendingCommit(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
  }): RoomSnapshot {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'task.pending_commit_cancelled', params.actorMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'task.pending_commit_cancelled');

    this.clearPendingCommit(room.roomId);
    if (room.taskState === 'pending_commit') {
      this.store.saveRoom({
        ...room,
        taskState: 'idle',
        updatedAt: this.nowIso(),
      });
    }
    this.store.recordAudit({
      eventType: 'task.pending_commit_cancelled',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: params.actorMemberId,
      outcome: 'ok',
      createdAt: this.nowIso(),
    });
    return this.getRoomSnapshot(room.roomId);
  }

  markTaskOutcome(params: {
    roomId: string;
    roomSessionId: string;
    status: 'idle' | 'executing' | 'unknown';
  }): RoomSnapshot {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'task.state_updated', 'system');
    this.store.saveRoom({
      ...room,
      taskState: params.status,
      updatedAt: this.nowIso(),
    });
    return this.getRoomSnapshot(room.roomId);
  }

  // ==========================================================================
  // 4. Host Designation, Transfer, Reclaim & Disconnect Return (v0.4 §06 & §11)
  // ==========================================================================

  designateHost(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    targetMemberId: string;
  }): { event: HostTransferEvent; stopRequest: StopRequestEvent; invalidatedProposalIds: string[]; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'host.designated', params.actorMemberId, params.targetMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'host.designated');

    if (params.actorMemberId !== room.ownerMemberId) {
      this.store.recordAudit({
        eventType: 'host.designated',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'OWNER_ONLY_ACTION',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('OWNER_ONLY_ACTION', 'Only the device owner can directly designate a host.');
    }

    const target = this.assertActiveMember(room, params.targetMemberId, 'host.designated');
    if (!target.admitted) {
      this.store.recordAudit({
        eventType: 'host.designated',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'MEMBER_NOT_ADMITTED',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'MEMBER_NOT_ADMITTED',
        `Unadmitted member "${params.targetMemberId}" cannot be designated as host.`,
      );
    }

    const nowIso = this.nowIso();
    this.clearHostTransferTimer(room.roomId);
    this.clearHostDisconnectTimer(room.roomId);
    this.clearPendingCommit(room.roomId);

    const prevHost = room.hostMemberId ?? room.ownerMemberId ?? params.actorMemberId;
    let invalidatedProposalIds: string[] = [];
    let stopRequest!: StopRequestEvent;
    let transferEvent!: HostTransferEvent;

    this.store.runInTransaction(() => {
      const nextEpoch = room.epoch + 1;
      const stopId = randomId('stop');
      invalidatedProposalIds = this.store.invalidateUnexecutedProposals(
        room.roomId,
        'HOST_DESIGNATED',
        nowIso,
      );

      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        hostMemberId: target.memberId,
        mode: 'observing',
        taskState: 'stopping',
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingTransfer: null,
        pendingStopId: stopId,
        stopAckReceived: false,
        reobservedAfterStop: false,
        updatedAt: nowIso,
      });

      this.stopBarrierPurpose.set(room.roomId, 'HOST_CHANGE');

      stopRequest = {
        type: 'stop.request',
        roomSessionId: room.roomSessionId,
        stopId,
        epoch: nextEpoch,
        by: params.actorMemberId,
        reason: 'HOST_DESIGNATED',
      };

      transferEvent = {
        type: 'host.transfer',
        roomSessionId: room.roomSessionId,
        action: 'accept',
        from: prevHost,
        to: target.memberId,
        epoch: nextEpoch,
      };

      this.store.recordAudit({
        eventType: 'host.designated',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        targetId: target.memberId,
        outcome: 'ok',
        detail: {
          previousHost: prevHost,
          newHost: target.memberId,
          stopId,
          invalidatedProposalIds,
        },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, transferEvent);
    this.emitControl(room.roomId, stopRequest);

    return {
      event: transferEvent,
      stopRequest,
      invalidatedProposalIds,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  hostTransfer(params: {
    roomId: string;
    roomSessionId: string;
    action: HostTransferAction;
    actorMemberId: string;
    toMemberId?: string;
    transferId?: string;
  }): {
    event: HostTransferEvent;
    stopRequest?: StopRequestEvent;
    invalidatedProposalIds?: string[];
    snapshot: RoomSnapshot;
  } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(
      room,
      params.roomSessionId,
      `host.transfer.${params.action}`,
      params.actorMemberId,
      params.toMemberId,
    );
    this.assertActiveMember(room, params.actorMemberId, `host.transfer.${params.action}`);

    switch (params.action) {
      case 'request':
        return this.handleHostTransferRequest(room, params.actorMemberId, params.toMemberId);
      case 'accept':
        return this.handleHostTransferAccept(room, params.actorMemberId, params.transferId);
      case 'cancel':
        return this.handleHostTransferCancel(room, params.actorMemberId, 'CANCELLED_BY_USER');
      case 'reclaim':
        return this.handleHostReclaim(room, params.actorMemberId);
      default:
        throw new ControlCoreError('INVALID_TRANSFER_ACTION', `Unsupported host transfer action.`);
    }
  }

  private handleHostTransferRequest(
    room: RoomRecord,
    actorMemberId: string,
    toMemberId?: string,
  ): { event: HostTransferEvent; snapshot: RoomSnapshot } {
    if (actorMemberId !== room.hostMemberId) {
      this.store.recordAudit({
        eventType: 'host.transfer.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        targetId: toMemberId ?? null,
        outcome: 'rejected',
        reason: 'FORGED_HOST_TRANSFER',
        detail: { currentHost: room.hostMemberId },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'FORGED_HOST_TRANSFER',
        'Only the current host can initiate a host transfer.',
      );
    }
    if (!toMemberId) {
      throw new ControlCoreError('MISSING_TARGET_MEMBER', 'toMemberId is required for host transfer request.');
    }
    if (toMemberId === actorMemberId) {
      throw new ControlCoreError('INVALID_TRANSFER_TARGET', 'Cannot transfer host authority to yourself.');
    }
    if (room.mode === 'host_transfer_pending' || room.pendingTransfer !== null) {
      throw new ControlCoreError(
        'HOST_TRANSFER_ALREADY_PENDING',
        'Another host transfer is already pending.',
      );
    }
    if (room.taskState === 'paused' || room.taskState === 'unknown') {
      throw new ControlCoreError('ROOM_PAUSED', 'Cannot request host transfer while room is paused or unknown.');
    }

    const target = this.assertActiveMember(room, toMemberId, 'host.transfer.request');
    if (!target.admitted) {
      this.store.recordAudit({
        eventType: 'host.transfer.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        targetId: toMemberId,
        outcome: 'rejected',
        reason: 'MEMBER_NOT_ADMITTED',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'MEMBER_NOT_ADMITTED',
        `Cannot transfer host authority to unadmitted member "${toMemberId}".`,
      );
    }

    this.clearPendingCommit(room.roomId);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.hostTransferTimeoutMs).toISOString();
    const transferId = randomId('xfer');
    const previousMode: Exclude<RoomMode, 'host_transfer_pending'> = room.mode;

    const pendingTransfer: PendingHostTransfer = {
      transferId,
      fromMemberId: actorMemberId,
      toMemberId: target.memberId,
      requestedAt: nowIso,
      expiresAt,
      previousMode,
      epoch: room.epoch,
    };

    this.store.runInTransaction(() => {
      this.store.saveRoom({
        ...room,
        mode: 'host_transfer_pending',
        pendingTransfer,
        updatedAt: nowIso,
      });

      this.store.recordAudit({
        eventType: 'host.transfer.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        targetId: target.memberId,
        outcome: 'ok',
        detail: { transferId, expiresAt, frozenNewCommandsAndApprovals: true },
        createdAt: nowIso,
      });
    });

    this.clearHostTransferTimer(room.roomId);
    const timer = setTimeout(() => {
      const latest = this.store.getRoom(room.roomId);
      if (latest?.pendingTransfer?.transferId === transferId) {
        this.handleHostTransferCancel(latest, 'system', 'TRANSFER_TIMEOUT');
      }
    }, this.hostTransferTimeoutMs);
    timer.unref?.();
    this.hostTransferTimers.set(room.roomId, timer);

    const event: HostTransferEvent = {
      type: 'host.transfer',
      roomSessionId: room.roomSessionId,
      action: 'request',
      from: actorMemberId,
      to: target.memberId,
      epoch: room.epoch,
      transferId,
    };
    this.emitControl(room.roomId, event);

    return { event, snapshot: this.getRoomSnapshot(room.roomId) };
  }

  private handleHostTransferAccept(
    room: RoomRecord,
    actorMemberId: string,
    transferId?: string,
  ): {
    event: HostTransferEvent;
    stopRequest: StopRequestEvent;
    invalidatedProposalIds: string[];
    snapshot: RoomSnapshot;
  } {
    const pending = room.pendingTransfer;
    if (room.mode !== 'host_transfer_pending' || !pending) {
      this.store.recordAudit({
        eventType: 'host.transfer.accept',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        outcome: 'rejected',
        reason: 'FORGED_HOST_TRANSFER',
        detail: { reason: 'NO_PENDING_TRANSFER' },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('FORGED_HOST_TRANSFER', 'No pending host transfer to accept.');
    }

    if (this.now() > Date.parse(pending.expiresAt)) {
      this.handleHostTransferCancel(room, 'system', 'TRANSFER_TIMEOUT');
      throw new ControlCoreError('HOST_TRANSFER_EXPIRED', 'Pending host transfer has timed out.');
    }

    if (actorMemberId !== pending.toMemberId) {
      this.store.recordAudit({
        eventType: 'host.transfer.accept',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        targetId: pending.toMemberId,
        outcome: 'rejected',
        reason: 'FORGED_HOST_TRANSFER',
        detail: { expectedRecipient: pending.toMemberId, transferId: pending.transferId },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'FORGED_HOST_TRANSFER',
        'Only the designated recipient may accept the pending host transfer.',
      );
    }

    if (transferId && transferId !== pending.transferId) {
      this.store.recordAudit({
        eventType: 'host.transfer.accept',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        outcome: 'rejected',
        reason: 'FORGED_HOST_TRANSFER',
        detail: { providedTransferId: transferId, expectedTransferId: pending.transferId },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('FORGED_HOST_TRANSFER', 'Mismatched host transferId.');
    }

    const recipient = this.assertActiveMember(room, actorMemberId, 'host.transfer.accept');
    if (!recipient.admitted) {
      throw new ControlCoreError('MEMBER_NOT_ADMITTED', 'Recipient is no longer admitted.');
    }

    this.clearHostTransferTimer(room.roomId);
    this.clearHostDisconnectTimer(room.roomId);
    this.clearPendingCommit(room.roomId);

    const nowIso = this.nowIso();
    let invalidatedProposalIds: string[] = [];
    let stopRequest!: StopRequestEvent;
    let event!: HostTransferEvent;

    this.store.runInTransaction(() => {
      const nextEpoch = room.epoch + 1;
      const stopId = randomId('stop');
      invalidatedProposalIds = this.store.invalidateUnexecutedProposals(
        room.roomId,
        'HOST_TRANSFERRED',
        nowIso,
      );

      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        hostMemberId: recipient.memberId,
        mode: 'observing',
        taskState: 'stopping',
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingTransfer: null,
        pendingStopId: stopId,
        stopAckReceived: false,
        reobservedAfterStop: false,
        updatedAt: nowIso,
      });

      this.stopBarrierPurpose.set(room.roomId, 'HOST_CHANGE');

      stopRequest = {
        type: 'stop.request',
        roomSessionId: room.roomSessionId,
        stopId,
        epoch: nextEpoch,
        by: recipient.memberId,
        reason: 'HOST_TRANSFERRED',
      };

      event = {
        type: 'host.transfer',
        roomSessionId: room.roomSessionId,
        action: 'accept',
        from: pending.fromMemberId,
        to: recipient.memberId,
        epoch: nextEpoch,
        transferId: pending.transferId,
      };

      this.store.recordAudit({
        eventType: 'host.transfer.accepted',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: recipient.memberId,
        targetId: recipient.memberId,
        outcome: 'ok',
        detail: {
          transferId: pending.transferId,
          fromHost: pending.fromMemberId,
          toHost: recipient.memberId,
          stopId,
          invalidatedProposalIds,
        },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, event);
    this.emitControl(room.roomId, stopRequest);

    return {
      event,
      stopRequest,
      invalidatedProposalIds,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  private handleHostTransferCancel(
    room: RoomRecord,
    actorMemberId: string,
    reason: string,
  ): { event: HostTransferEvent; snapshot: RoomSnapshot } {
    const pending = room.pendingTransfer;
    if (!pending) {
      throw new ControlCoreError('NO_PENDING_TRANSFER', 'There is no pending host transfer to cancel.');
    }
    if (
      actorMemberId !== 'system' &&
      actorMemberId !== pending.fromMemberId &&
      actorMemberId !== room.ownerMemberId &&
      actorMemberId !== pending.toMemberId
    ) {
      throw new ControlCoreError(
        'FORBIDDEN_TRANSFER_CANCEL',
        'Only the initiator, recipient, or owner can cancel a pending host transfer.',
      );
    }

    this.clearHostTransferTimer(room.roomId);
    const nowIso = this.nowIso();

    this.store.runInTransaction(() => {
      this.store.saveRoom({
        ...room,
        mode: pending.previousMode === 'directed' && !room.grantHolderMemberId ? 'observing' : pending.previousMode,
        pendingTransfer: null,
        updatedAt: nowIso,
      });

      this.store.recordAudit({
        eventType: reason === 'TRANSFER_TIMEOUT' ? 'host.transfer.timeout' : 'host.transfer.cancelled',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        targetId: pending.toMemberId,
        outcome: reason === 'TRANSFER_TIMEOUT' ? 'system' : 'ok',
        reason,
        detail: { transferId: pending.transferId, from: pending.fromMemberId, to: pending.toMemberId },
        createdAt: nowIso,
      });
    });

    const event: HostTransferEvent = {
      type: 'host.transfer',
      roomSessionId: room.roomSessionId,
      action: 'cancel',
      from: pending.fromMemberId,
      to: pending.toMemberId,
      epoch: room.epoch,
      transferId: pending.transferId,
    };
    this.emitControl(room.roomId, event);

    return { event, snapshot: this.getRoomSnapshot(room.roomId) };
  }

  private handleHostReclaim(
    room: RoomRecord,
    actorMemberId: string,
  ): {
    event: HostTransferEvent;
    stopRequest: StopRequestEvent;
    invalidatedProposalIds: string[];
    snapshot: RoomSnapshot;
  } {
    if (actorMemberId !== room.ownerMemberId) {
      this.store.recordAudit({
        eventType: 'host.transfer.reclaim',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: actorMemberId,
        outcome: 'rejected',
        reason: 'FORGED_HOST_TRANSFER',
        detail: { requiredOwner: room.ownerMemberId },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'FORGED_HOST_TRANSFER',
        'Only the device owner can reclaim host authority.',
      );
    }

    this.clearHostTransferTimer(room.roomId);
    this.clearHostDisconnectTimer(room.roomId);
    this.clearPendingCommit(room.roomId);

    const nowIso = this.nowIso();
    const previousHost = room.hostMemberId ?? actorMemberId;
    const cancelledTransferId = room.pendingTransfer?.transferId ?? null;
    let invalidatedProposalIds: string[] = [];
    let stopRequest!: StopRequestEvent;
    let event!: HostTransferEvent;

    this.store.runInTransaction(() => {
      const nextEpoch = room.epoch + 1;
      const stopId = randomId('stop');
      invalidatedProposalIds = this.store.invalidateUnexecutedProposals(
        room.roomId,
        'OWNER_RECLAIMED_HOST',
        nowIso,
      );

      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        hostMemberId: actorMemberId,
        mode: 'observing',
        taskState: 'stopping',
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingTransfer: null,
        pendingStopId: stopId,
        stopAckReceived: false,
        reobservedAfterStop: false,
        updatedAt: nowIso,
      });

      this.stopBarrierPurpose.set(room.roomId, 'HOST_CHANGE');

      stopRequest = {
        type: 'stop.request',
        roomSessionId: room.roomSessionId,
        stopId,
        epoch: nextEpoch,
        by: actorMemberId,
        reason: 'OWNER_RECLAIMED_HOST',
      };

      event = {
        type: 'host.transfer',
        roomSessionId: room.roomSessionId,
        action: 'reclaim',
        from: previousHost,
        to: actorMemberId,
        epoch: nextEpoch,
      };

      this.store.recordAudit({
        eventType: 'host.transfer.reclaimed',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: actorMemberId,
        targetId: actorMemberId,
        outcome: 'ok',
        detail: {
          previousHost,
          cancelledTransferId,
          stopId,
          invalidatedProposalIds,
        },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, event);
    this.emitControl(room.roomId, stopRequest);

    return {
      event,
      stopRequest,
      invalidatedProposalIds,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  // ==========================================================================
  // 5. Command Grant Handoff & `stop.ack` + Re-Observe Barrier (v0.4 §09)
  // ==========================================================================

  grantCommand(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    targetMemberId: string;
    ttlMs?: number;
  }): { stopRequest: StopRequestEvent; epoch: number; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'grant.request', params.actorMemberId, params.targetMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'grant.request');

    if (params.actorMemberId !== room.hostMemberId) {
      this.store.recordAudit({
        eventType: 'grant.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'HOST_ONLY_ACTION',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('HOST_ONLY_ACTION', 'Only the current host can grant command control.');
    }

    if (room.mode === 'host_transfer_pending') {
      this.store.recordAudit({
        eventType: 'grant.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'HOST_TRANSFER_PENDING_FROZEN',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'HOST_TRANSFER_PENDING_FROZEN',
        'New command grants are frozen during host_transfer_pending.',
      );
    }

    if (room.taskState === 'paused' || room.taskState === 'unknown') {
      throw new ControlCoreError('ROOM_PAUSED', 'Room is paused or in unknown state; owner recovery required before granting control.');
    }

    if (room.pendingStopId !== null || !room.stopAckReceived || !room.reobservedAfterStop) {
      this.store.recordAudit({
        eventType: 'grant.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'WAITING_FOR_STOP_ACK',
        detail: { pendingStopId: room.pendingStopId },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'WAITING_FOR_STOP_ACK',
        'Cannot grant command while awaiting Host Daemon stop.ack and re-observation.',
      );
    }

    const target = this.assertActiveMember(room, params.targetMemberId, 'grant.request');
    if (!target.admitted) {
      this.store.recordAudit({
        eventType: 'grant.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'MEMBER_NOT_ADMITTED',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'MEMBER_NOT_ADMITTED',
        `Unadmitted member "${params.targetMemberId}" cannot be granted command control.`,
      );
    }
    if (!target.canBeDirected) {
      this.store.recordAudit({
        eventType: 'grant.request',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.targetMemberId,
        outcome: 'rejected',
        reason: 'DEVICE_SESSION_SUPERSEDED',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'DEVICE_SESSION_SUPERSEDED',
        `Device session "${params.targetMemberId}" is not the active command session for user "${target.userId}".`,
      );
    }
    if (!target.connected) {
      throw new ControlCoreError('MEMBER_OFFLINE', `Member "${params.targetMemberId}" is currently offline.`);
    }

    this.clearPendingCommit(room.roomId);
    const nowIso = this.nowIso();
    const ttlMs = params.ttlMs ?? this.defaultGrantTtlMs;
    const prevHolder = room.grantHolderMemberId;
    let stopRequest!: StopRequestEvent;
    let nextEpoch = room.epoch;

    this.store.runInTransaction(() => {
      nextEpoch = room.epoch + 1;
      const stopId = randomId('stop');

      // Freeze new commands immediately, clear old holder, install pending barrier until stop.ack + observe!
      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        taskState: 'stopping',
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: target.memberId,
        pendingGrantTtlMs: ttlMs,
        pendingStopId: stopId,
        stopAckReceived: false,
        reobservedAfterStop: false,
        updatedAt: nowIso,
      });

      this.stopBarrierPurpose.set(room.roomId, 'GRANT_HANDOFF');

      stopRequest = {
        type: 'stop.request',
        roomSessionId: room.roomSessionId,
        stopId,
        epoch: nextEpoch,
        by: params.actorMemberId,
        reason: 'GRANT_HANDOFF',
      };

      this.store.recordAudit({
        eventType: 'grant.handoff_started',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        targetId: target.memberId,
        outcome: 'ok',
        detail: { previousHolder: prevHolder, nextHolder: target.memberId, stopId },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, stopRequest);
    return {
      stopRequest,
      epoch: nextEpoch,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  /**
   * Step 1 of the stop barrier completion: Host Daemon confirms out-of-band gate installation.
   * Emits `observe.request` so the control plane gets a fresh frame before activating any pending holder.
   */
  handleStopAck(roomId: string, ack: StopAckInput): {
    observeRequest: ObserveRequestEvent | null;
    snapshot: RoomSnapshot;
  } {
    const room = this.requireRoom(roomId);
    this.assertRoomSession(room, ack.roomSessionId, 'stop.ack', 'host-daemon');

    if (room.pendingStopId === null || ack.stopId !== room.pendingStopId || ack.epoch !== room.epoch) {
      this.store.recordAudit({
        eventType: 'stop.ack',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: 'host-daemon',
        outcome: 'dropped',
        reason: 'STALE_OR_UNEXPECTED_STOP_ACK',
        detail: {
          ackStopId: ack.stopId,
          expectedStopId: room.pendingStopId,
          ackEpoch: ack.epoch,
          activeEpoch: room.epoch,
        },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'STALE_OR_UNEXPECTED_STOP_ACK',
        `Unexpected stop.ack (stopId=${ack.stopId}, epoch=${ack.epoch}); expected (${room.pendingStopId}, ${room.epoch}).`,
      );
    }

    const nowIso = this.nowIso();
    const purpose = this.stopBarrierPurpose.get(room.roomId) ?? 'EMERGENCY_STOP';
    const staysPaused =
      purpose === 'EMERGENCY_STOP' ||
      purpose === 'OWNER_OFFLINE' ||
      purpose === 'HOST_DISCONNECT_TIMEOUT';

    let observeRequest: ObserveRequestEvent | null = null;

    this.store.runInTransaction(() => {
      if (staysPaused) {
        this.store.saveRoom({
          ...room,
          taskState: 'paused',
          mode: 'observing',
          pendingStopId: null,
          stopAckReceived: true,
          reobservedAfterStop: true,
          updatedAt: nowIso,
        });
      } else {
        this.store.saveRoom({
          ...room,
          stopAckReceived: true,
          updatedAt: nowIso,
        });
        observeRequest = {
          type: 'observe.request',
          roomSessionId: room.roomSessionId,
          epoch: room.epoch,
          stopId: ack.stopId,
        };
      }

      this.store.recordAudit({
        eventType: 'stop.ack.received',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: 'host-daemon',
        outcome: 'ok',
        detail: {
          stopId: ack.stopId,
          purpose,
          lastStep: ack.lastStep,
          inFlight: ack.inFlight,
          staysPaused,
        },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, {
      type: 'stop.ack',
      roomSessionId: room.roomSessionId,
      stopId: ack.stopId,
      epoch: room.epoch,
      by: ack.by,
      lastStep: ack.lastStep,
      inFlight: ack.inFlight,
      state: 'paused',
      staysPaused,
      blockedAtMs: ack.blockedAtMs,
      localBlockLatencyMs: ack.localBlockLatencyMs,
      browserAlive: ack.browserAlive,
    });

    if (observeRequest) {
      this.emitControl(room.roomId, observeRequest);
    } else {
      this.stopBarrierPurpose.delete(room.roomId);
    }

    return {
      observeRequest,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  /**
   * Step 2 of the stop barrier completion: Host Daemon returns fresh observation after stop.
   * Only NOW is the pending holder B activated and `grant.changed` emitted (v0.4 §09).
   */
  handleObserveAck(roomId: string, ack: ObserveAckInput): {
    grantChanged: GrantChangedEvent | null;
    snapshot: RoomSnapshot;
  } {
    const room = this.requireRoom(roomId);
    this.assertRoomSession(room, ack.roomSessionId, 'observe.ack', 'host-daemon');

    if (
      room.pendingStopId === null ||
      ack.stopId !== room.pendingStopId ||
      ack.epoch !== room.epoch ||
      !room.stopAckReceived
    ) {
      throw new ControlCoreError(
        'UNEXPECTED_OBSERVE_ACK',
        `Cannot accept observe.ack before matching stop.ack (stopId=${ack.stopId}, epoch=${ack.epoch}).`,
      );
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let grantChanged: GrantChangedEvent | null = null;

    this.store.runInTransaction(() => {
      let nextHolder: string | null = null;
      let nextExpires: string | null = null;
      let nextMode: RoomMode = room.mode;

      if (room.pendingGrantHolderMemberId) {
        const candidate = this.store.getMember(room.pendingGrantHolderMemberId);
        if (candidate && !candidate.removed && candidate.admitted && candidate.canBeDirected && candidate.connected) {
          nextHolder = candidate.memberId;
          nextExpires = new Date(nowMs + (room.pendingGrantTtlMs ?? this.defaultGrantTtlMs)).toISOString();
          nextMode = 'directed';
        }
      }

      this.store.saveRoom({
        ...room,
        mode: nextMode,
        taskState: 'idle',
        grantHolderMemberId: nextHolder,
        grantExpiresAt: nextExpires,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingStopId: null,
        stopAckReceived: true,
        reobservedAfterStop: true,
        updatedAt: nowIso,
      });

      this.store.recordAudit({
        eventType: 'observe.ack.received',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: 'host-daemon',
        targetId: nextHolder,
        outcome: 'ok',
        detail: { stopId: ack.stopId, frameId: ack.frameId, activatedHolder: nextHolder },
        createdAt: nowIso,
      });

      if (nextHolder) {
        grantChanged = {
          type: 'grant.changed',
          roomSessionId: room.roomSessionId,
          holder: nextHolder,
          epoch: room.epoch,
          expires: nextExpires,
        };
        this.store.recordAudit({
          eventType: 'grant.changed',
          roomId: room.roomId,
          roomSessionId: room.roomSessionId,
          epoch: room.epoch,
          actorId: room.hostMemberId,
          targetId: nextHolder,
          outcome: 'ok',
          detail: { holder: nextHolder, expires: nextExpires, frameId: ack.frameId },
          createdAt: nowIso,
        });
      }
    });

    this.stopBarrierPurpose.delete(room.roomId);

    if (grantChanged) {
      this.emitControl(room.roomId, grantChanged);
    }

    return {
      grantChanged,
      snapshot: this.getRoomSnapshot(room.roomId),
    };
  }

  // ==========================================================================
  // 6. Proposals & Approval Freeze (v0.4 §06, §08, §11)
  // ==========================================================================

  createProposal(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    items: ProposalItem[];
    revision?: number;
  }): ProposalRecord {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'proposal.created', params.actorMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'proposal.created');

    if (params.items.length === 0 || params.items.length > 3) {
      throw new ControlCoreError('INVALID_PROPOSAL_ITEMS', 'Proposals must contain 1 to 3 items (v0.4 §08).');
    }

    const nowIso = this.nowIso();
    const proposal: ProposalRecord = {
      proposalId: randomId('prop'),
      roomId: room.roomId,
      revision: params.revision ?? 1,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      approverMemberId: '',
      ownerVerified: false,
      items: params.items,
      status: 'draft',
      invalidatedReason: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.store.runInTransaction(() => {
      this.store.saveProposal(proposal);
      if (room.taskState === 'drafting' || room.taskState === 'idle') {
        this.store.saveRoom({ ...room, taskState: 'awaiting_approval', updatedAt: nowIso });
      }
      this.store.recordAudit({
        eventType: 'proposal.created',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: proposal.proposalId,
        outcome: 'ok',
        detail: { itemCount: proposal.items.length, revision: proposal.revision },
        createdAt: nowIso,
      });
    });

    return proposal;
  }

  approveProposal(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    proposalId: string;
    ownerVerified?: boolean;
  }): { event: ProposalApprovedEvent; proposal: ProposalRecord } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'proposal.approved', params.actorMemberId, params.proposalId);
    this.assertActiveMember(room, params.actorMemberId, 'proposal.approved');

    if (params.actorMemberId !== room.hostMemberId) {
      this.store.recordAudit({
        eventType: 'proposal.approved',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.proposalId,
        outcome: 'rejected',
        reason: 'HOST_ONLY_ACTION',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('HOST_ONLY_ACTION', 'Only the current host can approve proposals.');
    }

    if (room.mode === 'host_transfer_pending') {
      this.store.recordAudit({
        eventType: 'proposal.approved',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        targetId: params.proposalId,
        outcome: 'rejected',
        reason: 'HOST_TRANSFER_PENDING_FROZEN',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(
        'HOST_TRANSFER_PENDING_FROZEN',
        'Proposal approvals are frozen during host_transfer_pending.',
      );
    }

    if (room.taskState === 'paused' || room.taskState === 'unknown') {
      throw new ControlCoreError('ROOM_PAUSED', 'Cannot approve proposals while room is paused or unknown.');
    }
    if (room.pendingStopId !== null || !room.stopAckReceived || !room.reobservedAfterStop) {
      throw new ControlCoreError('WAITING_FOR_STOP_ACK', 'Cannot approve proposals before stop.ack barrier clears.');
    }

    const proposal = this.store.getProposal(params.proposalId);
    if (!proposal || proposal.roomId !== room.roomId) {
      throw new ControlCoreError('PROPOSAL_NOT_FOUND', `Proposal "${params.proposalId}" not found.`);
    }
    if (proposal.status !== 'draft') {
      throw new ControlCoreError('PROPOSAL_NOT_DRAFT', `Proposal "${params.proposalId}" is in status "${proposal.status}".`);
    }
    if (proposal.roomSessionId !== room.roomSessionId || proposal.epoch !== room.epoch) {
      throw new ControlCoreError('STALE_PROPOSAL_EPOCH', 'Proposal belongs to an older session or epoch.');
    }

    const ownerVerified = params.ownerVerified ?? (params.actorMemberId === room.ownerMemberId);
    if (room.highSensitivityMode && !ownerVerified) {
      throw new ControlCoreError(
        'OWNER_COUNTERSIGN_REQUIRED',
        'High-sensitivity mode requires owner secondary approval.',
      );
    }

    const nowIso = this.nowIso();
    const updated: ProposalRecord = {
      ...proposal,
      approverMemberId: params.actorMemberId,
      ownerVerified,
      status: 'approved',
      updatedAt: nowIso,
    };

    this.store.saveProposal(updated);
    this.store.recordAudit({
      eventType: 'proposal.approved',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: params.actorMemberId,
      targetId: proposal.proposalId,
      outcome: 'ok',
      detail: { revision: proposal.revision, ownerVerified, itemCount: proposal.items.length },
      createdAt: nowIso,
    });

    const event: ProposalApprovedEvent = {
      type: 'proposal.approved',
      roomSessionId: room.roomSessionId,
      proposalId: updated.proposalId,
      revision: updated.revision,
      items: updated.items,
      approver: updated.approverMemberId,
      ownerVerified: updated.ownerVerified,
      epoch: updated.epoch,
    };
    this.emitControl(room.roomId, event);
    return { event, proposal: updated };
  }

  /**
   * Attempts to dispatch/consume an approved proposal for execution.
   * Strictly verifies the proposal is still approved, matches current (roomSessionId, epoch),
   * and was approved by the CURRENT host (guarantees 0 executions of old-host proposals!).
   */
  consumeApprovedProposal(params: {
    roomId: string;
    roomSessionId: string;
    proposalId: string;
  }): ProposalRecord {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'proposal.execute', null, params.proposalId);

    const proposal = this.store.getProposal(params.proposalId);
    if (!proposal || proposal.roomId !== room.roomId) {
      throw new ControlCoreError('PROPOSAL_NOT_FOUND', `Proposal "${params.proposalId}" not found.`);
    }

    const reject = (code: string, message: string): never => {
      this.store.recordAudit({
        eventType: 'proposal.execute',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: proposal.approverMemberId || null,
        targetId: proposal.proposalId,
        outcome: 'rejected',
        reason: code,
        detail: {
          proposalStatus: proposal.status,
          proposalEpoch: proposal.epoch,
          proposalSessionId: proposal.roomSessionId,
          proposalApprover: proposal.approverMemberId,
          currentHost: room.hostMemberId,
        },
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError(code, message);
    };

    if (room.mode === 'host_transfer_pending') {
      reject('HOST_TRANSFER_PENDING_FROZEN', 'Cannot execute proposals while host transfer is pending.');
    }
    if (
      room.taskState === 'paused' ||
      room.taskState === 'stopping' ||
      room.taskState === 'unknown' ||
      room.pendingStopId !== null
    ) {
      reject('ROOM_STOPPED_OR_PAUSED', 'Cannot execute proposals while room is stopping, paused, or unknown.');
    }
    if (proposal.status === 'invalidated') {
      reject('PROPOSAL_INVALIDATED', `Proposal "${proposal.proposalId}" was invalidated (${proposal.invalidatedReason}).`);
    }
    if (proposal.status !== 'approved') {
      reject('PROPOSAL_NOT_APPROVED', `Proposal "${proposal.proposalId}" status is "${proposal.status}".`);
    }
    if (proposal.roomSessionId !== room.roomSessionId) {
      reject('ROOM_SESSION_MISMATCH', 'Proposal session does not match active roomSessionId.');
    }
    if (proposal.epoch !== room.epoch) {
      reject('STALE_PROPOSAL_EPOCH', `Proposal epoch ${proposal.epoch} != active epoch ${room.epoch}.`);
    }
    if (proposal.approverMemberId !== room.hostMemberId) {
      reject('OLD_HOST_PROPOSAL_REJECTED', 'Proposal approver is no longer the current host.');
    }

    const nowIso = this.nowIso();
    const executed: ProposalRecord = {
      ...proposal,
      status: 'executed',
      updatedAt: nowIso,
    };
    this.store.saveProposal(executed);
    this.store.recordAudit({
      eventType: 'proposal.executed',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: proposal.approverMemberId,
      targetId: proposal.proposalId,
      outcome: 'ok',
      detail: { itemCount: proposal.items.length },
      createdAt: nowIso,
    });

    return executed;
  }

  // ==========================================================================
  // 7. Simulated Keyboard `turn.final` Validation (v0.4 §09, §11, §14)
  // ==========================================================================

  submitTurnFinal(roomId: string, input: TurnFinalInput): TurnFinalResult {
    const room = this.requireRoom(roomId);

    const drop = (reason: string, extra?: Record<string, unknown>): TurnFinalResult => {
      this.store.recordAudit({
        eventType: 'turn.final.dropped',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: input.sender,
        targetId: input.turnId,
        outcome: 'dropped',
        reason,
        detail: {
          turnId: input.turnId,
          inputRoomSessionId: input.roomSessionId,
          inputStartedEpoch: input.startedEpoch,
          inputEpoch: input.epoch,
          activeEpoch: room.epoch,
          roomMode: room.mode,
          taskState: room.taskState,
          currentHolder: room.grantHolderMemberId,
          pendingHolder: room.pendingGrantHolderMemberId,
          ...extra,
        },
        createdAt: this.nowIso(),
      });
      this.emitControl(room.roomId, {
        type: 'turn.final.dropped',
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        turnId: input.turnId,
        sender: input.sender,
        reason,
      });
      return {
        accepted: false,
        turnId: input.turnId,
        roomSessionId: input.roomSessionId,
        epoch: input.epoch,
        sender: input.sender,
        text: input.text,
        dropReason: reason,
      };
    };

    // 1. Session binding check
    if (input.roomSessionId !== room.roomSessionId) {
      return drop('ROOM_SESSION_MISMATCH');
    }

    // 2. Host transfer pending freeze
    if (room.mode === 'host_transfer_pending') {
      return drop('HOST_TRANSFER_PENDING_FROZEN');
    }

    // 3. Epoch span & freshness check (must start and end within current active epoch)
    if (input.startedEpoch !== input.epoch) {
      return drop('EPOCH_SPAN_MISMATCH');
    }
    if (input.epoch !== room.epoch) {
      return drop('STALE_EPOCH');
    }

    // 4. Stop.ack + re-observe barrier check (never accept B before barrier clears!)
    if (
      room.pendingStopId !== null ||
      !room.stopAckReceived ||
      !room.reobservedAfterStop ||
      room.taskState === 'stopping'
    ) {
      return drop('STOP_ACK_BARRIER_ACTIVE');
    }

    // 5. Room paused or unknown-awaiting-inspection check
    if (room.taskState === 'paused') {
      return drop('ROOM_PAUSED');
    }
    if (room.taskState === 'unknown') {
      return drop('ROOM_UNKNOWN_PAUSED');
    }

    // 6. Directed mode check
    if (room.mode !== 'directed' || input.mode !== 'directed') {
      return drop('ROOM_NOT_DIRECTED');
    }

    // 7. Sender identity, admission, device mutex, and grant holder check
    const sender = this.store.getMember(input.sender);
    if (!sender || sender.roomId !== room.roomId) {
      return drop('SENDER_NOT_FOUND');
    }
    if (sender.removed) {
      return drop('MEMBER_REMOVED');
    }
    if (!sender.admitted) {
      return drop('MEMBER_NOT_ADMITTED');
    }
    if (!sender.canBeDirected) {
      return drop('DEVICE_SESSION_SUPERSEDED');
    }
    if (!sender.connected) {
      return drop('SENDER_OFFLINE');
    }
    if (room.grantHolderMemberId !== sender.memberId) {
      return drop('SENDER_NOT_GRANT_HOLDER');
    }

    // 8. Grant expiration check
    if (room.grantExpiresAt && this.now() > Date.parse(room.grantExpiresAt)) {
      return drop('GRANT_EXPIRED');
    }

    // All invariants satisfied!
    this.store.recordAudit({
      eventType: 'turn.final.accepted',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: sender.memberId,
      targetId: input.turnId,
      outcome: 'ok',
      detail: {
        turnId: input.turnId,
        trackSid: input.trackSid,
        text: input.text,
      },
      createdAt: this.nowIso(),
    });

    this.emitControl(room.roomId, {
      type: 'turn.final.accepted',
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      turnId: input.turnId,
      sender: sender.memberId,
      text: input.text,
    });

    return {
      accepted: true,
      turnId: input.turnId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      sender: sender.memberId,
      text: input.text,
    };
  }

  // ==========================================================================
  // 8. Emergency Stop & Owner Recovery (v0.4 §06, §09, §12)
  // ==========================================================================

  triggerEmergencyStop(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
    reason?: string;
  }): { stopRequest: StopRequestEvent; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'emergency.stop', params.actorMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'emergency.stop');

    // Rate-limit non-owner emergency stop spam (v0.4 §12); Owner is never rate-limited.
    if (params.actorMemberId !== room.ownerMemberId) {
      const nowMs = this.now();
      const hits = (this.emergencyStopHits.get(params.actorMemberId) ?? []).filter(
        (ts) => nowMs - ts <= this.emergencyStopRateLimitWindowMs,
      );
      if (hits.length >= this.emergencyStopRateLimitCount) {
        this.store.recordAudit({
          eventType: 'emergency.stop',
          roomId: room.roomId,
          roomSessionId: room.roomSessionId,
          epoch: room.epoch,
          actorId: params.actorMemberId,
          outcome: 'rejected',
          reason: 'EMERGENCY_STOP_RATE_LIMITED',
          createdAt: new Date(nowMs).toISOString(),
        });
        throw new ControlCoreError(
          'EMERGENCY_STOP_RATE_LIMITED',
          'Participant emergency stop rate limit exceeded.',
        );
      }
      hits.push(nowMs);
      this.emergencyStopHits.set(params.actorMemberId, hits);
    }

    this.clearHostTransferTimer(room.roomId);
    this.clearPendingCommit(room.roomId);

    const nowIso = this.nowIso();
    let stopRequest!: StopRequestEvent;

    this.store.runInTransaction(() => {
      const nextEpoch = room.epoch + 1;
      const stopId = randomId('stop');

      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        mode: 'observing',
        taskState: 'stopping',
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingTransfer: null,
        pendingStopId: stopId,
        stopAckReceived: false,
        reobservedAfterStop: false,
        updatedAt: nowIso,
      });

      this.stopBarrierPurpose.set(room.roomId, 'EMERGENCY_STOP');

      stopRequest = {
        type: 'stop.request',
        roomSessionId: room.roomSessionId,
        stopId,
        epoch: nextEpoch,
        by: params.actorMemberId,
        reason: params.reason ?? 'EMERGENCY_STOP',
      };

      this.store.recordAudit({
        eventType: 'emergency.stop',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        outcome: 'ok',
        reason: params.reason ?? 'EMERGENCY_STOP',
        detail: { stopId },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, stopRequest);
    return { stopRequest, snapshot: this.getRoomSnapshot(room.roomId) };
  }

  ownerResume(params: {
    roomId: string;
    roomSessionId: string;
    actorMemberId: string;
  }): { epoch: number; snapshot: RoomSnapshot } {
    const room = this.requireRoom(params.roomId);
    this.assertRoomSession(room, params.roomSessionId, 'owner.resume', params.actorMemberId);
    this.assertActiveMember(room, params.actorMemberId, 'owner.resume');

    if (params.actorMemberId !== room.ownerMemberId) {
      this.store.recordAudit({
        eventType: 'owner.resume',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: room.epoch,
        actorId: params.actorMemberId,
        outcome: 'rejected',
        reason: 'OWNER_ONLY_ACTION',
        createdAt: this.nowIso(),
      });
      throw new ControlCoreError('OWNER_ONLY_ACTION', 'Only the device owner can resume execution after pause.');
    }

    const nowIso = this.nowIso();
    const nextEpoch = room.epoch + 1;

    this.store.runInTransaction(() => {
      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        mode: 'observing',
        taskState: 'idle',
        pendingStopId: null,
        stopAckReceived: true,
        reobservedAfterStop: true,
        updatedAt: nowIso,
      });
      this.store.recordAudit({
        eventType: 'owner.resumed',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: params.actorMemberId,
        outcome: 'ok',
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, {
      type: 'owner.resumed',
      roomSessionId: room.roomSessionId,
      epoch: nextEpoch,
      byOwner: params.actorMemberId,
    });

    return { epoch: nextEpoch, snapshot: this.getRoomSnapshot(room.roomId) };
  }

  // ==========================================================================
  // 9. Disconnects, Host Disconnect Timeout & Daemon Heartbeat Watchdog
  // ==========================================================================

  handleMemberDisconnect(roomId: string, memberId: string): {
    stopRequest?: StopRequestEvent;
    hostGraceStarted?: boolean;
    snapshot: RoomSnapshot;
  } {
    const room = this.requireRoom(roomId);
    const member = this.store.getMember(memberId);
    if (!member || member.roomId !== roomId || member.removed) {
      return { snapshot: this.getRoomSnapshot(roomId) };
    }

    const nowIso = this.nowIso();
    let stopRequest: StopRequestEvent | undefined;
    let hostGraceStarted = false;

    this.store.runInTransaction(() => {
      this.store.saveMember({
        ...member,
        connected: false,
        disconnectedAt: nowIso,
      });

      // Owner offline -> immediately pause entire room (v0.4 §06)
      if (member.memberId === room.ownerMemberId) {
        const nextEpoch = room.epoch + 1;
        const stopId = randomId('stop');
        this.clearHostTransferTimer(room.roomId);
        this.clearPendingCommit(room.roomId);
        this.store.saveRoom({
          ...room,
          epoch: nextEpoch,
          mode: 'observing',
          taskState: 'paused',
          grantHolderMemberId: null,
          grantExpiresAt: null,
          pendingGrantHolderMemberId: null,
          pendingGrantTtlMs: null,
          pendingTransfer: null,
          pendingStopId: stopId,
          stopAckReceived: false,
          reobservedAfterStop: false,
          updatedAt: nowIso,
        });
        this.stopBarrierPurpose.set(room.roomId, 'OWNER_OFFLINE');
        stopRequest = {
          type: 'stop.request',
          roomSessionId: room.roomSessionId,
          stopId,
          epoch: nextEpoch,
          by: 'system',
          reason: 'OWNER_OFFLINE',
        };
        this.store.recordAudit({
          eventType: 'owner.offline_paused',
          roomId: room.roomId,
          roomSessionId: room.roomSessionId,
          epoch: nextEpoch,
          actorId: member.memberId,
          outcome: 'system',
          reason: 'OWNER_OFFLINE',
          detail: { stopId },
          createdAt: nowIso,
        });
        return;
      }

      // Granted speaker offline -> immediately revoke grant (v0.4 §09)
      if (
        room.grantHolderMemberId === member.memberId ||
        room.pendingGrantHolderMemberId === member.memberId
      ) {
        const nextEpoch = room.epoch + 1;
        const stopId = randomId('stop');
        this.clearPendingCommit(room.roomId);
        this.store.saveRoom({
          ...room,
          epoch: nextEpoch,
          mode: room.mode === 'directed' ? 'observing' : room.mode,
          taskState: 'stopping',
          grantHolderMemberId: null,
          grantExpiresAt: null,
          pendingGrantHolderMemberId: null,
          pendingGrantTtlMs: null,
          pendingStopId: stopId,
          stopAckReceived: false,
          reobservedAfterStop: false,
          updatedAt: nowIso,
        });
        this.stopBarrierPurpose.set(room.roomId, 'HOLDER_OFFLINE');
        stopRequest = {
          type: 'stop.request',
          roomSessionId: room.roomSessionId,
          stopId,
          epoch: nextEpoch,
          by: 'system',
          reason: 'HOLDER_OFFLINE',
        };
        this.store.recordAudit({
          eventType: 'grant.revoked_offline',
          roomId: room.roomId,
          roomSessionId: room.roomSessionId,
          epoch: nextEpoch,
          actorId: 'system',
          targetId: member.memberId,
          outcome: 'system',
          reason: 'HOLDER_OFFLINE',
          detail: { stopId },
          createdAt: nowIso,
        });
      }

      // Non-owner host offline -> start grace timer (default 30s) before returning host to owner (v0.4 §06)
      if (member.memberId === room.hostMemberId && member.memberId !== room.ownerMemberId) {
        hostGraceStarted = true;
        this.store.recordAudit({
          eventType: 'host.disconnected',
          roomId: room.roomId,
          roomSessionId: room.roomSessionId,
          epoch: this.requireRoom(room.roomId).epoch,
          actorId: member.memberId,
          outcome: 'system',
          detail: { graceMs: this.hostDisconnectGraceMs },
          createdAt: nowIso,
        });
      }
    });

    if (hostGraceStarted) {
      this.clearHostDisconnectTimer(room.roomId);
      const timer = setTimeout(() => {
        this.triggerHostDisconnectTimeout(room.roomId, member.memberId);
      }, this.hostDisconnectGraceMs);
      timer.unref?.();
      this.hostDisconnectTimers.set(room.roomId, timer);
    }

    if (stopRequest) {
      this.emitControl(room.roomId, stopRequest);
    }

    return {
      stopRequest,
      hostGraceStarted,
      snapshot: this.getRoomSnapshot(roomId),
    };
  }

  handleMemberReconnect(roomId: string, memberId: string): RoomSnapshot {
    const room = this.requireRoom(roomId);
    const member = this.assertActiveMember(room, memberId, 'member.reconnected');
    const nowIso = this.nowIso();

    this.store.saveMember({
      ...member,
      connected: true,
      disconnectedAt: null,
    });

    if (member.memberId === room.hostMemberId) {
      this.clearHostDisconnectTimer(room.roomId);
    }

    this.store.recordAudit({
      eventType: 'member.reconnected',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: member.memberId,
      outcome: 'ok',
      createdAt: nowIso,
    });

    return this.getRoomSnapshot(roomId);
  }

  /**
   * Executes host disconnect timeout: pauses execution, returns host to owner,
   * invalidates unexecuted proposals, bumps epoch, and emits stop.request.
   */
  triggerHostDisconnectTimeout(roomId: string, disconnectedHostId: string): StopRequestEvent | null {
    this.clearHostDisconnectTimer(roomId);
    const room = this.store.getRoom(roomId);
    if (!room || !room.ownerMemberId) return null;
    if (room.hostMemberId !== disconnectedHostId || room.hostMemberId === room.ownerMemberId) {
      return null;
    }
    const hostMember = this.store.getMember(disconnectedHostId);
    if (hostMember && hostMember.connected) {
      return null;
    }

    this.clearHostTransferTimer(room.roomId);
    this.clearPendingCommit(room.roomId);

    const nowIso = this.nowIso();
    let stopRequest!: StopRequestEvent;

    this.store.runInTransaction(() => {
      const nextEpoch = room.epoch + 1;
      const stopId = randomId('stop');
      const invalidatedProposalIds = this.store.invalidateUnexecutedProposals(
        room.roomId,
        'HOST_DISCONNECT_TIMEOUT',
        nowIso,
      );

      this.store.saveRoom({
        ...room,
        epoch: nextEpoch,
        hostMemberId: room.ownerMemberId,
        mode: 'observing',
        taskState: 'paused',
        grantHolderMemberId: null,
        grantExpiresAt: null,
        pendingGrantHolderMemberId: null,
        pendingGrantTtlMs: null,
        pendingTransfer: null,
        pendingStopId: stopId,
        stopAckReceived: false,
        reobservedAfterStop: false,
        updatedAt: nowIso,
      });

      this.stopBarrierPurpose.set(room.roomId, 'HOST_DISCONNECT_TIMEOUT');

      stopRequest = {
        type: 'stop.request',
        roomSessionId: room.roomSessionId,
        stopId,
        epoch: nextEpoch,
        by: 'system',
        reason: 'HOST_DISCONNECT_TIMEOUT',
      };

      this.store.recordAudit({
        eventType: 'host.returned_to_owner',
        roomId: room.roomId,
        roomSessionId: room.roomSessionId,
        epoch: nextEpoch,
        actorId: 'system',
        targetId: room.ownerMemberId,
        outcome: 'system',
        reason: 'HOST_DISCONNECT_TIMEOUT',
        detail: {
          previousHost: disconnectedHostId,
          returnedToOwner: room.ownerMemberId,
          stopId,
          invalidatedProposalIds,
        },
        createdAt: nowIso,
      });
    });

    this.emitControl(room.roomId, stopRequest);
    return stopRequest;
  }

  recordDaemonHeartbeat(roomId: string, daemonId: string): {
    roomSessionId: string;
    epoch: number;
    serverTimeMs: number;
  } {
    const room = this.requireRoom(roomId);
    if (room.daemonId && room.daemonId !== daemonId) {
      throw new ControlCoreError('DAEMON_ID_MISMATCH', `Expected daemon "${room.daemonId}", got "${daemonId}".`);
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    this.store.saveRoom({
      ...room,
      daemonConnected: true,
      daemonLastHeartbeatAt: nowIso,
      updatedAt: nowIso,
    });

    this.resetDaemonHeartbeatWatchdog(room.roomId);

    return {
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      serverTimeMs: nowMs,
    };
  }

  private resetDaemonHeartbeatWatchdog(roomId: string): void {
    const existing = this.daemonHeartbeatTimers.get(roomId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      const latest = this.store.getRoom(roomId);
      if (!latest || !latest.daemonConnected) return;
      const nowIso = this.nowIso();
      const nextEpoch = latest.epoch + 1;
      this.clearPendingCommit(roomId);

      this.store.runInTransaction(() => {
        this.store.saveRoom({
          ...latest,
          epoch: nextEpoch,
          mode: 'observing',
          taskState: 'paused',
          grantHolderMemberId: null,
          grantExpiresAt: null,
          pendingGrantHolderMemberId: null,
          pendingGrantTtlMs: null,
          daemonConnected: false,
          updatedAt: nowIso,
        });
        this.store.recordAudit({
          eventType: 'daemon.heartbeat_timeout',
          roomId: latest.roomId,
          roomSessionId: latest.roomSessionId,
          epoch: nextEpoch,
          actorId: 'system',
          targetId: latest.daemonId,
          outcome: 'system',
          reason: 'HEARTBEAT_TIMEOUT_3S',
          detail: { timeoutMs: this.daemonHeartbeatTimeoutMs },
          createdAt: nowIso,
        });
      });
    }, this.daemonHeartbeatTimeoutMs);
    timer.unref?.();
    this.daemonHeartbeatTimers.set(roomId, timer);
  }

  // ==========================================================================
  // 10. LiveKit Token Minting (v0.4 §04 & §12)
  // ==========================================================================

  async mintLiveKitTokenForMember(params: {
    roomId: string;
    memberId: string;
    ttlSeconds?: number;
  }): Promise<MintedRoomToken> {
    const room = this.requireRoom(params.roomId);
    const member = this.assertActiveMember(room, params.memberId, 'livekit.token_mint');

    const token = await this.livekit.mintToken({
      roomName: room.livekitRoomName,
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      roomGeneration: room.livekitRoomGeneration,
      identity: member.memberId,
      name: member.nickname,
      kind: member.role === 'owner' ? 'owner' : member.admitted ? 'participant' : 'observer',
      admitted: member.admitted,
      ttlSeconds: params.ttlSeconds,
    });

    this.store.recordAudit({
      eventType: 'livekit.token_minted',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: member.memberId,
      outcome: 'ok',
      detail: {
        kind: token.kind,
        canPublishScreen: token.canPublishScreen,
        canPublishMicrophone: token.canPublishMicrophone,
        livekitRoomName: token.roomName,
      },
      createdAt: this.nowIso(),
    });

    return token;
  }

  async mintLiveKitTokenForDaemon(params: {
    roomId: string;
    daemonId: string;
    ttlSeconds?: number;
  }): Promise<MintedRoomToken> {
    const room = this.requireRoom(params.roomId);
    if (room.daemonId !== params.daemonId) {
      throw new ControlCoreError('DAEMON_ID_MISMATCH', 'Daemon is not paired with this room.');
    }

    const token = await this.livekit.mintToken({
      roomName: room.livekitRoomName,
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      roomGeneration: room.livekitRoomGeneration,
      identity: `daemon:${params.daemonId}`,
      name: `HostDaemon-${params.daemonId}`,
      kind: 'host-daemon',
      admitted: true,
      ttlSeconds: params.ttlSeconds,
    });

    this.store.recordAudit({
      eventType: 'livekit.daemon_token_minted',
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      actorId: params.daemonId,
      outcome: 'ok',
      detail: {
        identity: token.identity,
        canPublishScreen: token.canPublishScreen,
        livekitRoomName: token.roomName,
      },
      createdAt: this.nowIso(),
    });

    return token;
  }

  // ==========================================================================
  // 11. Read Models & Cleanup
  // ==========================================================================

  recordPipelineAudit(entry: {
    eventType: string;
    roomId: string;
    roomSessionId: string;
    epoch: number;
    actorId?: string | null;
    targetId?: string | null;
    outcome: 'ok' | 'rejected' | 'dropped' | 'system';
    reason?: string | null;
    detail?: Record<string, unknown>;
  }): AuditEventRecord {
    return this.store.recordAudit({
      ...entry,
      createdAt: this.nowIso(),
    });
  }

  getRoomSnapshot(roomId: string): RoomSnapshot {
    const room = this.requireRoom(roomId);
    const members = this.store.listMembers(roomId).map(toPublicMember);
    const proposals = this.store.listProposals(roomId);
    return {
      roomId: room.roomId,
      roomSessionId: room.roomSessionId,
      epoch: room.epoch,
      mode: room.mode,
      taskState: room.taskState,
      ownerMemberId: room.ownerMemberId,
      hostMemberId: room.hostMemberId,
      grantHolderMemberId: room.grantHolderMemberId,
      grantExpiresAt: room.grantExpiresAt,
      pendingGrantHolderMemberId: room.pendingGrantHolderMemberId,
      pendingStopId: room.pendingStopId,
      stopAckReceived: room.stopAckReceived,
      reobservedAfterStop: room.reobservedAfterStop,
      pendingTransfer: room.pendingTransfer,
      highSensitivityMode: room.highSensitivityMode,
      daemonId: room.daemonId,
      daemonConnected: room.daemonConnected,
      livekitRoomName: room.livekitRoomName,
      livekitRoomGeneration: room.livekitRoomGeneration,
      members,
      proposals,
    };
  }

  listAuditEvents(roomId: string, limit = 200): AuditEventRecord[] {
    return this.store.listAuditEvents(roomId, limit);
  }

  private clearHostTransferTimer(roomId: string): void {
    const t = this.hostTransferTimers.get(roomId);
    if (t) {
      clearTimeout(t);
      this.hostTransferTimers.delete(roomId);
    }
  }

  private clearHostDisconnectTimer(roomId: string): void {
    const t = this.hostDisconnectTimers.get(roomId);
    if (t) {
      clearTimeout(t);
      this.hostDisconnectTimers.delete(roomId);
    }
  }

  private clearPendingCommit(roomId: string): void {
    const ctx = this.pendingCommits.get(roomId);
    if (ctx) {
      clearTimeout(ctx.timer);
      this.pendingCommits.delete(roomId);
    }
  }

  close(): void {
    for (const t of this.hostTransferTimers.values()) clearTimeout(t);
    for (const t of this.hostDisconnectTimers.values()) clearTimeout(t);
    for (const t of this.daemonHeartbeatTimers.values()) clearTimeout(t);
    for (const c of this.pendingCommits.values()) clearTimeout(c.timer);
    this.hostTransferTimers.clear();
    this.hostDisconnectTimers.clear();
    this.daemonHeartbeatTimers.clear();
    this.pendingCommits.clear();
    this.store.close();
  }
}
