import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonGateState, SessionRecord, StepResult, StepStatus } from './types.js';

export interface StoredStepRow {
  stepId: string;
  roomSessionId: string;
  runId: string;
  epoch: number;
  status: StepStatus;
  result: StepResult | null;
  createdAt: string;
  updatedAt: string;
}

export class HostStateStore {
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

      CREATE TABLE IF NOT EXISTS session_epochs (
        room_session_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS step_log (
        step_id TEXT PRIMARY KEY,
        room_session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        room_session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    this.recoverInterruptedSteps();
  }

  /**
   * Any step left in 'executing' from a prior crash is immediately transitioned
   * to 'unknown' on daemon startup (v0.4 §11).
   */
  private recoverInterruptedSteps(): number {
    const rows = this.db
      .prepare(`SELECT step_id, room_session_id, run_id, epoch FROM step_log WHERE status = 'executing'`)
      .all() as Array<{ step_id: string; room_session_id: string; run_id: string; epoch: number }>;

    if (rows.length === 0) return 0;

    const now = new Date().toISOString();
    const update = this.db.prepare(
      `UPDATE step_log SET status = 'unknown', result_json = ?, updated_at = ? WHERE step_id = ?`,
    );

    for (const row of rows) {
      const recoveredResult: StepResult = {
        stepId: row.step_id,
        runId: row.run_id,
        roomSessionId: row.room_session_id,
        epoch: row.epoch,
        status: 'unknown',
        before: null,
        after: null,
        reason: 'DAEMON_CRASHED_BEFORE_COMPLETION',
      };
      update.run(JSON.stringify(recoveredResult), now, row.step_id);
    }
    return rows.length;
  }

  getSession(roomSessionId: string): SessionRecord | null {
    const row = this.db
      .prepare(`SELECT room_session_id, epoch, state, updated_at FROM session_epochs WHERE room_session_id = ?`)
      .get(roomSessionId) as
      | { room_session_id: string; epoch: number; state: DaemonGateState; updated_at: string }
      | undefined;

    if (!row) return null;
    return {
      roomSessionId: row.room_session_id,
      epoch: Number(row.epoch),
      state: row.state,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Ensures a session exists and never decreases an already-persisted epoch.
   */
  ensureSession(roomSessionId: string, initialEpoch = 1, state: DaemonGateState = 'active'): SessionRecord {
    const existing = this.getSession(roomSessionId);
    if (existing) {
      return existing;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO session_epochs (room_session_id, epoch, state, updated_at) VALUES (?, ?, ?, ?)`)
      .run(roomSessionId, initialEpoch, state, now);
    this.recordAudit('session.created', roomSessionId, initialEpoch, { state });
    return { roomSessionId, epoch: initialEpoch, state, updatedAt: now };
  }

  /**
   * Monotonically advances epoch for roomSessionId and persists state.
   * Rejects any attempt to regress epoch below current persisted epoch.
   */
  setSessionEpoch(roomSessionId: string, nextEpoch: number, state: DaemonGateState): SessionRecord {
    const existing = this.getSession(roomSessionId);
    if (existing && nextEpoch < existing.epoch) {
      throw new Error(
        `MONOTONIC_EPOCH_VIOLATION: cannot regress (${roomSessionId}, ${existing.epoch}) to ${nextEpoch}`,
      );
    }
    const now = new Date().toISOString();
    if (!existing) {
      this.db
        .prepare(`INSERT INTO session_epochs (room_session_id, epoch, state, updated_at) VALUES (?, ?, ?, ?)`)
        .run(roomSessionId, nextEpoch, state, now);
    } else {
      this.db
        .prepare(`UPDATE session_epochs SET epoch = ?, state = ?, updated_at = ? WHERE room_session_id = ?`)
        .run(nextEpoch, state, now, roomSessionId);
    }
    return { roomSessionId, epoch: nextEpoch, state, updatedAt: now };
  }

  getStep(stepId: string): StoredStepRow | null {
    const row = this.db
      .prepare(
        `SELECT step_id, room_session_id, run_id, epoch, status, result_json, created_at, updated_at FROM step_log WHERE step_id = ?`,
      )
      .get(stepId) as
      | {
          step_id: string;
          room_session_id: string;
          run_id: string;
          epoch: number;
          status: StepStatus;
          result_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    return {
      stepId: row.step_id,
      roomSessionId: row.room_session_id,
      runId: row.run_id,
      epoch: Number(row.epoch),
      status: row.status,
      result: row.result_json ? (JSON.parse(row.result_json) as StepResult) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getLastStep(roomSessionId: string): { stepId: string; status: 'succeeded' | 'failed' | 'unknown' } | null {
    const row = this.db
      .prepare(
        `SELECT step_id, status FROM step_log WHERE room_session_id = ? AND status != 'executing' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(roomSessionId) as { step_id: string; status: 'succeeded' | 'failed' | 'unknown' } | undefined;

    if (!row) return null;
    return { stepId: row.step_id, status: row.status };
  }

  beginStep(stepId: string, roomSessionId: string, runId: string, epoch: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO step_log (step_id, room_session_id, run_id, epoch, status, result_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'executing', NULL, ?, ?)`,
      )
      .run(stepId, roomSessionId, runId, epoch, now, now);
  }

  finishStep(result: StepResult): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE step_log SET status = ?, result_json = ?, updated_at = ? WHERE step_id = ?`)
      .run(result.status, JSON.stringify(result), now, result.stepId);
  }

  recordAudit(eventType: string, roomSessionId: string, epoch: number, detail: Record<string, unknown>): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO audit_log (event_type, room_session_id, epoch, detail_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(eventType, roomSessionId, epoch, JSON.stringify(detail), now);
  }

  listAuditEvents(limit = 50): Array<{ eventType: string; roomSessionId: string; epoch: number; detail: unknown; createdAt: string }> {
    const rows = this.db
      .prepare(`SELECT event_type, room_session_id, epoch, detail_json, created_at FROM audit_log ORDER BY id DESC LIMIT ?`)
      .all(limit) as Array<{
      event_type: string;
      room_session_id: string;
      epoch: number;
      detail_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      eventType: r.event_type,
      roomSessionId: r.room_session_id,
      epoch: Number(r.epoch),
      detail: JSON.parse(r.detail_json),
      createdAt: r.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
