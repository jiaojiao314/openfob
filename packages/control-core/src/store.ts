import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AuditEventRecord,
  DeviceCredentialRecord,
  MemberRecord,
  MemberRole,
  PairingCodeRecord,
  PendingHostTransfer,
  ProposalItem,
  ProposalRecord,
  ProposalStatus,
  RoomMode,
  RoomRecord,
  TaskState,
} from './types.js';

export class ControlCoreStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 3000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        room_session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        mode TEXT NOT NULL,
        task_state TEXT NOT NULL,
        owner_member_id TEXT,
        host_member_id TEXT,
        grant_holder_member_id TEXT,
        grant_expires_at TEXT,
        pending_grant_holder_member_id TEXT,
        pending_grant_ttl_ms INTEGER,
        pending_stop_id TEXT,
        stop_ack_received INTEGER NOT NULL DEFAULT 1,
        reobserved_after_stop INTEGER NOT NULL DEFAULT 1,
        pending_transfer_json TEXT,
        high_sensitivity_mode INTEGER NOT NULL DEFAULT 0,
        daemon_id TEXT,
        daemon_connected INTEGER NOT NULL DEFAULT 0,
        daemon_last_heartbeat_at TEXT,
        livekit_room_name TEXT NOT NULL,
        livekit_room_generation INTEGER NOT NULL DEFAULT 1,
        invite_token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        daemon_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        consumed_at TEXT,
        failed_attempts INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS device_credentials (
        device_id TEXT PRIMARY KEY,
        daemon_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        owner_member_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS members (
        member_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        nickname TEXT NOT NULL,
        role TEXT NOT NULL,
        admitted INTEGER NOT NULL DEFAULT 0,
        can_be_directed INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0,
        connected INTEGER NOT NULL DEFAULT 1,
        token_hash TEXT NOT NULL,
        token_issued_at TEXT NOT NULL,
        disconnected_at TEXT,
        admitted_at TEXT,
        removed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id);
      CREATE INDEX IF NOT EXISTS idx_members_token_hash ON members(token_hash);
      CREATE INDEX IF NOT EXISTS idx_members_user ON members(room_id, user_id);

      CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        room_session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        approver_member_id TEXT NOT NULL,
        owner_verified INTEGER NOT NULL DEFAULT 0,
        items_json TEXT NOT NULL,
        status TEXT NOT NULL,
        invalidated_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_proposals_room ON proposals(room_id);

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        room_id TEXT NOT NULL,
        room_session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        actor_id TEXT,
        target_id TEXT,
        outcome TEXT NOT NULL,
        reason TEXT,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_room ON audit_events(room_id, id);
    `);
  }

  runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --------------------------------------------------------------------------
  // Rooms
  // --------------------------------------------------------------------------

  listRooms(): RoomRecord[] {
    const rows = this.db.prepare(`SELECT * FROM rooms ORDER BY created_at ASC`).all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapRoomRow(r));
  }

  getRoom(roomId: string): RoomRecord | null {
    const row = this.db.prepare(`SELECT * FROM rooms WHERE room_id = ?`).get(roomId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRoomRow(row) : null;
  }

  getRoomByInviteToken(inviteToken: string): RoomRecord | null {
    const row = this.db.prepare(`SELECT * FROM rooms WHERE invite_token = ?`).get(inviteToken) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRoomRow(row) : null;
  }

  saveRoom(room: RoomRecord): void {
    const existing = this.getRoom(room.roomId);
    if (existing && room.epoch < existing.epoch) {
      throw new Error(
        `MONOTONIC_EPOCH_VIOLATION: cannot regress room "${room.roomId}" epoch from ${existing.epoch} to ${room.epoch}`,
      );
    }
    this.db
      .prepare(
        `INSERT INTO rooms (
          room_id, room_session_id, epoch, mode, task_state,
          owner_member_id, host_member_id,
          grant_holder_member_id, grant_expires_at,
          pending_grant_holder_member_id, pending_grant_ttl_ms,
          pending_stop_id, stop_ack_received, reobserved_after_stop,
          pending_transfer_json, high_sensitivity_mode,
          daemon_id, daemon_connected, daemon_last_heartbeat_at,
          livekit_room_name, livekit_room_generation, invite_token,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?,
          ?, ?,
          ?, ?, ?,
          ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?
        )
        ON CONFLICT(room_id) DO UPDATE SET
          room_session_id = excluded.room_session_id,
          epoch = excluded.epoch,
          mode = excluded.mode,
          task_state = excluded.task_state,
          owner_member_id = excluded.owner_member_id,
          host_member_id = excluded.host_member_id,
          grant_holder_member_id = excluded.grant_holder_member_id,
          grant_expires_at = excluded.grant_expires_at,
          pending_grant_holder_member_id = excluded.pending_grant_holder_member_id,
          pending_grant_ttl_ms = excluded.pending_grant_ttl_ms,
          pending_stop_id = excluded.pending_stop_id,
          stop_ack_received = excluded.stop_ack_received,
          reobserved_after_stop = excluded.reobserved_after_stop,
          pending_transfer_json = excluded.pending_transfer_json,
          high_sensitivity_mode = excluded.high_sensitivity_mode,
          daemon_id = excluded.daemon_id,
          daemon_connected = excluded.daemon_connected,
          daemon_last_heartbeat_at = excluded.daemon_last_heartbeat_at,
          livekit_room_name = excluded.livekit_room_name,
          livekit_room_generation = excluded.livekit_room_generation,
          invite_token = excluded.invite_token,
          updated_at = excluded.updated_at`,
      )
      .run(
        room.roomId,
        room.roomSessionId,
        room.epoch,
        room.mode,
        room.taskState,
        room.ownerMemberId,
        room.hostMemberId,
        room.grantHolderMemberId,
        room.grantExpiresAt,
        room.pendingGrantHolderMemberId,
        room.pendingGrantTtlMs,
        room.pendingStopId,
        room.stopAckReceived ? 1 : 0,
        room.reobservedAfterStop ? 1 : 0,
        room.pendingTransfer ? JSON.stringify(room.pendingTransfer) : null,
        room.highSensitivityMode ? 1 : 0,
        room.daemonId,
        room.daemonConnected ? 1 : 0,
        room.daemonLastHeartbeatAt,
        room.livekitRoomName,
        room.livekitRoomGeneration,
        room.inviteToken,
        room.createdAt,
        room.updatedAt,
      );
  }

  private mapRoomRow(row: Record<string, unknown>): RoomRecord {
    return {
      roomId: String(row.room_id),
      roomSessionId: String(row.room_session_id),
      epoch: Number(row.epoch),
      mode: row.mode as RoomMode,
      taskState: row.task_state as TaskState,
      ownerMemberId: row.owner_member_id ? String(row.owner_member_id) : null,
      hostMemberId: row.host_member_id ? String(row.host_member_id) : null,
      grantHolderMemberId: row.grant_holder_member_id ? String(row.grant_holder_member_id) : null,
      grantExpiresAt: row.grant_expires_at ? String(row.grant_expires_at) : null,
      pendingGrantHolderMemberId: row.pending_grant_holder_member_id
        ? String(row.pending_grant_holder_member_id)
        : null,
      pendingGrantTtlMs:
        row.pending_grant_ttl_ms !== null && row.pending_grant_ttl_ms !== undefined
          ? Number(row.pending_grant_ttl_ms)
          : null,
      pendingStopId: row.pending_stop_id ? String(row.pending_stop_id) : null,
      stopAckReceived: Number(row.stop_ack_received) === 1,
      reobservedAfterStop: Number(row.reobserved_after_stop) === 1,
      pendingTransfer: row.pending_transfer_json
        ? (JSON.parse(String(row.pending_transfer_json)) as PendingHostTransfer)
        : null,
      highSensitivityMode: Number(row.high_sensitivity_mode) === 1,
      daemonId: row.daemon_id ? String(row.daemon_id) : null,
      daemonConnected: Number(row.daemon_connected) === 1,
      daemonLastHeartbeatAt: row.daemon_last_heartbeat_at ? String(row.daemon_last_heartbeat_at) : null,
      livekitRoomName: String(row.livekit_room_name),
      livekitRoomGeneration: Number(row.livekit_room_generation),
      inviteToken: String(row.invite_token),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // --------------------------------------------------------------------------
  // Pairing Codes
  // --------------------------------------------------------------------------

  insertPairingCode(record: PairingCodeRecord): void {
    this.db
      .prepare(
        `INSERT INTO pairing_codes (
          code, daemon_id, room_id, created_at, expires_at, consumed, consumed_at, failed_attempts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.code,
        record.daemonId,
        record.roomId,
        record.createdAt,
        record.expiresAt,
        record.consumed ? 1 : 0,
        record.consumedAt,
        record.failedAttempts,
      );
  }

  getPairingCode(code: string): PairingCodeRecord | null {
    const row = this.db.prepare(`SELECT * FROM pairing_codes WHERE code = ?`).get(code) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      code: String(row.code),
      daemonId: String(row.daemon_id),
      roomId: String(row.room_id),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      consumed: Number(row.consumed) === 1,
      consumedAt: row.consumed_at ? String(row.consumed_at) : null,
      failedAttempts: Number(row.failed_attempts),
    };
  }

  markPairingCodeConsumed(code: string, consumedAt: string): void {
    this.db
      .prepare(`UPDATE pairing_codes SET consumed = 1, consumed_at = ? WHERE code = ?`)
      .run(consumedAt, code);
  }

  // --------------------------------------------------------------------------
  // Device Credentials
  // --------------------------------------------------------------------------

  insertDeviceCredential(cred: DeviceCredentialRecord): void {
    this.db
      .prepare(
        `INSERT INTO device_credentials (
          device_id, daemon_id, room_id, owner_member_id, token_hash, issued_at, revoked
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cred.deviceId,
        cred.daemonId,
        cred.roomId,
        cred.ownerMemberId,
        cred.tokenHash,
        cred.issuedAt,
        cred.revoked ? 1 : 0,
      );
  }

  revokeDeviceCredentialsForRoom(roomId: string): void {
    this.db.prepare(`UPDATE device_credentials SET revoked = 1 WHERE room_id = ?`).run(roomId);
  }

  findDeviceCredentialByTokenHash(tokenHash: string): DeviceCredentialRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM device_credentials WHERE token_hash = ?`)
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      deviceId: String(row.device_id),
      daemonId: String(row.daemon_id),
      roomId: String(row.room_id),
      ownerMemberId: String(row.owner_member_id),
      tokenHash: String(row.token_hash),
      issuedAt: String(row.issued_at),
      revoked: Number(row.revoked) === 1,
    };
  }

  // --------------------------------------------------------------------------
  // Members
  // --------------------------------------------------------------------------

  saveMember(member: MemberRecord): void {
    this.db
      .prepare(
        `INSERT INTO members (
          member_id, room_id, user_id, device_id, nickname, role,
          admitted, can_be_directed, removed, connected,
          token_hash, token_issued_at, disconnected_at, admitted_at, removed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(member_id) DO UPDATE SET
          user_id = excluded.user_id,
          device_id = excluded.device_id,
          nickname = excluded.nickname,
          role = excluded.role,
          admitted = excluded.admitted,
          can_be_directed = excluded.can_be_directed,
          removed = excluded.removed,
          connected = excluded.connected,
          token_hash = excluded.token_hash,
          token_issued_at = excluded.token_issued_at,
          disconnected_at = excluded.disconnected_at,
          admitted_at = excluded.admitted_at,
          removed_at = excluded.removed_at`,
      )
      .run(
        member.memberId,
        member.roomId,
        member.userId,
        member.deviceId,
        member.nickname,
        member.role,
        member.admitted ? 1 : 0,
        member.canBeDirected ? 1 : 0,
        member.removed ? 1 : 0,
        member.connected ? 1 : 0,
        member.tokenHash,
        member.tokenIssuedAt,
        member.disconnectedAt,
        member.admittedAt,
        member.removedAt,
      );
  }

  getMember(memberId: string): MemberRecord | null {
    const row = this.db.prepare(`SELECT * FROM members WHERE member_id = ?`).get(memberId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMemberRow(row) : null;
  }

  findMemberByTokenHash(tokenHash: string): MemberRecord | null {
    const row = this.db.prepare(`SELECT * FROM members WHERE token_hash = ?`).get(tokenHash) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMemberRow(row) : null;
  }

  listMembers(roomId: string): MemberRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM members WHERE room_id = ? ORDER BY token_issued_at ASC, member_id ASC`)
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemberRow(r));
  }

  listMembersByUser(roomId: string, userId: string): MemberRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM members WHERE room_id = ? AND user_id = ? ORDER BY token_issued_at ASC`)
      .all(roomId, userId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemberRow(r));
  }

  private mapMemberRow(row: Record<string, unknown>): MemberRecord {
    return {
      memberId: String(row.member_id),
      roomId: String(row.room_id),
      userId: String(row.user_id),
      deviceId: String(row.device_id),
      nickname: String(row.nickname),
      role: row.role as MemberRole,
      admitted: Number(row.admitted) === 1,
      canBeDirected: Number(row.can_be_directed) === 1,
      removed: Number(row.removed) === 1,
      connected: Number(row.connected) === 1,
      tokenHash: String(row.token_hash),
      tokenIssuedAt: String(row.token_issued_at),
      disconnectedAt: row.disconnected_at ? String(row.disconnected_at) : null,
      admittedAt: row.admitted_at ? String(row.admitted_at) : null,
      removedAt: row.removed_at ? String(row.removed_at) : null,
    };
  }

  // --------------------------------------------------------------------------
  // Proposals
  // --------------------------------------------------------------------------

  saveProposal(proposal: ProposalRecord): void {
    this.db
      .prepare(
        `INSERT INTO proposals (
          proposal_id, room_id, revision, room_session_id, epoch,
          approver_member_id, owner_verified, items_json, status,
          invalidated_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proposal_id) DO UPDATE SET
          revision = excluded.revision,
          room_session_id = excluded.room_session_id,
          epoch = excluded.epoch,
          approver_member_id = excluded.approver_member_id,
          owner_verified = excluded.owner_verified,
          items_json = excluded.items_json,
          status = excluded.status,
          invalidated_reason = excluded.invalidated_reason,
          updated_at = excluded.updated_at`,
      )
      .run(
        proposal.proposalId,
        proposal.roomId,
        proposal.revision,
        proposal.roomSessionId,
        proposal.epoch,
        proposal.approverMemberId,
        proposal.ownerVerified ? 1 : 0,
        JSON.stringify(proposal.items),
        proposal.status,
        proposal.invalidatedReason,
        proposal.createdAt,
        proposal.updatedAt,
      );
  }

  getProposal(proposalId: string): ProposalRecord | null {
    const row = this.db.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(proposalId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProposalRow(row) : null;
  }

  listProposals(roomId: string): ProposalRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM proposals WHERE room_id = ? ORDER BY created_at ASC`)
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProposalRow(r));
  }

  invalidateUnexecutedProposals(roomId: string, reason: string, updatedAt: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT proposal_id FROM proposals WHERE room_id = ? AND status IN ('draft', 'approved')`,
      )
      .all(roomId) as Array<{ proposal_id: string }>;

    if (rows.length === 0) return [];

    this.db
      .prepare(
        `UPDATE proposals
         SET status = 'invalidated', invalidated_reason = ?, updated_at = ?
         WHERE room_id = ? AND status IN ('draft', 'approved')`,
      )
      .run(reason, updatedAt, roomId);

    return rows.map((r) => r.proposal_id);
  }

  private mapProposalRow(row: Record<string, unknown>): ProposalRecord {
    return {
      proposalId: String(row.proposal_id),
      roomId: String(row.room_id),
      revision: Number(row.revision),
      roomSessionId: String(row.room_session_id),
      epoch: Number(row.epoch),
      approverMemberId: String(row.approver_member_id),
      ownerVerified: Number(row.owner_verified) === 1,
      items: JSON.parse(String(row.items_json)) as ProposalItem[],
      status: row.status as ProposalStatus,
      invalidatedReason: row.invalidated_reason ? String(row.invalidated_reason) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // --------------------------------------------------------------------------
  // Audit Log
  // --------------------------------------------------------------------------

  recordAudit(entry: {
    eventType: string;
    roomId: string;
    roomSessionId: string;
    epoch: number;
    actorId?: string | null;
    targetId?: string | null;
    outcome: 'ok' | 'rejected' | 'dropped' | 'system';
    reason?: string | null;
    detail?: Record<string, unknown>;
    createdAt: string;
  }): AuditEventRecord {
    const res = this.db
      .prepare(
        `INSERT INTO audit_events (
          event_type, room_id, room_session_id, epoch,
          actor_id, target_id, outcome, reason, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.eventType,
        entry.roomId,
        entry.roomSessionId,
        entry.epoch,
        entry.actorId ?? null,
        entry.targetId ?? null,
        entry.outcome,
        entry.reason ?? null,
        JSON.stringify(entry.detail ?? {}),
        entry.createdAt,
      );

    return {
      id: Number(res.lastInsertRowid),
      eventType: entry.eventType,
      roomId: entry.roomId,
      roomSessionId: entry.roomSessionId,
      epoch: entry.epoch,
      actorId: entry.actorId ?? null,
      targetId: entry.targetId ?? null,
      outcome: entry.outcome,
      reason: entry.reason ?? null,
      detail: entry.detail ?? {},
      createdAt: entry.createdAt,
    };
  }

  listAuditEvents(roomId: string, limit = 200): AuditEventRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM audit_events WHERE room_id = ? ORDER BY id ASC LIMIT ?`)
      .all(roomId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      eventType: String(r.event_type),
      roomId: String(r.room_id),
      roomSessionId: String(r.room_session_id),
      epoch: Number(r.epoch),
      actorId: r.actor_id ? String(r.actor_id) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      outcome: r.outcome as AuditEventRecord['outcome'],
      reason: r.reason ? String(r.reason) : null,
      detail: JSON.parse(String(r.detail_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}
