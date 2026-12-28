import { performance } from 'node:perf_hooks';
import {
  PlaywrightMcpAdapter,
  McpAbortedError,
  type TrackAObservation,
} from '@openfob/executor-playwright-mcp';
import { PersistentBrowserHost } from './browser-host.js';
import { HostStateStore } from './state-store.js';
import type {
  DaemonGateState,
  SessionRecord,
  StepRequest,
  StepResult,
  StopAck,
  StopRequest,
} from './types.js';

export interface HostDaemonOptions {
  dbPath: string;
  roomSessionId: string;
  initialEpoch?: number;
  workspaceUrl: string;
  allowedDomains: string[];
  headless?: boolean;
  chromeExecutablePath?: string;
  actionTimeoutMs?: number;
  settleTimeoutMs?: number;
}

export function isUrlAllowedByDomainWhitelist(rawUrl: string, allowedDomains: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  for (const rawPattern of allowedDomains) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // '.example.com'
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        return true;
      }
    } else if (hostname === pattern) {
      return true;
    }
  }
  return false;
}

interface InFlightContext {
  stepId: string;
  runId: string;
  epoch: number;
  aborted: boolean;
}

export class HostDaemon {
  readonly store: HostStateStore;
  readonly browserHost: PersistentBrowserHost;
  readonly allowedDomains: string[];
  readonly workspaceUrl: string;

  private adapter: PlaywrightMcpAdapter | null = null;
  private activeSessionId: string;
  private gateEpoch: number;
  private gateState: DaemonGateState;
  private inFlight: InFlightContext | null = null;
  private readonly actionTimeoutMs: number;
  private readonly settleTimeoutMs: number;

  constructor(options: HostDaemonOptions) {
    if (!isUrlAllowedByDomainWhitelist(options.workspaceUrl, options.allowedDomains)) {
      throw new Error(
        `Workspace URL "${options.workspaceUrl}" is not permitted by allowedDomains [${options.allowedDomains.join(', ')}].`,
      );
    }

    this.store = new HostStateStore(options.dbPath);
    this.allowedDomains = [...options.allowedDomains];
    this.workspaceUrl = options.workspaceUrl;
    this.actionTimeoutMs = options.actionTimeoutMs ?? 3000;
    this.settleTimeoutMs = options.settleTimeoutMs ?? 150;

    const session = this.store.ensureSession(options.roomSessionId, options.initialEpoch ?? 1, 'active');
    this.activeSessionId = session.roomSessionId;
    this.gateEpoch = session.epoch;
    this.gateState = session.state;

    this.browserHost = new PersistentBrowserHost({
      initialUrl: options.workspaceUrl,
      headless: options.headless ?? true,
      executablePath: options.chromeExecutablePath,
    });
  }

  get currentSession(): SessionRecord {
    return {
      roomSessionId: this.activeSessionId,
      epoch: this.gateEpoch,
      state: this.gateState,
      updatedAt: new Date().toISOString(),
    };
  }

  get isBusy(): boolean {
    return this.inFlight !== null;
  }

  get executorAdapter(): PlaywrightMcpAdapter {
    if (!this.adapter) {
      throw new Error('HostDaemon has not been started.');
    }
    return this.adapter;
  }

  async start(): Promise<void> {
    await this.browserHost.start();
    this.adapter = new PlaywrightMcpAdapter({
      cdpEndpoint: this.browserHost.cdpEndpoint,
      actionTimeoutMs: this.actionTimeoutMs,
      settleTimeoutMs: this.settleTimeoutMs,
      caps: ['vision'],
    });
    await this.adapter.ensureReady();
  }

  /**
   * Installs a newer authorized epoch for the active session (e.g., grant.changed or host transfer).
   */
  installEpoch(roomSessionId: string, newEpoch: number, state: DaemonGateState = 'active'): SessionRecord {
    if (roomSessionId !== this.activeSessionId) {
      throw new Error(
        `ROOM_SESSION_MISMATCH: active session is "${this.activeSessionId}", got "${roomSessionId}".`,
      );
    }
    const updated = this.store.setSessionEpoch(roomSessionId, newEpoch, state);
    this.gateEpoch = updated.epoch;
    this.gateState = updated.state;
    this.store.recordAudit('epoch.installed', roomSessionId, updated.epoch, { state });
    return updated;
  }

  /**
   * Starts a brand-new roomSessionId (e.g., after control server restart), preserving old session logs.
   */
  bindNewSession(
    roomSessionId: string,
    initialEpoch = 1,
    state: DaemonGateState = 'active',
  ): SessionRecord {
    const existing = this.store.getSession(roomSessionId);
    const session = existing
      ? this.store.setSessionEpoch(roomSessionId, Math.max(existing.epoch, initialEpoch), state)
      : this.store.ensureSession(roomSessionId, initialEpoch, state);
    this.activeSessionId = session.roomSessionId;
    this.gateEpoch = session.epoch;
    this.gateState = session.state;
    this.store.recordAudit('session.bound', roomSessionId, session.epoch, { state: session.state });
    return session;
  }

  /**
   * Receipt-loss recovery helper (v0.4 §09 & §11):
   * Reads the persisted WAL step entry by `stepId` and captures a fresh read-only DOM observation
   * without ever re-dispatching the original input action.
   */
  async queryStepStatusWithObserve(stepId: string): Promise<{
    found: boolean;
    status: 'executing' | 'succeeded' | 'failed' | 'unknown' | 'not_found';
    result: StepResult | null;
    observation: TrackAObservation | null;
  }> {
    const row = this.store.getStep(stepId);
    let observation: TrackAObservation | null = null;
    try {
      observation = await this.observe();
    } catch {
      observation = null;
    }
    if (!row) {
      return {
        found: false,
        status: 'not_found',
        result: null,
        observation,
      };
    }
    return {
      found: true,
      status: row.status,
      result: row.result,
      observation,
    };
  }

  async observe(): Promise<TrackAObservation> {
    if (!this.adapter) throw new Error('HostDaemon not started');
    await this.adapter.ensureReady();
    const obs = await this.adapter.observe();
    if (obs.snapshot.pageUrl && !isUrlAllowedByDomainWhitelist(obs.snapshot.pageUrl, this.allowedDomains)) {
      throw new Error(
        `DOMAIN_OUT_OF_SCOPE: current page URL "${obs.snapshot.pageUrl}" is outside allowedDomains [${this.allowedDomains.join(', ')}].`,
      );
    }
    return obs;
  }

  /**
   * Executes a single step behind:
   *  1. stepId idempotency lookup (WAL)
   *  2. (roomSessionId, epoch) authoritative version check + pause gate
   *  3. workspace domain allowlist verification
   *  4. single-step serial gate (1 in-flight step max)
   *  5. WAL-before-act + Track A execution + DOM readback verification
   */
  private isGateStillValid(roomSessionId: string, epoch: number): boolean {
    return (
      this.gateState === 'active' &&
      this.gateEpoch === epoch &&
      this.activeSessionId === roomSessionId
    );
  }

  async executeStep(req: StepRequest): Promise<StepResult> {
    // 1. Idempotency check by stepId (v0.4 §11)
    const existingStep = this.store.getStep(req.stepId);
    if (existingStep) {
      if (existingStep.result) {
        return { ...existingStep.result, deduplicated: true };
      }
      return {
        stepId: req.stepId,
        runId: req.runId,
        roomSessionId: req.roomSessionId,
        epoch: req.epoch,
        status: 'unknown',
        before: null,
        after: null,
        deduplicated: true,
        reason: 'STEP_ALREADY_IN_FLIGHT_OR_UNKNOWN',
      };
    }

    // 2. Synchronous version & pause gate
    if (req.roomSessionId !== this.activeSessionId) {
      return this.rejectedResult(
        req,
        `ROOM_SESSION_MISMATCH: expected "${this.activeSessionId}", got "${req.roomSessionId}".`,
      );
    }
    if (this.gateState === 'paused') {
      return this.rejectedResult(
        req,
        `DAEMON_PAUSED: Host Daemon is paused at epoch=${this.gateEpoch}; owner recovery required.`,
      );
    }
    if (req.epoch !== this.gateEpoch) {
      return this.rejectedResult(
        req,
        `STALE_OR_INVALID_EPOCH: step epoch=${req.epoch} does not match active epoch=${this.gateEpoch}.`,
      );
    }

    // 3. Domain allowlist check (request URL if specified + live browser URL)
    if (req.workspaceUrl && !isUrlAllowedByDomainWhitelist(req.workspaceUrl, this.allowedDomains)) {
      return this.rejectedResult(
        req,
        `DOMAIN_NOT_ALLOWED: workspaceUrl "${req.workspaceUrl}" violates allowlist [${this.allowedDomains.join(', ')}].`,
      );
    }

    const liveUrl = await this.browserHost.getActivePageUrl();
    if (!liveUrl || !isUrlAllowedByDomainWhitelist(liveUrl, this.allowedDomains)) {
      return this.rejectedResult(
        req,
        `DOMAIN_NOT_ALLOWED: active browser URL "${String(liveUrl)}" violates allowlist [${this.allowedDomains.join(', ')}].`,
      );
    }

    // Re-check synchronous gate after async URL lookup
    if (!this.isGateStillValid(req.roomSessionId, req.epoch)) {
      return this.rejectedResult(
        req,
        `GATE_CHANGED_BEFORE_DISPATCH: active=(${this.activeSessionId}, ${this.gateEpoch}, ${this.gateState}).`,
      );
    }

    // 4. Single-step serial gate
    if (this.inFlight !== null) {
      return this.rejectedResult(
        req,
        `SERIAL_GATE_BUSY: step "${this.inFlight.stepId}" is currently in flight on this workspace.`,
      );
    }

    if (!this.adapter) {
      return this.rejectedResult(req, 'EXECUTOR_NOT_READY: HostDaemon not started.');
    }

    // 5. Write-ahead log BEFORE invoking executor
    const flight: InFlightContext = {
      stepId: req.stepId,
      runId: req.runId,
      epoch: req.epoch,
      aborted: false,
    };
    this.inFlight = flight;
    this.store.beginStep(req.stepId, req.roomSessionId, req.runId, req.epoch);

    try {
      await this.adapter.ensureReady();

      // Re-check after ensuring MCP subprocess is ready
      if (flight.aborted || !this.isGateStillValid(req.roomSessionId, req.epoch)) {
        return this.finalizeAborted(req, flight);
      }

      const payload =
        req.frameId !== undefined && 'targetRef' in req.payload
          ? { ...req.payload, frameId: req.frameId }
          : req.payload;

      const outcome = await this.adapter.actOne(payload);

      if (flight.aborted || !this.isGateStillValid(req.roomSessionId, req.epoch)) {
        return this.finalizeAborted(req, flight);
      }

      const result: StepResult = {
        stepId: req.stepId,
        runId: req.runId,
        roomSessionId: req.roomSessionId,
        epoch: req.epoch,
        status: outcome.status,
        before: outcome.before,
        after: outcome.after,
        frameId: outcome.frameId,
        readbackVerified: outcome.readbackVerified,
        reason: outcome.reason,
      };
      this.store.finishStep(result);
      this.store.recordAudit('step.finished', req.roomSessionId, req.epoch, {
        stepId: req.stepId,
        status: result.status,
        reason: result.reason,
      });
      return result;
    } catch (err) {
      if (flight.aborted || err instanceof McpAbortedError) {
        return this.finalizeAborted(req, flight);
      }
      const message = err instanceof Error ? err.message : String(err);
      const failedResult: StepResult = {
        stepId: req.stepId,
        runId: req.runId,
        roomSessionId: req.roomSessionId,
        epoch: req.epoch,
        status: 'failed',
        before: null,
        after: null,
        reason: message,
      };
      this.store.finishStep(failedResult);
      this.store.recordAudit('step.failed', req.roomSessionId, req.epoch, {
        stepId: req.stepId,
        reason: message,
      });
      return failedResult;
    } finally {
      if (this.inFlight === flight) {
        this.inFlight = null;
      }
    }
  }

  /**
   * Out-of-band emergency stop gate (v0.4 §03 & §09):
   * Does NOT rely on MCP stop RPC.
   * 1. Synchronously latches paused state & bumps epoch (rejecting all old-epoch / queued requests).
   * 2. Persists incremented (roomSessionId, epoch) to SQLite WAL.
   * 3. SIGKILLs the playwright-mcp subprocess out-of-band while keeping the persistent browser window & page state intact.
   * 4. Returns stop.ack with local blocking latency & in-flight evidence.
   */
  emergencyStop(req: StopRequest): StopAck {
    const t0 = performance.now();

    if (req.roomSessionId !== this.activeSessionId) {
      throw new Error(
        `ROOM_SESSION_MISMATCH: stop targets "${req.roomSessionId}", active session is "${this.activeSessionId}".`,
      );
    }

    const nextEpoch = Math.max(this.gateEpoch + 1, req.epoch);
    this.gateEpoch = nextEpoch;
    this.gateState = 'paused';

    // Persist incremented epoch & paused state immediately
    this.store.setSessionEpoch(this.activeSessionId, nextEpoch, 'paused');

    let inFlightAck: StopAck['inFlight'] = null;
    let killedMcpPid: number | null = null;

    if (this.adapter) {
      const abortInfo = this.adapter.forceAbort(`Emergency stop ${req.stopId} by ${req.by}`);
      killedMcpPid = abortInfo.killedPid;
    }

    if (this.inFlight) {
      const active = this.inFlight;
      active.aborted = true;
      this.inFlight = null;

      const unknownResult: StepResult = {
        stepId: active.stepId,
        runId: active.runId,
        roomSessionId: this.activeSessionId,
        epoch: active.epoch,
        status: 'unknown',
        before: null,
        after: null,
        reason: `ABORTED_BY_EMERGENCY_STOP:${req.stopId}`,
      };
      this.store.finishStep(unknownResult);

      inFlightAck = {
        stepId: active.stepId,
        aborted: true,
        killedMcpPid,
      };
    }

    const blockedAtMs = Date.now();
    const localBlockLatencyMs = performance.now() - t0;
    const lastStep = this.store.getLastStep(this.activeSessionId);
    const browserAlive = this.browserHost.isAlive();

    this.store.recordAudit('stop.ack', this.activeSessionId, nextEpoch, {
      stopId: req.stopId,
      by: req.by,
      inFlight: inFlightAck,
      lastStep,
      localBlockLatencyMs: Number(localBlockLatencyMs.toFixed(3)),
      browserAlive,
    });

    return {
      roomSessionId: this.activeSessionId,
      stopId: req.stopId,
      epoch: nextEpoch,
      by: req.by,
      lastStep,
      inFlight: inFlightAck,
      state: 'paused',
      blockedAtMs,
      localBlockLatencyMs,
      browserAlive,
    };
  }

  /**
   * Owner-only recovery after emergency stop:
   * Advances epoch, marks daemon active, restarts playwright-mcp attached to the SAME live Chromium CDP endpoint,
   * and captures a fresh observation snapshot.
   */
  async ownerResume(
    roomSessionId: string,
    ownerId: string,
    targetEpoch?: number,
  ): Promise<{ session: SessionRecord; observation: TrackAObservation }> {
    if (roomSessionId !== this.activeSessionId) {
      throw new Error(`ROOM_SESSION_MISMATCH: expected "${this.activeSessionId}", got "${roomSessionId}".`);
    }
    if (!this.browserHost.isAlive()) {
      throw new Error('BROWSER_NOT_ALIVE: persistent browser host is no longer running.');
    }

    const nextEpoch =
      targetEpoch !== undefined ? Math.max(this.gateEpoch, targetEpoch) : this.gateEpoch + 1;
    const session = this.store.setSessionEpoch(this.activeSessionId, nextEpoch, 'active');
    this.gateEpoch = session.epoch;
    this.gateState = 'active';
    this.store.recordAudit('owner.resumed', this.activeSessionId, nextEpoch, { ownerId });

    const observation = await this.observe();
    return { session, observation };
  }

  private rejectedResult(req: StepRequest, reason: string): StepResult {
    this.store.recordAudit('step.rejected', req.roomSessionId, this.gateEpoch, {
      stepId: req.stepId,
      reqEpoch: req.epoch,
      reason,
    });
    return {
      stepId: req.stepId,
      runId: req.runId,
      roomSessionId: req.roomSessionId,
      epoch: req.epoch,
      status: 'failed',
      before: null,
      after: null,
      reason,
    };
  }

  private finalizeAborted(req: StepRequest, flight: InFlightContext): StepResult {
    const existing = this.store.getStep(req.stepId);
    if (existing?.result) {
      return existing.result;
    }
    const abortedResult: StepResult = {
      stepId: req.stepId,
      runId: req.runId,
      roomSessionId: req.roomSessionId,
      epoch: flight.epoch,
      status: 'unknown',
      before: null,
      after: null,
      reason: 'ABORTED_BY_EMERGENCY_STOP',
    };
    this.store.finishStep(abortedResult);
    return abortedResult;
  }

  async shutdown(): Promise<void> {
    if (this.adapter) {
      await this.adapter.dispose();
      this.adapter = null;
    }
    await this.browserHost.close();
    this.store.close();
  }
}
