import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { ControlCoreEngine, type ControlCoreOptions } from './room-engine.js';
import {
  ControlCoreError,
  type ControlBroadcastEvent,
  type HostTransferAction,
  type ObserveAckInput,
  type ProposalItem,
  type RoomMode,
  type StopAckInput,
  type TurnFinalInput,
} from './types.js';

export interface ControlPlaneServerOptions extends ControlCoreOptions {
  host?: string;
  port?: number;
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
  private dropHeartbeatAcks = false;
  private boundPort = 0;

  constructor(options: ControlPlaneServerOptions) {
    this.engine = new ControlCoreEngine(options);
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
    if (event.type === 'stop.request' || event.type === 'observe.request') {
      const daemonWs = this.daemonSocketsByRoom.get(roomId);
      if (daemonWs && daemonWs.readyState === WebSocket.OPEN) {
        daemonWs.send(encoded);
      }
      return;
    }

    for (const [ws, meta] of this.sockets.entries()) {
      if (meta.kind === 'member' && meta.roomId === roomId && ws.readyState === WebSocket.OPEN) {
        ws.send(encoded);
      }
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

      if (token) {
        try {
          const auth = this.engine.authenticateDeviceCredential(token);
          resolvedRoomId = auth.room.roomId;
          roomSessionId = auth.room.roomSessionId;
          epoch = auth.room.epoch;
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
        sendJson(res, 200, this.engine.getRoomSnapshot(roomId));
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
