import {
  HostDaemonControlClient,
  type DaemonStepResultMessage,
} from '@openfob/control-core';
import type { TrackAIntent } from '@openfob/executor-playwright-mcp';
import { toSnapshotDataEnvelope } from '@openfob/model-gateway';
import type { HostDaemon } from './daemon.js';

export interface HostDaemonControlBridgeOptions {
  daemon: HostDaemon;
  wsUrl: string;
  daemonId: string;
  roomId?: string;
  deviceCredentialToken: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

/**
 * Bridges a live local `HostDaemon` (Chromium + Playwright MCP + SQLite WAL)
 * to `ControlPlaneServer` via outbound authenticated `HostDaemonControlClient` WebSocket.
 *
 * Keeps `(roomSessionId, epoch, gateState)` synchronized across:
 *   - `daemon.welcome` (initial pair & post-restart rebind)
 *   - `member.admitted`, `grant.changed`, `host.transfer`, `epoch.sync`
 *   - `stop.request` -> out-of-band `HostDaemon.emergencyStop()` -> `stop.ack`
 *   - `observe.request` -> fresh `HostDaemon.observe()` -> `observe.ack`
 *   - `owner.resumed` -> `HostDaemon.ownerResume()` -> `owner.resumed.ack`
 *   - `step.request` -> `HostDaemon.executeStep()` -> `step.result`
 *   - `step.status.request` -> WAL lookup + fresh `observe()` -> `step.status.response`
 */
export class HostDaemonControlBridge {
  readonly daemon: HostDaemon;
  readonly daemonId: string;
  private wsUrl: string;
  private roomId?: string;
  private readonly deviceCredentialToken: string;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;

  private client: HostDaemonControlClient | null = null;
  private readonly stepExecutionCounts = new Map<string, number>();
  private totalStepRequestsReceived = 0;
  private dropStepResultPredicate: ((result: Omit<DaemonStepResultMessage, 'type'>) => boolean) | null = null;

  constructor(options: HostDaemonControlBridgeOptions) {
    this.daemon = options.daemon;
    this.daemonId = options.daemonId;
    this.wsUrl = options.wsUrl;
    this.roomId = options.roomId;
    this.deviceCredentialToken = options.deviceCredentialToken;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 1_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 3_000;
  }

  get controlClient(): HostDaemonControlClient {
    if (!this.client) {
      throw new Error('HostDaemonControlBridge is not connected.');
    }
    return this.client;
  }

  get stats(): {
    totalStepRequestsReceived: number;
    stepExecutionCounts: Record<string, number>;
  } {
    return {
      totalStepRequestsReceived: this.totalStepRequestsReceived,
      stepExecutionCounts: Object.fromEntries(this.stepExecutionCounts.entries()),
    };
  }

  getStepExecutionCount(stepId: string): number {
    return this.stepExecutionCounts.get(stepId) ?? 0;
  }

  /**
   * Fault-injection hook: drops outbound `step.result` from Host Daemon to Control Plane.
   */
  setDropStepResult(
    predicate: ((result: Omit<DaemonStepResultMessage, 'type'>) => boolean) | null,
  ): void {
    this.dropStepResultPredicate = predicate;
    if (this.client) {
      this.client.setDropStepResult(predicate);
    }
  }

  private createClient(wsUrl: string): HostDaemonControlClient {
    const client = new HostDaemonControlClient({
      wsUrl,
      daemonId: this.daemonId,
      roomId: this.roomId,
      deviceCredentialToken: this.deviceCredentialToken,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,

      onWelcome: ({ roomId, roomSessionId, epoch, taskState }) => {
        if (roomId) this.roomId = roomId;
        if (roomSessionId) {
          const initialGateState =
            taskState === 'paused' || taskState === 'unknown' ? 'paused' : 'active';
          this.daemon.bindNewSession(roomSessionId, Math.max(1, epoch), initialGateState);
        }
      },

      onEpochSync: ({ roomSessionId, epoch, eventType }) => {
        const cur = this.daemon.currentSession;
        if (roomSessionId !== cur.roomSessionId) {
          this.daemon.bindNewSession(roomSessionId, epoch, cur.state);
          return;
        }
        const nextEpoch = Math.max(cur.epoch, epoch);
        const nextState = eventType === 'grant.changed' ? 'active' : cur.state;
        this.daemon.installEpoch(roomSessionId, nextEpoch, nextState);
      },

      onStopRequest: (req) => {
        // Ensure session matches before latching emergency stop
        if (req.roomSessionId !== this.daemon.currentSession.roomSessionId) {
          this.daemon.bindNewSession(req.roomSessionId, Math.max(1, req.epoch - 1), 'active');
        }
        const ack = this.daemon.emergencyStop({
          roomSessionId: req.roomSessionId,
          stopId: req.stopId,
          epoch: req.epoch,
          by: req.by,
          reason: req.reason,
        });
        return {
          roomSessionId: ack.roomSessionId,
          stopId: ack.stopId,
          epoch: ack.epoch,
          by: ack.by,
          lastStep: ack.lastStep,
          inFlight: ack.inFlight,
          state: 'paused',
          blockedAtMs: ack.blockedAtMs,
          localBlockLatencyMs: ack.localBlockLatencyMs,
          browserAlive: ack.browserAlive,
        };
      },

      onObserveRequest: async (req) => {
        const obs = await this.daemon.observe();
        // `observe.request` is only sent by control-core for non-emergency barriers (handoff / host change)
        const cur = this.daemon.currentSession;
        if (req.roomSessionId === cur.roomSessionId) {
          this.daemon.installEpoch(req.roomSessionId, Math.max(cur.epoch, req.epoch), 'active');
        }
        return {
          roomSessionId: req.roomSessionId,
          epoch: req.epoch,
          stopId: req.stopId,
          frameId: obs.frameId,
          pageUrl: obs.snapshot.pageUrl ?? undefined,
          snapshot: toSnapshotDataEnvelope(obs),
        };
      },

      onOwnerResume: async (evt) => {
        const resumed = await this.daemon.ownerResume(evt.roomSessionId, evt.byOwner, evt.epoch);
        return {
          ok: true,
          frameId: resumed.observation.frameId,
        };
      },

      onDaemonObserve: async (req) => {
        const obs = await this.daemon.observe();
        return {
          requestId: req.requestId,
          roomSessionId: req.roomSessionId,
          epoch: this.daemon.currentSession.epoch,
          ok: true,
          observation: toSnapshotDataEnvelope(obs),
        };
      },

      onStepRequest: async (req) => {
        this.totalStepRequestsReceived += 1;
        this.stepExecutionCounts.set(req.stepId, (this.stepExecutionCounts.get(req.stepId) ?? 0) + 1);

        const result = await this.daemon.executeStep({
          roomSessionId: req.roomSessionId,
          runId: req.runId,
          stepId: req.stepId,
          epoch: req.epoch,
          track: 'browser',
          frameId: req.frameId,
          workspaceUrl: req.workspaceUrl,
          payload: req.payload as TrackAIntent,
        });
        return result;
      },

      onStepStatusRequest: async (req) => {
        const statusInfo = await this.daemon.queryStepStatusWithObserve(req.stepId);
        return {
          requestId: req.requestId,
          roomSessionId: req.roomSessionId,
          epoch: this.daemon.currentSession.epoch,
          stepId: req.stepId,
          found: statusInfo.found,
          status: statusInfo.status,
          result: statusInfo.result,
          observation: statusInfo.observation ? toSnapshotDataEnvelope(statusInfo.observation) : null,
        };
      },

      onLocalAutoStop: (info) => {
        const cur = this.daemon.currentSession;
        try {
          this.daemon.emergencyStop({
            roomSessionId: cur.roomSessionId,
            stopId: `local_hb_${Date.now()}`,
            epoch: Math.max(cur.epoch + 1, info.localEpoch),
            by: 'local-heartbeat-watchdog',
            reason: info.reason,
          });
        } catch {
          // ignore if daemon already shutting down
        }
      },
    });

    if (this.dropStepResultPredicate) {
      client.setDropStepResult(this.dropStepResultPredicate);
    }
    return client;
  }

  async connect(): Promise<{ roomSessionId: string | null; epoch: number }> {
    this.client = this.createClient(this.wsUrl);
    return this.client.connect();
  }

  /**
   * Reconnects the SAME live HostDaemon & persistent Chromium browser to a restarted ControlPlaneServer,
   * preserving local WAL logs and automatically binding the newly minted `(roomSessionId, epoch)`.
   */
  async reconnect(newWsUrl?: string): Promise<{ roomSessionId: string | null; epoch: number }> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
    if (newWsUrl) {
      this.wsUrl = newWsUrl;
    }
    this.client = this.createClient(this.wsUrl);
    return this.client.connect();
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}
