import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, WebSocket } from 'ws';
import {
  parseTrackAIntentByRules,
  type SnapshotDataEnvelope,
  type TrackASemanticIntent,
} from '@openfob/model-gateway';
import { ControlCoreEngine, type ControlCoreOptions } from './room-engine.js';
import { LiveKitRoomAdapter } from './livekit.js';
import {
  ControlCoreError,
  type ControlBroadcastEvent,
  type DaemonObserveResponseMessage,
  type DaemonStepRequestMessage,
  type DaemonStepResultMessage,
  type DaemonStepStatusResponseMessage,
  type DirectedCommandOptions,
  type DirectedCommandResult,
  type HostTransferAction,
  type ObserveAckInput,
  type ProposalItem,
  type RoomMode,
  type StopAckBroadcastEvent,
  type StopAckInput,
  type TurnFinalInput,
} from './types.js';

export interface ControlPlaneServerOptions extends ControlCoreOptions {
  host?: string;
  port?: number;
  livekitApiKey?: string;
  livekitApiSecret?: string;
  livekitUrl?: string;
}

interface DaemonSocketMeta {
  kind: 'daemon';
  daemonId: string;
  roomId: string | null;
}

interface MemberSocketMeta {
  kind: 'member';
  memberId: string;
  roomId: string;
}

type SocketMeta = DaemonSocketMeta | MemberSocketMeta;

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function extractBearerToken(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim();
}

function verifyObservationMatchesIntent(
  intent: TrackASemanticIntent,
  obs: SnapshotDataEnvelope | null,
): boolean {
  if (!obs) return false;
  if (intent.intent === 'observe' || intent.intent === 'scroll') {
    return obs.nodes.length > 0;
  }

  const byRef = intent.targetRef ? obs.nodes.find((n) => n.ref === intent.targetRef) : undefined;
  const targetNode =
    byRef ??
    (intent.element
      ? obs.nodes.find((n) => n.name === intent.element)
      : undefined);
  if (!targetNode) return false;

  if (intent.intent === 'set_text') {
    return targetNode.value === intent.value;
  }
  if (intent.intent === 'select_option') {
    const observed = targetNode.selectedOption ?? targetNode.value;
    return observed === intent.expectedLabel || observed === intent.value;
  }
  if (intent.intent === 'click') {
    if (intent.expectedChecked !== undefined) {
      return targetNode.checked === intent.expectedChecked;
    }
    return true;
  }
  return false;
}

interface PendingRpcEntry<T> {
  resolve: (val: T) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Local-first HTTP + WebSocket Control Plane Server (v0.4 §04, §10, §11).
 * Runs completely offline/locally without requiring an external LiveKit server,
 * while issuing genuine signed LiveKit JWTs and supporting Host Daemon outbound WS + heartbeats.
 */
export class ControlPlaneServer {
  readonly engine: ControlCoreEngine;
  private readonly host: string;
  private readonly requestedPort: number;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly sockets = new Map<WebSocket, SocketMeta>();
  private readonly daemonSocketsByRoom = new Map<string, WebSocket>();
  private readonly memberSocketsByMember = new Map<string, WebSocket>();
  private readonly pendingObserveRpcs = new Map<string, PendingRpcEntry<DaemonObserveResponseMessage>>();
  private readonly pendingStepRpcs = new Map<string, PendingRpcEntry<DaemonStepResultMessage>>();
  private readonly pendingStepStatusRpcs = new Map<string, PendingRpcEntry<DaemonStepStatusResponseMessage>>();
  private readonly pendingStopAckWaiters = new Map<string, Array<(evt: StopAckBroadcastEvent) => void>>();
  private readonly pendingResumeAckWaiters = new Map<string, Array<(msg: Record<string, unknown>) => void>>();
  private readonly dispatchedStepIds = new Set<string>();
  private dropHeartbeatAcks = false;
  private dropStepResultPredicate: ((msg: DaemonStepResultMessage) => boolean) | null = null;
  private boundPort = 0;

  constructor(options: ControlPlaneServerOptions) {
    this.engine = new ControlCoreEngine({
      ...options,
      livekit: options.livekit ?? new LiveKitRoomAdapter({
        apiKey: options.livekitApiKey,
        apiSecret: options.livekitApiSecret,
        livekitUrl: options.livekitUrl,
      }),
    });
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;

    this.engine.on('control-event', ({ roomId, event }: { roomId: string; event: ControlBroadcastEvent }) => {
      this.dispatchControlEvent(roomId, event);
    });
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws`;
  }

  /** Test fault-injection hook: suppress heartbeat.ack replies to simulate network blackout / 3s timeout. */
  setDropHeartbeatAcks(drop: boolean): void {
    this.dropHeartbeatAcks = drop;
  }

  /**
   * Test fault-injection hook: drop inbound `step.result` packets from Host Daemon to simulate
   * receipt packet loss (v0.4 §09 & §11).
   */
  setDropStepResult(predicate: ((msg: DaemonStepResultMessage) => boolean) | null): void {
    this.dropStepResultPredicate = predicate;
  }

  async start(): Promise<{ baseUrl: string; wsUrl: string; port: number }> {
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({ server: this.server, path: '/ws' });
    this.wss.on('connection', (ws, req) => {
      this.handleWsConnection(ws, req);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.requestedPort, this.host, () => {
        const addr = this.server!.address() as AddressInfo;
        this.boundPort = addr.port;
        resolve();
      });
    });

    return { baseUrl: this.baseUrl, wsUrl: this.wsUrl, port: this.boundPort };
  }

  private dispatchControlEvent(roomId: string, event: ControlBroadcastEvent): void {
    const encoded = JSON.stringify(event);
    const daemonWs = this.daemonSocketsByRoom.get(roomId);

    if (event.type === 'stop.request' || event.type === 'observe.request' || event.type === 'epoch.sync') {
      if (daemonWs && daemonWs.readyState === WebSocket.OPEN) {
        daemonWs.send(encoded);
      }
      return;
    }

    if (event.type === 'stop.ack') {
      const waiters = this.pendingStopAckWaiters.get(`${roomId}:${event.stopId}`);
      if (waiters) {
        this.pendingStopAckWaiters.delete(`${roomId}:${event.stopId}`);
        for (const fn of waiters) fn(event);
      }
    }

    // Forward epoch-advancing / resume control events to Host Daemon when no stop barrier supersedes them
    if (daemonWs && daemonWs.readyState === WebSocket.OPEN) {
      if (event.type === 'owner.resumed' || event.type === 'grant.changed') {
        daemonWs.send(encoded);
      } else if (event.type === 'member.admitted') {
        const snap = this.engine.getRoomSnapshot(roomId);
        if (snap.pendingStopId === null) {
          daemonWs.send(encoded);
        }
      }
    }

    for (const [ws, meta] of this.sockets.entries()) {
      if (meta.kind === 'member' && meta.roomId === roomId && ws.readyState === WebSocket.OPEN) {
        ws.send(encoded);
      }
    }
  }

  waitForStopAck(roomId: string, stopId: string, timeoutMs = 3000): Promise<StopAckBroadcastEvent> {
    const key = `${roomId}:${stopId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.pendingStopAckWaiters.get(key);
        if (list) {
          const idx = list.indexOf(onAck);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.pendingStopAckWaiters.delete(key);
        }
        reject(new Error(`Timed out waiting for stop.ack (${stopId}) after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onAck = (evt: StopAckBroadcastEvent) => {
        clearTimeout(timer);
        resolve(evt);
      };

      const existing = this.pendingStopAckWaiters.get(key) ?? [];
      existing.push(onAck);
      this.pendingStopAckWaiters.set(key, existing);
    });
  }

  waitForOwnerResumeAck(roomId: string, epoch: number, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const key = `${roomId}:${epoch}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.pendingResumeAckWaiters.get(key);
        if (list) {
          const idx = list.indexOf(onAck);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.pendingResumeAckWaiters.delete(key);
        }
        reject(new Error(`Timed out waiting for owner.resumed.ack (epoch=${epoch}) after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onAck = (msg: Record<string, unknown>) => {
        clearTimeout(timer);
        resolve(msg);
      };

      const existing = this.pendingResumeAckWaiters.get(key) ?? [];
      existing.push(onAck);
      this.pendingResumeAckWaiters.set(key, existing);
    });
  }

  private requireDaemonSocket(roomId: string): WebSocket {
    const daemonWs = this.daemonSocketsByRoom.get(roomId);
    if (!daemonWs || daemonWs.readyState !== WebSocket.OPEN) {
      throw new ControlCoreError('DAEMON_NOT_CONNECTED', `Host Daemon is not connected for room "${roomId}".`);
    }
    return daemonWs;
  }

  async requestDaemonObserve(roomId: string, timeoutMs = 5000): Promise<SnapshotDataEnvelope> {
    const daemonWs = this.requireDaemonSocket(roomId);
    const snap = this.engine.getRoomSnapshot(roomId);
    const requestId = `obs_${crypto.randomBytes(6).toString('hex')}`;

    const resp = await new Promise<DaemonObserveResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingObserveRpcs.delete(requestId);
        reject(new Error(`DAEMON_OBSERVE_TIMEOUT after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingObserveRpcs.set(requestId, { resolve, reject, timer });
      daemonWs.send(
        JSON.stringify({
          type: 'daemon.observe.request',
          requestId,
          roomSessionId: snap.roomSessionId,
          epoch: snap.epoch,
        }),
      );
    });

    if (!resp.ok || !resp.observation) {
      throw new Error(`DAEMON_OBSERVE_FAILED: ${resp.error ?? 'missing observation'}`);
    }
    return resp.observation;
  }

  async dispatchStepToDaemon(
    roomId: string,
    req: Omit<DaemonStepRequestMessage, 'type'>,
    timeoutMs = 4000,
  ): Promise<DaemonStepResultMessage> {
    const daemonWs = this.requireDaemonSocket(roomId);
    if (this.dispatchedStepIds.has(req.stepId)) {
      throw new ControlCoreError(
        'DUPLICATE_STEP_DISPATCH_BLOCKED',
        `Refusing to resend stepId "${req.stepId}" — receipt loss must query WAL + re-observe instead of retrying input.`,
      );
    }
    this.dispatchedStepIds.add(req.stepId);

    return await new Promise<DaemonStepResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStepRpcs.delete(req.stepId);
        reject(new ControlCoreError('STEP_RESULT_TIMEOUT', `No step.result received for "${req.stepId}" within ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingStepRpcs.set(req.stepId, { resolve, reject, timer });
      daemonWs.send(JSON.stringify({ type: 'step.request', ...req }));
    });
  }

  async queryDaemonStepStatus(
    roomId: string,
    stepId: string,
    timeoutMs = 5000,
  ): Promise<DaemonStepStatusResponseMessage> {
    const daemonWs = this.requireDaemonSocket(roomId);
    const snap = this.engine.getRoomSnapshot(roomId);
    const requestId = `stat_${crypto.randomBytes(6).toString('hex')}`;

    return await new Promise<DaemonStepStatusResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStepStatusRpcs.delete(requestId);
        reject(new Error(`STEP_STATUS_TIMEOUT after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingStepStatusRpcs.set(requestId, { resolve, reject, timer });
      daemonWs.send(
        JSON.stringify({
          type: 'step.status.request',
          requestId,
          roomSessionId: snap.roomSessionId,
          epoch: snap.epoch,
          stepId,
        }),
      );
    });
  }

  /**
   * Full Sprint 0A D4 end-to-end directed command pipeline (v0.4 §07, §09, §11):
   *   turn.final -> control-core gate -> daemon observe -> model-gateway rule parse & schema validation
   *   -> step.request -> HostDaemon local check + playwright-mcp + DOM readback -> step.result
   *   (with receipt-loss recovery via WAL lookup + re-observe, NEVER resending input).
   */
  async executeDirectedCommand(
    roomId: string,
    input: TurnFinalInput,
    options?: DirectedCommandOptions,
  ): Promise<DirectedCommandResult> {
    const tStart = performance.now();

    // 1. Authoritative control-core turn validation
    const turnResult = this.engine.submitTurnFinal(roomId, input);
    if (!turnResult.accepted) {
      return {
        turnResult,
        status: 'turn_dropped',
        duplicateDispatches: 0,
        reason: turnResult.dropReason,
        timingsMs: { totalMs: performance.now() - tStart },
      };
    }

    const boundSessionId = turnResult.roomSessionId;
    const boundEpoch = turnResult.epoch;

    const isStillAuthorized = (): boolean => {
      const cur = this.engine.getRoomSnapshot(roomId);
      return (
        cur.roomSessionId === boundSessionId &&
        cur.epoch === boundEpoch &&
        cur.mode === 'directed' &&
        cur.grantHolderMemberId === input.sender &&
        cur.pendingStopId === null &&
        cur.stopAckReceived &&
        cur.reobservedAfterStop &&
        cur.taskState !== 'stopping' &&
        cur.taskState !== 'paused' &&
        cur.taskState !== 'unknown'
      );
    };

    // 2. Capture fresh accessibility snapshot from HostDaemon
    const tObs0 = performance.now();
    let observation: SnapshotDataEnvelope;
    try {
      observation = await this.requestDaemonObserve(roomId);
    } catch (err) {
      return {
        turnResult,
        status: 'aborted_before_dispatch',
        duplicateDispatches: 0,
        reason: err instanceof Error ? err.message : String(err),
        timingsMs: {
          observeMs: performance.now() - tObs0,
          totalMs: performance.now() - tStart,
        },
      };
    }
    const observeMs = performance.now() - tObs0;

    if (!isStillAuthorized()) {
      return {
        turnResult,
        status: 'aborted_before_dispatch',
        duplicateDispatches: 0,
        reason: 'CONTROL_STATE_CHANGED_DURING_OBSERVE',
        timingsMs: { observeMs, totalMs: performance.now() - tStart },
      };
    }

    // 3. Deterministic rule-template intent parsing + strict JSON Schema validation
    const tParse0 = performance.now();
    const parseResult = parseTrackAIntentByRules({
      text: input.text,
      sourceTurns: [input.turnId],
      observation,
    });
    const parseMs = performance.now() - tParse0;

    if (parseResult.status === 'reject_l2') {
      this.engine.recordPipelineAudit({
        eventType: 'intent.rejected_l2',
        roomId,
        roomSessionId: boundSessionId,
        epoch: boundEpoch,
        actorId: input.sender,
        targetId: input.turnId,
        outcome: 'rejected',
        reason: parseResult.code,
        detail: { matchedKeyword: parseResult.matchedKeyword, text: input.text },
      });
      return {
        turnResult,
        status: 'rejected_l2',
        parseResult,
        duplicateDispatches: 0,
        reason: parseResult.reason,
        timingsMs: { observeMs, parseMs, totalMs: performance.now() - tStart },
      };
    }

    if (parseResult.status === 'clarify') {
      this.engine.recordPipelineAudit({
        eventType: 'intent.clarify',
        roomId,
        roomSessionId: boundSessionId,
        epoch: boundEpoch,
        actorId: input.sender,
        targetId: input.turnId,
        outcome: 'rejected',
        reason: parseResult.code,
        detail: { text: input.text, reason: parseResult.reason },
      });
      return {
        turnResult,
        status: 'clarify',
        parseResult,
        duplicateDispatches: 0,
        reason: parseResult.reason,
        timingsMs: { observeMs, parseMs, totalMs: performance.now() - tStart },
      };
    }

    const intent = parseResult.intent;
    this.engine.recordPipelineAudit({
      eventType: 'intent.parsed',
      roomId,
      roomSessionId: boundSessionId,
      epoch: boundEpoch,
      actorId: input.sender,
      targetId: input.turnId,
      outcome: 'ok',
      detail: {
        intent: intent.intent,
        targetRef: intent.targetRef,
        risk: intent.risk,
        frameId: intent.frameId,
      },
    });

    if (options?.beforeDispatchDelayMs && options.beforeDispatchDelayMs > 0) {
      await new Promise((r) => setTimeout(r, options.beforeDispatchDelayMs));
    }

    // Re-verify authorization right before sending step.request
    if (!isStillAuthorized()) {
      this.engine.recordPipelineAudit({
        eventType: 'step.aborted_before_dispatch',
        roomId,
        roomSessionId: boundSessionId,
        epoch: boundEpoch,
        actorId: input.sender,
        targetId: input.turnId,
        outcome: 'dropped',
        reason: 'CONTROL_STATE_CHANGED_BEFORE_DISPATCH',
      });
      return {
        turnResult,
        status: 'aborted_before_dispatch',
        intent,
        parseResult,
        duplicateDispatches: 0,
        reason: 'CONTROL_STATE_CHANGED_BEFORE_DISPATCH',
        timingsMs: { observeMs, parseMs, totalMs: performance.now() - tStart },
      };
    }

    // 4. Mark executing & dispatch single step.request to HostDaemon
    const stepId = options?.stepId ?? `step_${crypto.randomBytes(6).toString('hex')}`;
    const runId = options?.runId ?? `run_${input.turnId}`;
    const payload: Record<string, unknown> = { ...parseResult.executorPayload };
    if (options?.slowly && payload.intent === 'set_text') {
      payload.slowly = true;
    }

    this.engine.markTaskOutcome({ roomId, roomSessionId: boundSessionId, status: 'executing' });
    this.engine.recordPipelineAudit({
      eventType: 'step.dispatched',
      roomId,
      roomSessionId: boundSessionId,
      epoch: boundEpoch,
      actorId: input.sender,
      targetId: stepId,
      outcome: 'ok',
      detail: { runId, intent: intent.intent, targetRef: intent.targetRef, frameId: intent.frameId },
    });

    const tExec0 = performance.now();
    try {
      const stepResult = await this.dispatchStepToDaemon(
        roomId,
        {
          roomSessionId: boundSessionId,
          runId,
          stepId,
          epoch: boundEpoch,
          track: 'browser',
          frameId: intent.frameId,
          payload,
        },
        options?.stepResultTimeoutMs ?? 4000,
      );
      const executeMs = performance.now() - tExec0;

      // Only transition taskState if session/epoch hasn't been superseded by e-stop/handoff
      const postRoom = this.engine.getRoomSnapshot(roomId);
      if (
        postRoom.roomSessionId === boundSessionId &&
        postRoom.epoch === boundEpoch &&
        postRoom.taskState === 'executing'
      ) {
        this.engine.markTaskOutcome({
          roomId,
          roomSessionId: boundSessionId,
          status: stepResult.status === 'unknown' ? 'unknown' : 'idle',
        });
      }

      this.engine.recordPipelineAudit({
        eventType: 'step.result',
        roomId,
        roomSessionId: boundSessionId,
        epoch: boundEpoch,
        actorId: 'host-daemon',
        targetId: stepId,
        outcome: stepResult.status === 'succeeded' ? 'ok' : 'rejected',
        reason: stepResult.reason ?? null,
        detail: {
          status: stepResult.status,
          readbackVerified: stepResult.readbackVerified,
          before: stepResult.before,
          after: stepResult.after,
        },
      });

      return {
        turnResult,
        status:
          stepResult.status === 'succeeded'
            ? 'succeeded'
            : stepResult.status === 'unknown'
              ? 'unknown_paused'
              : 'failed',
        stepId,
        intent,
        parseResult,
        stepResult,
        receiptRecovered: false,
        duplicateDispatches: 0,
        reason: stepResult.reason,
        timingsMs: { observeMs, parseMs, executeMs, totalMs: performance.now() - tStart },
      };
    } catch (err) {
      const executeMs = performance.now() - tExec0;

      // 5. Receipt-loss recovery (v0.4 §09 & §11): NEVER resend click/type!
      //    Query HostDaemon WAL by stepId + re-observe DOM to converge state.
      if (err instanceof ControlCoreError && err.code === 'STEP_RESULT_TIMEOUT') {
        const tRec0 = performance.now();
        let statusResp: DaemonStepStatusResponseMessage | null = null;
        try {
          statusResp = await this.queryDaemonStepStatus(roomId, stepId);
        } catch {
          statusResp = null;
        }
        const recoveryMs = performance.now() - tRec0;

        const walSucceeded =
          statusResp?.found === true &&
          statusResp.status === 'succeeded' &&
          statusResp.result?.status === 'succeeded';
        const obsConfirmed = walSucceeded && verifyObservationMatchesIntent(intent, statusResp?.observation ?? null);

        const curRoom = this.engine.getRoomSnapshot(roomId);
        if (obsConfirmed && statusResp?.result) {
          if (
            curRoom.roomSessionId === boundSessionId &&
            curRoom.epoch === boundEpoch &&
            curRoom.taskState === 'executing'
          ) {
            this.engine.markTaskOutcome({ roomId, roomSessionId: boundSessionId, status: 'idle' });
          }
          this.engine.recordPipelineAudit({
            eventType: 'step.receipt_recovered',
            roomId,
            roomSessionId: boundSessionId,
            epoch: boundEpoch,
            actorId: 'system',
            targetId: stepId,
            outcome: 'ok',
            reason: 'CONFIRMED_VIA_WAL_AND_REOBSERVE',
            detail: { walStatus: statusResp.status, after: statusResp.result.after },
          });
          return {
            turnResult,
            status: 'recovered_succeeded',
            stepId,
            intent,
            parseResult,
            stepResult: statusResp.result,
            receiptRecovered: true,
            duplicateDispatches: 0,
            reason: 'CONFIRMED_VIA_WAL_AND_REOBSERVE',
            timingsMs: { observeMs, parseMs, executeMs, recoveryMs, totalMs: performance.now() - tStart },
          };
        }

        // Cannot prove result -> stay `unknown` and pause waiting for human inspection (v0.4 §09 & §11)
        if (
          curRoom.roomSessionId === boundSessionId &&
          curRoom.epoch === boundEpoch &&
          curRoom.taskState !== 'paused'
        ) {
          this.engine.markTaskOutcome({ roomId, roomSessionId: boundSessionId, status: 'unknown' });
        }
        this.engine.recordPipelineAudit({
          eventType: 'step.receipt_unknown_paused',
          roomId,
          roomSessionId: boundSessionId,
          epoch: boundEpoch,
          actorId: 'system',
          targetId: stepId,
          outcome: 'system',
          reason: 'RECEIPT_LOST_RESULT_UNCONFIRMED',
          detail: {
            walFound: statusResp?.found ?? false,
            walStatus: statusResp?.status ?? 'unreachable',
          },
        });
        return {
          turnResult,
          status: 'unknown_paused',
          stepId,
          intent,
          parseResult,
          stepResult: statusResp?.result ?? null,
          receiptRecovered: false,
          duplicateDispatches: 0,
          reason: 'RECEIPT_LOST_RESULT_UNCONFIRMED',
          timingsMs: { observeMs, parseMs, executeMs, recoveryMs, totalMs: performance.now() - tStart },
        };
      }

      throw err;
    }
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const parsedUrl = new URL(req.url ?? '/ws', `http://${this.host}`);
    const role = parsedUrl.searchParams.get('role');
    const token = parsedUrl.searchParams.get('token');

    if (role === 'daemon') {
      const daemonId = parsedUrl.searchParams.get('daemonId') ?? 'daemon-unknown';
      const roomIdParam = parsedUrl.searchParams.get('roomId');

      let resolvedRoomId = roomIdParam;
      let roomSessionId: string | null = null;
      let epoch = 0;
      let taskState: string | undefined;

      if (token) {
        try {
          const auth = this.engine.authenticateDeviceCredential(token);
          resolvedRoomId = auth.room.roomId;
          roomSessionId = auth.room.roomSessionId;
          epoch = auth.room.epoch;
          taskState = auth.room.taskState;
          this.engine.recordDaemonHeartbeat(auth.room.roomId, auth.credential.daemonId);
        } catch (err) {
          ws.close(4003, err instanceof Error ? err.message : 'UNAUTHORIZED_DAEMON');
          return;
        }
      }

      const meta: DaemonSocketMeta = { kind: 'daemon', daemonId, roomId: resolvedRoomId };
      this.sockets.set(ws, meta);
      if (resolvedRoomId) {
        this.daemonSocketsByRoom.set(resolvedRoomId, ws);
      }

      ws.send(
        JSON.stringify({
          type: 'daemon.welcome',
          daemonId,
          roomId: resolvedRoomId,
          roomSessionId,
          epoch,
          taskState,
        }),
      );

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          this.handleDaemonWsMessage(ws, meta, msg);
        } catch (err) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: err instanceof ControlCoreError ? err.code : 'INVALID_MESSAGE',
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      });

      ws.on('close', () => {
        this.sockets.delete(ws);
        if (meta.roomId && this.daemonSocketsByRoom.get(meta.roomId) === ws) {
          this.daemonSocketsByRoom.delete(meta.roomId);
        }
      });
      return;
    }

    // Human participant / owner WS connection
    if (!token) {
      ws.close(4001, 'MISSING_SESSION_TOKEN');
      return;
    }

    let memberId: string;
    let roomId: string;
    try {
      const auth = this.engine.authenticateMemberToken(token);
      memberId = auth.member.memberId;
      roomId = auth.room.roomId;
      this.engine.handleMemberReconnect(roomId, memberId);
    } catch (err) {
      ws.close(4003, err instanceof ControlCoreError ? err.code : 'SESSION_TOKEN_INVALID');
      return;
    }

    const meta: MemberSocketMeta = { kind: 'member', memberId, roomId };
    this.sockets.set(ws, meta);
    this.memberSocketsByMember.set(memberId, ws);

    ws.send(
      JSON.stringify({
        type: 'room.state',
        snapshot: this.engine.getRoomSnapshot(roomId),
      }),
    );

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'turn.final') {
          const result = this.engine.submitTurnFinal(roomId, {
            turnId: String(msg.turnId),
            roomSessionId: String(msg.roomSessionId),
            trackSid: String(msg.trackSid ?? 'keyboard-sim'),
            sender: memberId,
            startedEpoch: Number(msg.startedEpoch),
            epoch: Number(msg.epoch),
            mode: (msg.mode as RoomMode) ?? 'directed',
            text: String(msg.text ?? ''),
          });
          ws.send(JSON.stringify({ type: 'turn.final.result', result }));
        }
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: 'error',
            code: err instanceof ControlCoreError ? err.code : 'WS_ERROR',
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    });

    ws.on('close', () => {
      this.sockets.delete(ws);
      if (this.memberSocketsByMember.get(memberId) === ws) {
        this.memberSocketsByMember.delete(memberId);
      }
      this.engine.handleMemberDisconnect(roomId, memberId);
    });
  }

  private handleDaemonWsMessage(
    ws: WebSocket,
    meta: DaemonSocketMeta,
    msg: Record<string, unknown>,
  ): void {
    if (msg.type === 'heartbeat') {
      const targetRoomId = (msg.roomId as string | undefined) ?? meta.roomId;
      if (!targetRoomId) return;
      meta.roomId = targetRoomId;
      this.daemonSocketsByRoom.set(targetRoomId, ws);
      if (this.dropHeartbeatAcks) {
        return;
      }
      const ack = this.engine.recordDaemonHeartbeat(targetRoomId, meta.daemonId);
      ws.send(JSON.stringify({ type: 'heartbeat.ack', ...ack }));
      return;
    }

    if (msg.type === 'stop.ack' && meta.roomId) {
      this.engine.handleStopAck(meta.roomId, msg as unknown as StopAckInput);
      return;
    }

    if (msg.type === 'observe.ack' && meta.roomId) {
      this.engine.handleObserveAck(meta.roomId, msg as unknown as ObserveAckInput);
      return;
    }

    if (msg.type === 'owner.resumed.ack' && meta.roomId) {
      const epoch = Number(msg.epoch);
      const key = `${meta.roomId}:${epoch}`;
      const waiters = this.pendingResumeAckWaiters.get(key);
      if (waiters) {
        this.pendingResumeAckWaiters.delete(key);
        for (const fn of waiters) fn(msg);
      }
      return;
    }

    if (msg.type === 'daemon.observe.response') {
      const resp = msg as unknown as DaemonObserveResponseMessage;
      const entry = this.pendingObserveRpcs.get(resp.requestId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingObserveRpcs.delete(resp.requestId);
        entry.resolve(resp);
      }
      return;
    }

    if (msg.type === 'step.result') {
      const result = msg as unknown as DaemonStepResultMessage;
      if (this.dropStepResultPredicate && this.dropStepResultPredicate(result)) {
        // Simulated wire packet loss — do NOT resolve pendingStepRpcs
        return;
      }
      const entry = this.pendingStepRpcs.get(result.stepId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingStepRpcs.delete(result.stepId);
        entry.resolve(result);
      }
      return;
    }

    if (msg.type === 'step.status.response') {
      const resp = msg as unknown as DaemonStepStatusResponseMessage;
      const entry = this.pendingStepStatusRpcs.get(resp.requestId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingStepStatusRpcs.delete(resp.requestId);
        entry.resolve(resp);
      }
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', this.baseUrl);
    const pathname = url.pathname;

    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      // 1. Daemon requests 6-digit pairing code
      if (method === 'POST' && pathname === '/api/pairing/code') {
        const body = await readJsonBody(req);
        const result = this.engine.requestPairingCode({
          daemonId: String(body.daemonId),
          roomId: body.roomId ? String(body.roomId) : undefined,
        });
        sendJson(res, 201, result);
        return;
      }

      // 2. Owner submits 6-digit pairing code to bind Host Daemon
      if (method === 'POST' && pathname === '/api/pairing/complete') {
        const body = await readJsonBody(req);
        const result = this.engine.completePairing({
          code: String(body.code ?? ''),
          ownerNickname: String(body.ownerNickname ?? 'Owner'),
          ownerUserId: body.ownerUserId ? String(body.ownerUserId) : undefined,
          ownerDeviceId: body.ownerDeviceId ? String(body.ownerDeviceId) : undefined,
          clientKey: String(body.clientKey ?? req.socket.remoteAddress ?? 'default'),
        });
        sendJson(res, 200, result);
        return;
      }

      // 3. Participant joins via invite token -> view-only (admitted=false)
      if (method === 'POST' && pathname === '/api/rooms/join') {
        const body = await readJsonBody(req);
        const result = this.engine.joinParticipant({
          inviteToken: String(body.inviteToken ?? ''),
          nickname: String(body.nickname ?? 'Guest'),
          userId: body.userId ? String(body.userId) : undefined,
          deviceId: body.deviceId ? String(body.deviceId) : undefined,
        });
        sendJson(res, 201, result);
        return;
      }

      // Room-scoped authenticated routes
      const roomMatch = /^\/api\/rooms\/([^/]+)(\/.*)?$/.exec(pathname);
      if (!roomMatch) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      const roomId = decodeURIComponent(roomMatch[1]);
      const subpath = roomMatch[2] ?? '';

      if (method === 'GET' && subpath === '') {
        const snapshot = this.engine.getRoomSnapshot(roomId);
        const bearer = extractBearerToken(req);
        if (bearer) {
          try {
            const auth = this.engine.authenticateMemberToken(bearer);
            if (auth.room.roomId !== roomId) {
              sendJson(res, 403, { code: 'ROOM_MISMATCH', message: 'Session token does not belong to this room.' });
              return;
            }
            const member = auth.member;
            sendJson(res, 200, { ...snapshot, me: { memberId:member.memberId, userId:member.userId, deviceId:member.deviceId, nickname:member.nickname, role:member.role, admitted:member.admitted, canBeDirected:member.canBeDirected, removed:member.removed, connected:member.connected, admittedAt:member.admittedAt, removedAt:member.removedAt, disconnectedAt:member.disconnectedAt } });
            return;
          } catch {
            sendJson(res, 401, { code: 'SESSION_TOKEN_INVALID', message: 'Unknown member session token.' });
            return;
          }
        }
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === 'GET' && subpath === '/audit') {
        const limit = Number(url.searchParams.get('limit') ?? '200');
        sendJson(res, 200, { events: this.engine.listAuditEvents(roomId, limit) });
        return;
      }

      const bearer = extractBearerToken(req);
      if (!bearer) {
        sendJson(res, 401, { code: 'MISSING_BEARER_TOKEN', message: 'Authorization Bearer token required.' });
        return;
      }

      // LiveKit daemon token endpoint uses device credential
      if (method === 'POST' && subpath === '/livekit/daemon-token') {
        const auth = this.engine.authenticateDeviceCredential(bearer);
        if (auth.room.roomId !== roomId) {
          throw new ControlCoreError('ROOM_MISMATCH', 'Device credential does not match room.');
        }
        const token = await this.engine.mintLiveKitTokenForDaemon({
          roomId,
          daemonId: auth.credential.daemonId,
        });
        sendJson(res, 200, token);
        return;
      }

      // All remaining room operations require a valid non-removed member session token
      const { member } = this.engine.authenticateMemberToken(bearer);
      if (member.roomId !== roomId) {
        throw new ControlCoreError('ROOM_MISMATCH', 'Session token does not belong to this room.');
      }

      const body = method === 'POST' ? await readJsonBody(req) : {};

      if (method === 'POST' && subpath === '/admit') {
        const result = this.engine.admitMember({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          targetMemberId: String(body.targetMemberId ?? ''),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/remove') {
        const targetMemberId = String(body.targetMemberId ?? '');
        const result = await this.engine.removeMember({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          targetMemberId,
        });
        // Force-close removed member's live WS immediately
        const targetWs = this.memberSocketsByMember.get(targetMemberId);
        if (targetWs) {
          targetWs.close(4003, 'MEMBER_REMOVED');
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/host/designate') {
        const result = this.engine.designateHost({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          targetMemberId: String(body.targetMemberId ?? ''),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/host/transfer') {
        const result = this.engine.hostTransfer({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          action: body.action as HostTransferAction,
          actorMemberId: member.memberId,
          toMemberId: body.toMemberId ? String(body.toMemberId) : undefined,
          transferId: body.transferId ? String(body.transferId) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/mode') {
        const requested = String(body.mode ?? '');
        if (requested !== 'observing' && requested !== 'directed' && requested !== 'discussing') {
          throw new ControlCoreError('INVALID_ROOM_MODE', 'Room mode must be observing, directed, or discussing.');
        }
        const snapshot = this.engine.getRoomSnapshot(roomId);
        if (body.epoch !== undefined && Number(body.epoch) !== snapshot.epoch) {
          throw new ControlCoreError('STALE_EPOCH', 'Room mode request epoch is stale.');
        }
        const result = this.engine.setRoomMode({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          mode: requested as Exclude<RoomMode, 'host_transfer_pending'>,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/grant') {
        const result = this.engine.grantCommand({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          targetMemberId: String(body.targetMemberId ?? ''),
          ttlMs: body.ttlMs ? Number(body.ttlMs) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/turn/final') {
        if (body.sender && String(body.sender) !== member.memberId) {
          throw new ControlCoreError(
            'SENDER_IMPERSONATION_BLOCKED',
            'Authenticated member cannot spoof another member as turn.final sender.',
          );
        }
        const result = this.engine.submitTurnFinal(roomId, {
          turnId: String(body.turnId ?? ''),
          roomSessionId: String(body.roomSessionId ?? ''),
          trackSid: String(body.trackSid ?? 'keyboard-sim'),
          sender: member.memberId,
          startedEpoch: Number(body.startedEpoch),
          epoch: Number(body.epoch),
          mode: (body.mode as RoomMode) ?? 'directed',
          text: String(body.text ?? ''),
        } satisfies TurnFinalInput);
        sendJson(res, result.accepted ? 200 : 409, result);
        return;
      }

      if (method === 'POST' && subpath === '/command') {
        if (body.sender && String(body.sender) !== member.memberId) {
          throw new ControlCoreError(
            'SENDER_IMPERSONATION_BLOCKED',
            'Authenticated member cannot spoof another member as command sender.',
          );
        }
        const cmdResult = await this.executeDirectedCommand(
          roomId,
          {
            turnId: String(body.turnId ?? ''),
            roomSessionId: String(body.roomSessionId ?? ''),
            trackSid: String(body.trackSid ?? 'keyboard-sim'),
            sender: member.memberId,
            startedEpoch: Number(body.startedEpoch),
            epoch: Number(body.epoch),
            mode: (body.mode as RoomMode) ?? 'directed',
            text: String(body.text ?? ''),
          },
          {
            stepId: body.stepId ? String(body.stepId) : undefined,
            runId: body.runId ? String(body.runId) : undefined,
            stepResultTimeoutMs: body.stepResultTimeoutMs ? Number(body.stepResultTimeoutMs) : undefined,
            beforeDispatchDelayMs: body.beforeDispatchDelayMs ? Number(body.beforeDispatchDelayMs) : undefined,
            slowly: body.slowly === true,
          },
        );
        const statusCode =
          cmdResult.status === 'succeeded' || cmdResult.status === 'recovered_succeeded'
            ? 200
            : cmdResult.status === 'turn_dropped' || cmdResult.status === 'aborted_before_dispatch'
              ? 409
              : cmdResult.status === 'rejected_l2'
                ? 403
                : 422;
        sendJson(res, statusCode, cmdResult);
        return;
      }

      if (method === 'POST' && subpath === '/proposals') {
        const proposal = this.engine.createProposal({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          items: (body.items as ProposalItem[]) ?? [],
          revision: body.revision ? Number(body.revision) : undefined,
        });
        sendJson(res, 201, { proposal });
        return;
      }

      if (method === 'POST' && subpath === '/proposals/approve') {
        const result = this.engine.approveProposal({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          proposalId: String(body.proposalId ?? ''),
          ownerVerified: body.ownerVerified !== undefined ? Boolean(body.ownerVerified) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/stop') {
        const result = this.engine.triggerEmergencyStop({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
          reason: body.reason ? String(body.reason) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/resume') {
        const result = this.engine.ownerResume({
          roomId,
          roomSessionId: String(body.roomSessionId ?? ''),
          actorMemberId: member.memberId,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subpath === '/livekit/token') {
        const token = await this.engine.mintLiveKitTokenForMember({
          roomId,
          memberId: member.memberId,
        });
        sendJson(res, 200, token);
        return;
      }

      if (method === 'POST' && subpath === '/livekit-token') {
        const token = await this.engine.mintLiveKitTokenForMember({
          roomId,
          memberId: member.memberId,
        });
        sendJson(res, 200, {
          token: token.jwt,
          roomName: token.roomName,
          identity: token.identity,
          role: token.kind,
          admitted: member.admitted,
          canShareScreen: token.canPublishScreen,
          livekitPath: '/livekit',
        });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      if (err instanceof ControlCoreError) {
        const status =
          err.code === 'SESSION_TOKEN_REVOKED' || err.code === 'SESSION_TOKEN_INVALID' || err.code === 'DEVICE_CREDENTIAL_INVALID'
            ? 401
            : err.code === 'OWNER_ONLY_ACTION' || err.code === 'HOST_ONLY_ACTION' || err.code === 'FORGED_HOST_TRANSFER' || err.code === 'MEMBER_NOT_ADMITTED'
              ? 403
              : err.code === 'PAIRING_RATE_LIMITED' || err.code === 'EMERGENCY_STOP_RATE_LIMITED'
                ? 429
              : err.code === 'STALE_EPOCH' || err.code === 'WAITING_FOR_STOP_ACK' || err.code === 'ROOM_PAUSED' || err.code === 'ROOM_NOT_DIRECTED'
                ? 409
                : 400;
        sendJson(res, status, { code: err.code, message: err.message, details: err.details });
        return;
      }
      sendJson(res, 500, {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async close(): Promise<void> {
    for (const entry of this.pendingObserveRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ControlPlaneServer closed'));
    }
    this.pendingObserveRpcs.clear();
    for (const entry of this.pendingStepRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ControlPlaneServer closed'));
    }
    this.pendingStepRpcs.clear();
    for (const entry of this.pendingStepStatusRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ControlPlaneServer closed'));
    }
    this.pendingStepStatusRpcs.clear();
    this.pendingStopAckWaiters.clear();
    this.pendingResumeAckWaiters.clear();

    for (const ws of this.sockets.keys()) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    this.daemonSocketsByRoom.clear();
    this.memberSocketsByMember.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    this.engine.close();
  }
}
