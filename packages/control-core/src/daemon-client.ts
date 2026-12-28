import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { ObserveAckInput, ObserveRequestEvent, StopAckInput, StopRequestEvent } from './types.js';

export interface DaemonControlClientOptions {
  wsUrl: string;
  daemonId: string;
  roomId?: string;
  deviceCredentialToken?: string;
  /** Heartbeat send interval (v0.4 §11: default 1,000 ms). */
  heartbeatIntervalMs?: number;
  /** Auto-revoke & local stop threshold when heartbeat acks stop arriving (v0.4 §11: default 3,000 ms). */
  heartbeatTimeoutMs?: number;
  /** Local handler invoked when control-core sends `stop.request` (or local heartbeat watchdog trips). */
  onStopRequest?: (req: StopRequestEvent) => Promise<StopAckInput> | StopAckInput;
  /** Local handler invoked when control-core sends `observe.request` after `stop.ack`. */
  onObserveRequest?: (req: ObserveRequestEvent) => Promise<ObserveAckInput> | ObserveAckInput;
  /** Callback invoked when local 3s heartbeat watchdog auto-revokes authorization & stops. */
  onLocalAutoStop?: (info: {
    roomSessionId: string | null;
    localEpoch: number;
    missedMs: number;
    reason: string;
  }) => void;
}

/**
 * Host Daemon outbound authenticated control client (v0.4 §10 & §11):
 * - Initiates outbound WebSocket connection to control-core (never opens inbound MCP port).
 * - Sends 1s heartbeats and enforces the 3s loss local auto-revoke + emergency stop watchdog.
 * - Handles `stop.request` -> `stop.ack` and `observe.request` -> `observe.ack`.
 */
export class HostDaemonControlClient extends EventEmitter {
  readonly daemonId: string;
  private readonly wsUrl: string;
  private roomId: string | null;
  private deviceCredentialToken: string | null;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onStopRequest?: DaemonControlClientOptions['onStopRequest'];
  private readonly onObserveRequest?: DaemonControlClientOptions['onObserveRequest'];
  private readonly onLocalAutoStop?: DaemonControlClientOptions['onLocalAutoStop'];

  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastHeartbeatAckAtMs = 0;

  private activeRoomSessionId: string | null = null;
  private localEpoch = 0;
  private localGateState: 'active' | 'paused' = 'active';
  private authorizationRevoked = false;
  private frameCounter = 1;
  private autoRespondStop = true;
  private autoRespondObserve = true;

  constructor(options: DaemonControlClientOptions) {
    super();
    this.wsUrl = options.wsUrl;
    this.daemonId = options.daemonId;
    this.roomId = options.roomId ?? null;
    this.deviceCredentialToken = options.deviceCredentialToken ?? null;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 1_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 3_000;
    this.onStopRequest = options.onStopRequest;
    this.onObserveRequest = options.onObserveRequest;
    this.onLocalAutoStop = options.onLocalAutoStop;
  }

  get state(): {
    roomId: string | null;
    roomSessionId: string | null;
    localEpoch: number;
    localGateState: 'active' | 'paused';
    authorizationRevoked: boolean;
    connected: boolean;
  } {
    return {
      roomId: this.roomId,
      roomSessionId: this.activeRoomSessionId,
      localEpoch: this.localEpoch,
      localGateState: this.localGateState,
      authorizationRevoked: this.authorizationRevoked,
      connected: this.ws?.readyState === WebSocket.OPEN,
    };
  }

  /**
   * Test hook to pause automatic `stop.ack` / `observe.ack` replies to verify barrier enforcement.
   */
  setAutoAck(opts: { stop?: boolean; observe?: boolean }): void {
    if (opts.stop !== undefined) this.autoRespondStop = opts.stop;
    if (opts.observe !== undefined) this.autoRespondObserve = opts.observe;
  }

  setCredentials(roomId: string, deviceCredentialToken: string): void {
    this.roomId = roomId;
    this.deviceCredentialToken = deviceCredentialToken;
  }

  async connect(): Promise<{ roomSessionId: string | null; epoch: number }> {
    const query = new URLSearchParams({
      role: 'daemon',
      daemonId: this.daemonId,
    });
    if (this.roomId) query.set('roomId', this.roomId);
    if (this.deviceCredentialToken) query.set('token', this.deviceCredentialToken);

    const url = `${this.wsUrl}${this.wsUrl.includes('?') ? '&' : '?'}${query.toString()}`;

    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      let settled = false;

      ws.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.once('close', (code, reason) => {
        this.stopHeartbeatLoops();
        if (!settled) {
          settled = true;
          reject(new Error(`Daemon WS closed before welcome: code=${code} reason=${reason.toString()}`));
        } else {
          this.emit('disconnected', { code, reason: reason.toString() });
        }
      });

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'daemon.welcome') {
          this.roomId = (msg.roomId as string | null) ?? this.roomId;
          this.activeRoomSessionId = (msg.roomSessionId as string | null) ?? null;
          this.localEpoch = Number(msg.epoch ?? 0);
          this.localGateState = 'active';
          this.authorizationRevoked = false;
          this.lastHeartbeatAckAtMs = Date.now();
          this.startHeartbeatLoops();
          if (!settled) {
            settled = true;
            resolve({ roomSessionId: this.activeRoomSessionId, epoch: this.localEpoch });
          }
          return;
        }
        void this.handleServerMessage(msg);
      });
    });
  }

  private async handleServerMessage(msg: Record<string, unknown>): Promise<void> {
    if (msg.type === 'heartbeat.ack') {
      this.lastHeartbeatAckAtMs = Date.now();
      if (typeof msg.roomSessionId === 'string') {
        this.activeRoomSessionId = msg.roomSessionId;
      }
      if (typeof msg.epoch === 'number' && msg.epoch > this.localEpoch) {
        this.localEpoch = msg.epoch;
      }
      this.emit('heartbeat.ack', msg);
      return;
    }

    if (msg.type === 'stop.request') {
      const req = msg as unknown as StopRequestEvent;
      this.activeRoomSessionId = req.roomSessionId;
      this.localEpoch = Math.max(this.localEpoch, req.epoch);
      this.localGateState = 'paused';
      this.emit('stop.request', req);

      if (!this.autoRespondStop) return;

      const ack: StopAckInput = this.onStopRequest
        ? await this.onStopRequest(req)
        : {
            roomSessionId: req.roomSessionId,
            stopId: req.stopId,
            epoch: req.epoch,
            by: req.by,
            lastStep: null,
            inFlight: null,
            state: 'paused',
            blockedAtMs: Date.now(),
          };
      this.send({ type: 'stop.ack', ...ack });
      return;
    }

    if (msg.type === 'observe.request') {
      const req = msg as unknown as ObserveRequestEvent;
      this.emit('observe.request', req);

      if (!this.autoRespondObserve) return;

      const ack: ObserveAckInput = this.onObserveRequest
        ? await this.onObserveRequest(req)
        : {
            roomSessionId: req.roomSessionId,
            epoch: req.epoch,
            stopId: req.stopId,
            frameId: this.frameCounter++,
          };
      this.localGateState = 'active';
      this.send({ type: 'observe.ack', ...ack });
      return;
    }

    this.emit('message', msg);
  }

  sendStopAck(ack: StopAckInput): void {
    this.send({ type: 'stop.ack', ...ack });
  }

  sendObserveAck(ack: ObserveAckInput): void {
    this.localGateState = 'active';
    this.send({ type: 'observe.ack', ...ack });
  }

  private startHeartbeatLoops(): void {
    this.stopHeartbeatLoops();

    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN && this.roomId) {
        this.send({
          type: 'heartbeat',
          roomId: this.roomId,
          daemonId: this.daemonId,
          sentAtMs: Date.now(),
        });
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();

    const checkInterval = Math.max(50, Math.min(250, Math.floor(this.heartbeatTimeoutMs / 4)));
    this.watchdogTimer = setInterval(() => {
      if (this.authorizationRevoked) return;
      const missedMs = Date.now() - this.lastHeartbeatAckAtMs;
      if (missedMs >= this.heartbeatTimeoutMs) {
        this.tripLocalAutoStop(missedMs, 'HEARTBEAT_LOSS_AUTO_STOP');
      }
    }, checkInterval);
    this.watchdogTimer.unref?.();
  }

  private tripLocalAutoStop(missedMs: number, reason: string): void {
    this.localEpoch += 1;
    this.localGateState = 'paused';
    this.authorizationRevoked = true;
    this.stopHeartbeatLoops();

    const info = {
      roomSessionId: this.activeRoomSessionId,
      localEpoch: this.localEpoch,
      missedMs,
      reason,
    };
    this.onLocalAutoStop?.(info);
    this.emit('local.auto_stop', info);
  }

  private stopHeartbeatLoops(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  async close(): Promise<void> {
    this.stopHeartbeatLoops();
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  }
}
