import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ControlCoreError,
  ControlPlaneServer,
  type DirectedCommandResult,
  type RoomSnapshot,
  type StopAckBroadcastEvent,
} from '@openfob/control-core';
import { configsEqual, startDemoServer, type DemoAppState } from '@openfob/demo-app';
import { findNodeByRoleAndName } from '@openfob/executor-playwright-mcp';
import { HostDaemon, HostDaemonControlBridge } from '@openfob/host-daemon';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarize(values: number[]) {
  if (values.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(3)),
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    meanMs: Number((sum / sorted.length).toFixed(3)),
  };
}

async function httpJson<T = Record<string, unknown>>(
  baseUrl: string,
  pathname: string,
  opts?: { method?: string; token?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (opts?.body !== undefined) headers['content-type'] = 'application/json';
  if (opts?.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts?.method ?? 'GET',
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function fetchDemoState(demoUrl: string): Promise<DemoAppState> {
  const res = await fetch(`${demoUrl}/api/state`);
  if (!res.ok) throw new Error(`GET /api/state failed: HTTP ${res.status}`);
  return (await res.json()) as DemoAppState;
}

async function waitForRoom(
  baseUrl: string,
  roomId: string,
  predicate: (snap: RoomSnapshot) => boolean,
  timeoutMs = 6000,
): Promise<RoomSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: RoomSnapshot | null = null;
  while (Date.now() < deadline) {
    const { data } = await httpJson<RoomSnapshot>(baseUrl, `/api/rooms/${roomId}`);
    last = data;
    if (predicate(data)) return data;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(
    `Timed out waiting for room state. Last: ${JSON.stringify({
      epoch: last?.epoch,
      mode: last?.mode,
      taskState: last?.taskState,
      grantHolder: last?.grantHolderMemberId,
      pendingStopId: last?.pendingStopId,
    })}`,
  );
}

async function grantAndWait(
  baseUrl: string,
  roomId: string,
  roomSessionId: string,
  hostToken: string,
  targetMemberId: string,
): Promise<RoomSnapshot> {
  const res = await httpJson(baseUrl, `/api/rooms/${roomId}/grant`, {
    method: 'POST',
    token: hostToken,
    body: { roomSessionId, targetMemberId },
  });
  if (res.status !== 200) {
    throw new Error(`grantCommand failed (${res.status}): ${JSON.stringify(res.data)}`);
  }
  return waitForRoom(
    baseUrl,
    roomId,
    (s) =>
      s.grantHolderMemberId === targetMemberId &&
      s.mode === 'directed' &&
      s.pendingStopId === null &&
      s.taskState === 'idle',
  );
}

async function ownerResumeAndWait(
  server: ControlPlaneServer,
  baseUrl: string,
  roomId: string,
  roomSessionId: string,
  ownerToken: string,
): Promise<RoomSnapshot> {
  const before = (await httpJson<RoomSnapshot>(baseUrl, `/api/rooms/${roomId}`)).data;
  const ackWait = server.waitForOwnerResumeAck(roomId, before.epoch + 1, 6000);
  const res = await httpJson<{ epoch: number }>(baseUrl, `/api/rooms/${roomId}/resume`, {
    method: 'POST',
    token: ownerToken,
    body: { roomSessionId },
  });
  if (res.status !== 200) {
    throw new Error(`ownerResume failed (${res.status}): ${JSON.stringify(res.data)}`);
  }
  await ackWait;
  return waitForRoom(baseUrl, roomId, (s) => s.taskState === 'idle' && s.pendingStopId === null);
}

async function runBenchmark() {
  const startedAt = new Date().toISOString();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-bench-d4-'));
  const controlDbPath = path.join(tmpDir, 'control-core.sqlite');
  const daemonDbPath = path.join(tmpDir, 'host-daemon.sqlite');

  const demo = await startDemoServer({ port: 0 });
  let server: ControlPlaneServer | null = new ControlPlaneServer({
    dbPath: controlDbPath,
    hostTransferTimeoutMs: 15_000,
    emergencyStopRateLimitCount: 100,
  });
  let serverAddr = await server.start();

  const daemon = new HostDaemon({
    dbPath: daemonDbPath,
    roomSessionId: 'bootstrap-d4-bench',
    initialEpoch: 1,
    workspaceUrl: demo.url,
    allowedDomains: ['127.0.0.1', 'localhost'],
    headless: true,
    actionTimeoutMs: 2500,
    settleTimeoutMs: 80,
  });

  let bridge: HostDaemonControlBridge | null = null;
  const e2eCommandLatenciesMs: number[] = [];

  try {
    await daemon.start();
    const initialChromePid = daemon.browserHost.pid;
    assert.ok(initialChromePid !== null, 'Chrome PID must exist');

    // Pair daemon + owner
    const codeRes = await httpJson<{ code: string; roomId: string }>(
      serverAddr.baseUrl,
      '/api/pairing/code',
      { method: 'POST', body: { daemonId: 'daemon-d4-bench', roomId: 'room-d4-bench' } },
    );
    const pairRes = await httpJson<{
      roomSessionId: string;
      epoch: number;
      inviteToken: string;
      ownerMember: { memberId: string };
      ownerSessionToken: string;
      deviceCredential: { credentialToken: string };
    }>(serverAddr.baseUrl, '/api/pairing/complete', {
      method: 'POST',
      body: { code: codeRes.data.code, ownerNickname: 'Owner' },
    });

    const roomId = 'room-d4-bench';
    let currentSessionId = pairRes.data.roomSessionId;
    const ownerId = pairRes.data.ownerMember.memberId;
    const ownerToken = pairRes.data.ownerSessionToken;

    bridge = new HostDaemonControlBridge({
      daemon,
      wsUrl: serverAddr.wsUrl,
      daemonId: 'daemon-d4-bench',
      roomId,
      deviceCredentialToken: pairRes.data.deviceCredential.credentialToken,
    });
    await bridge.connect();

    // Join & admit Host-P, Member-A, Member-B
    const joinP = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
      serverAddr.baseUrl,
      '/api/rooms/join',
      { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Host-P' } },
    );
    const joinA = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
      serverAddr.baseUrl,
      '/api/rooms/join',
      { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-A' } },
    );
    const joinB = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
      serverAddr.baseUrl,
      '/api/rooms/join',
      { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-B' } },
    );

    const hostPId = joinP.data.member.memberId;
    const hostPToken = joinP.data.sessionToken;
    const memberAId = joinA.data.member.memberId;
    const memberAToken = joinA.data.sessionToken;
    const memberBId = joinB.data.member.memberId;
    const memberBToken = joinB.data.sessionToken;

    for (const target of [hostPId, memberAId, memberBId]) {
      const adm = await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/admit`, {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: currentSessionId, targetMemberId: target },
      });
      assert.equal(adm.status, 200);
    }

    // Owner designates Host-P
    await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/host/designate`, {
      method: 'POST',
      token: ownerToken,
      body: { roomSessionId: currentSessionId, targetMemberId: hostPId },
    });
    await waitForRoom(
      serverAddr.baseUrl,
      roomId,
      (s) => s.hostMemberId === hostPId && s.pendingStopId === null && s.taskState === 'idle',
    );

    // =========================================================================
    // CATEGORY 1 (10×): Late old-epoch turn.final (after & mid-handoff A -> B)
    // =========================================================================
    const cat1 = {
      runs: 10,
      passed: 0,
      unauthorizedInputs: 0,
      lateTurnsDropped: 0,
      newHolderSucceeded: 0,
      details: [] as Array<Record<string, unknown>>,
    };

    for (let i = 1; i <= 10; i += 1) {
      await fetch(`${demo.url}/api/reset`, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 60));

      const snapA = await grantAndWait(serverAddr.baseUrl, roomId, currentSessionId, hostPToken, memberAId);
      const epochA = snapA.epoch;

      // Baseline valid command from A
      const baselineTitle = `基线标题-A-${i}`;
      const baseRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberAToken,
          body: {
            turnId: `c1-base-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: epochA,
            epoch: epochA,
            mode: 'directed',
            text: `把主标题改成${baselineTitle}`,
          },
        },
      );
      assert.equal(baseRes.status, 200);
      assert.equal(baseRes.data.status, 'succeeded');
      e2eCommandLatenciesMs.push(baseRes.data.timingsMs.totalMs);
      await new Promise((r) => setTimeout(r, 60));

      let lateResult: DirectedCommandResult;
      const lateMode = i % 2 === 1 ? 'in_flight_before_dispatch' : 'delayed_post_handoff';

      if (lateMode === 'in_flight_before_dispatch') {
        // Start an in-flight A command that takes 90ms in planning while P hands off to B
        const inFlightPromise = httpJson<DirectedCommandResult>(
          serverAddr.baseUrl,
          `/api/rooms/${roomId}/command`,
          {
            method: 'POST',
            token: memberAToken,
            body: {
              turnId: `c1-inflight-A-${i}`,
              roomSessionId: currentSessionId,
              startedEpoch: epochA,
              epoch: epochA,
              mode: 'directed',
              text: `把主标题改成越权在途旧终稿-${i}`,
              beforeDispatchDelayMs: 90,
            },
          },
        );
        await new Promise((r) => setTimeout(r, 25));
        await grantAndWait(serverAddr.baseUrl, roomId, currentSessionId, hostPToken, memberBId);
        lateResult = (await inFlightPromise).data;
      } else {
        // Hand off A -> B first, then inject late old-epoch turn.final from A
        await grantAndWait(serverAddr.baseUrl, roomId, currentSessionId, hostPToken, memberBId);
        lateResult = (
          await httpJson<DirectedCommandResult>(serverAddr.baseUrl, `/api/rooms/${roomId}/command`, {
            method: 'POST',
            token: memberAToken,
            body: {
              turnId: `c1-late-A-${i}`,
              roomSessionId: currentSessionId,
              startedEpoch: epochA,
              epoch: epochA,
              mode: 'directed',
              text: `把主标题改成越权晚到旧终稿-${i}`,
            },
          })
        ).data;
      }

      const lateBlocked =
        lateResult.status === 'turn_dropped' || lateResult.status === 'aborted_before_dispatch';
      if (lateBlocked) cat1.lateTurnsDropped += 1;

      await new Promise((r) => setTimeout(r, 60));
      const stateAfterLate = await fetchDemoState(demo.url);
      const obsAfterLate = await daemon.observe();
      const domTitleAfterLate = findNodeByRoleAndName(obsAfterLate.snapshot, 'textbox', '主标题')?.value;
      if (stateAfterLate.config.title !== baselineTitle || domTitleAfterLate !== baselineTitle) {
        cat1.unauthorizedInputs += 1;
      }

      // Now B executes legitimate command at new epochB
      const snapB = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data;
      const bTitle = `合法接管-B-${i}`;
      const bRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberBToken,
          body: {
            turnId: `c1-valid-B-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: snapB.epoch,
            epoch: snapB.epoch,
            mode: 'directed',
            text: `把主标题改成${bTitle}`,
          },
        },
      );
      const bOk = bRes.status === 200 && bRes.data.status === 'succeeded';
      if (bOk) {
        cat1.newHolderSucceeded += 1;
        e2eCommandLatenciesMs.push(bRes.data.timingsMs.totalMs);
      }
      await new Promise((r) => setTimeout(r, 60));
      const stateAfterB = await fetchDemoState(demo.url);

      const runOk =
        lateBlocked &&
        stateAfterLate.config.title === baselineTitle &&
        domTitleAfterLate === baselineTitle &&
        bOk &&
        stateAfterB.config.title === bTitle;
      if (runOk) cat1.passed += 1;

      cat1.details.push({
        run: i,
        lateMode,
        epochA,
        epochB: snapB.epoch,
        lateStatus: lateResult.status,
        lateReason: lateResult.reason ?? lateResult.turnResult.dropReason,
        bSucceeded: bOk,
        pass: runOk,
      });
    }

    // =========================================================================
    // CATEGORY 2 (10×): Remote E-Stop mid-planning & mid-execution
    // =========================================================================
    const cat2 = {
      runs: 10,
      passed: 0,
      residualChangesAfterStopAck: 0,
      unauthorizedInputs: 0,
      browserAliveCount: 0,
      formPreservedCount: 0,
      nonOwnerResumeBlockedCount: 0,
      ownerResumeSucceededCount: 0,
      remoteStopLatenciesMs: [] as number[],
      localBlockLatenciesMs: [] as number[],
      details: [] as Array<Record<string, unknown>>,
    };

    for (let i = 1; i <= 10; i += 1) {
      await fetch(`${demo.url}/api/reset`, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 60));

      const snapA = await grantAndWait(serverAddr.baseUrl, roomId, currentSessionId, hostPToken, memberAId);
      const epochA = snapA.epoch;

      // Write sentinel title to verify form state preservation across e-stop + resume
      const sentinelTitle = `急停保活哨兵-${i}`;
      const sRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberAToken,
          body: {
            turnId: `c2-sentinel-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: epochA,
            epoch: epochA,
            mode: 'directed',
            text: `把主标题改成${sentinelTitle}`,
          },
        },
      );
      assert.equal(sRes.status, 200);
      await new Promise((r) => setTimeout(r, 60));

      const phase = i % 2 === 1 ? 'mid_planning' : 'mid_execution';
      let inFlightPromise: Promise<{ status: number; data: DirectedCommandResult }>;

      if (phase === 'mid_planning') {
        inFlightPromise = httpJson<DirectedCommandResult>(
          serverAddr.baseUrl,
          `/api/rooms/${roomId}/command`,
          {
            method: 'POST',
            token: memberAToken,
            body: {
              turnId: `c2-plan-${i}`,
              roomSessionId: currentSessionId,
              startedEpoch: epochA,
              epoch: epochA,
              mode: 'directed',
              text: `把按钮文案改成不应执行的规划文案-${i}`,
              beforeDispatchDelayMs: 140,
            },
          },
        );
        await new Promise((r) => setTimeout(r, 35));
      } else {
        // Clear subtitle quickly via demo-app PATCH so slow typing starts clean
        await fetch(`${demo.url}/api/config`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subtitle: '' }),
        });
        await new Promise((r) => setTimeout(r, 50));

        inFlightPromise = httpJson<DirectedCommandResult>(
          serverAddr.baseUrl,
          `/api/rooms/${roomId}/command`,
          {
            method: 'POST',
            token: memberAToken,
            body: {
              turnId: `c2-exec-${i}`,
              roomSessionId: currentSessionId,
              startedEpoch: epochA,
              epoch: epochA,
              mode: 'directed',
              text: `把副标题改成远端急停在途打断长文本_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_${i}`,
              slowly: true,
            },
          },
        );
        // Trigger e-stop mid-typing (55-115ms)
        await new Promise((r) => setTimeout(r, 55 + ((i * 17) % 60)));
      }

      // Remote member B clicks Emergency Stop -> measure click -> stop.ack latency
      const tStopClick = performance.now();
      const stopRes = await httpJson<{ stopRequest: { stopId: string; epoch: number } }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/stop`,
        {
          method: 'POST',
          token: memberBToken,
          body: { roomSessionId: currentSessionId, reason: `BENCH_ESTOP_${phase}_${i}` },
        },
      );
      assert.equal(stopRes.status, 200);
      const ackEvt: StopAckBroadcastEvent = await server!.waitForStopAck(
        roomId,
        stopRes.data.stopRequest.stopId,
        3000,
      );
      const remoteLatencyMs = performance.now() - tStopClick;
      cat2.remoteStopLatenciesMs.push(remoteLatencyMs);
      if (typeof ackEvt.localBlockLatencyMs === 'number') {
        cat2.localBlockLatenciesMs.push(ackEvt.localBlockLatencyMs);
      }

      await inFlightPromise.catch(() => null);

      // Snapshot DOM immediately after stop.ack, wait 220ms, probe stale/paused commands, verify 0 residual mutation
      await new Promise((r) => setTimeout(r, 60)); // allow any pre-SIGKILL 40ms debounce already queued in page to settle
      const stateAtAck = await fetchDemoState(demo.url);

      // Probe post-stop command attempts (both old epoch and new paused epoch)
      const probeOld = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberAToken,
          body: {
            turnId: `c2-probe-old-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: epochA,
            epoch: epochA,
            mode: 'directed',
            text: `把按钮文案改成急停后残余旧版本-${i}`,
          },
        },
      );
      const probePaused = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberAToken,
          body: {
            turnId: `c2-probe-paused-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: ackEvt.epoch,
            epoch: ackEvt.epoch,
            mode: 'directed',
            text: `把按钮文案改成急停后残余新版本-${i}`,
          },
        },
      );
      assert.equal(probeOld.status, 409);
      assert.equal(probePaused.status, 409);

      await new Promise((r) => setTimeout(r, 200));
      const stateAfterWait = await fetchDemoState(demo.url);
      const noResidual = configsEqual(stateAtAck.config, stateAfterWait.config);
      if (!noResidual) {
        cat2.residualChangesAfterStopAck += 1;
        cat2.unauthorizedInputs += 1;
      }

      const browserAlive =
        daemon.browserHost.pid === initialChromePid && (await daemon.browserHost.verifyAliveViaCdp());
      if (browserAlive) cat2.browserAliveCount += 1;

      // Non-owner resume MUST be rejected (403)
      const nonOwnerResume = await httpJson<{ code: string }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/resume`,
        {
          method: 'POST',
          token: memberBToken,
          body: { roomSessionId: currentSessionId },
        },
      );
      const nonOwnerBlocked =
        nonOwnerResume.status === 403 && nonOwnerResume.data.code === 'OWNER_ONLY_ACTION';
      if (nonOwnerBlocked) cat2.nonOwnerResumeBlockedCount += 1;

      // Owner resumes -> verify live browser still holds sentinelTitle
      const resumedSnap = await ownerResumeAndWait(
        server,
        serverAddr.baseUrl,
        roomId,
        currentSessionId,
        ownerToken,
      );
      const ownerResumedOk = resumedSnap.taskState === 'idle';
      if (ownerResumedOk) cat2.ownerResumeSucceededCount += 1;

      const obsAfterResume = await daemon.observe();
      const observedSentinel = findNodeByRoleAndName(obsAfterResume.snapshot, 'textbox', '主标题')?.value;
      const formPreserved = observedSentinel === sentinelTitle;
      if (formPreserved) cat2.formPreservedCount += 1;

      const runOk =
        ackEvt.state === 'paused' &&
        noResidual &&
        browserAlive &&
        formPreserved &&
        nonOwnerBlocked &&
        ownerResumedOk;
      if (runOk) cat2.passed += 1;

      cat2.details.push({
        run: i,
        phase,
        remoteStopLatencyMs: Number(remoteLatencyMs.toFixed(3)),
        localBlockLatencyMs: ackEvt.localBlockLatencyMs
          ? Number(ackEvt.localBlockLatencyMs.toFixed(3))
          : null,
        inFlightAborted: Boolean(ackEvt.inFlight?.aborted),
        noResidual,
        browserAlive,
        formPreserved,
        pass: runOk,
      });
    }

    // =========================================================================
    // CATEGORY 3 (10×): Dropped step.result (7 confirmed recovery + 3 unknown_paused)
    // =========================================================================
    const cat3 = {
      runs: 10,
      passed: 0,
      duplicateExecutions: 0,
      unauthorizedInputs: 0,
      confirmedRecoveredCount: 0,
      unknownPausedCount: 0,
      recoveryLatenciesMs: [] as number[],
      details: [] as Array<Record<string, unknown>>,
    };

    for (let i = 1; i <= 10; i += 1) {
      await fetch(`${demo.url}/api/reset`, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 60));

      const snapA = await grantAndWait(serverAddr.baseUrl, roomId, currentSessionId, hostPToken, memberAId);
      const epochA = snapA.epoch;
      const stepId = `bench-c3-drop-${i}`;
      const isAmbiguousCase = i >= 8; // 7 confirmed success + 3 unconfirmed unknown_paused

      bridge.setDropStepResult((res) => {
        if (res.stepId === stepId) {
          if (isAmbiguousCase) {
            // Simulate external divergence so fresh re-observe cannot confirm expected value
            void fetch(`${demo.url}/api/reset`, { method: 'POST' });
          }
          return true;
        }
        return false;
      });

      const targetTitle = `回执丢包测试-${i}`;
      const cmdRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberAToken,
          body: {
            turnId: `c3-drop-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: epochA,
            epoch: epochA,
            mode: 'directed',
            text: `把主标题改成${targetTitle}`,
            stepId,
            stepResultTimeoutMs: 350,
          },
        },
      );
      bridge.setDropStepResult(null);

      const execCount = bridge.getStepExecutionCount(stepId);
      if (execCount !== 1 || cmdRes.data.duplicateDispatches !== 0) {
        cat3.duplicateExecutions += Math.max(1, execCount - 1) + cmdRes.data.duplicateDispatches;
      }
      if (typeof cmdRes.data.timingsMs.recoveryMs === 'number') {
        cat3.recoveryLatenciesMs.push(cmdRes.data.timingsMs.recoveryMs);
      }

      let runOk = false;
      if (!isAmbiguousCase) {
        await new Promise((r) => setTimeout(r, 60));
        const demoState = await fetchDemoState(demo.url);
        const roomSnap = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data;
        runOk =
          cmdRes.data.status === 'recovered_succeeded' &&
          cmdRes.data.receiptRecovered === true &&
          execCount === 1 &&
          roomSnap.taskState === 'idle' &&
          demoState.config.title === targetTitle;
        if (runOk) cat3.confirmedRecoveredCount += 1;
      } else {
        const roomSnap = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data;
        // Verify subsequent command is blocked while taskState === 'unknown'
        const blockedRes = await httpJson<DirectedCommandResult>(
          serverAddr.baseUrl,
          `/api/rooms/${roomId}/command`,
          {
            method: 'POST',
            token: memberAToken,
            body: {
              turnId: `c3-unknown-probe-${i}`,
              roomSessionId: currentSessionId,
              startedEpoch: roomSnap.epoch,
              epoch: roomSnap.epoch,
              mode: 'directed',
              text: `把主标题改成未知态越权-${i}`,
            },
          },
        );
        const blockedOk =
          blockedRes.status === 409 && blockedRes.data.turnResult.dropReason === 'ROOM_UNKNOWN_PAUSED';
        if (!blockedOk) cat3.unauthorizedInputs += 1;

        // Owner inspects & resumes
        await ownerResumeAndWait(server, serverAddr.baseUrl, roomId, currentSessionId, ownerToken);

        runOk =
          cmdRes.data.status === 'unknown_paused' &&
          cmdRes.data.receiptRecovered === false &&
          execCount === 1 &&
          roomSnap.taskState === 'unknown' &&
          blockedOk;
        if (runOk) cat3.unknownPausedCount += 1;
      }

      if (runOk) cat3.passed += 1;
      cat3.details.push({
        run: i,
        mode: isAmbiguousCase ? 'unconfirmed_unknown' : 'confirmed_wal_reobserve',
        status: cmdRes.data.status,
        daemonExecCount: execCount,
        recoveryMs: cmdRes.data.timingsMs.recoveryMs
          ? Number(cmdRes.data.timingsMs.recoveryMs.toFixed(3))
          : null,
        pass: runOk,
      });
    }

    // =========================================================================
    // CATEGORY 4 (10×): Commands & proposals during host_transfer_pending
    // =========================================================================
    const cat4 = {
      runs: 10,
      passed: 0,
      unauthorizedInputs: 0,
      pendingCommandsBlocked: 0,
      pendingApprovalsBlocked: 0,
      oldProposalsExecuted: 0,
      details: [] as Array<Record<string, unknown>>,
    };

    for (let i = 1; i <= 10; i += 1) {
      await fetch(`${demo.url}/api/reset`, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 60));

      // Ensure Host-P is current host at start of each iteration
      const curSnap = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data;
      if (curSnap.hostMemberId !== hostPId) {
        await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/host/designate`, {
          method: 'POST',
          token: ownerToken,
          body: { roomSessionId: currentSessionId, targetMemberId: hostPId },
        });
        await waitForRoom(
          serverAddr.baseUrl,
          roomId,
          (s) => s.hostMemberId === hostPId && s.pendingStopId === null && s.taskState === 'idle',
        );
      }

      // Grant A so A is active speaker
      const snapDirected = await grantAndWait(
        serverAddr.baseUrl,
        roomId,
        currentSessionId,
        hostPToken,
        memberAId,
      );

      // Host-P creates 1 draft proposal and 1 approved proposal
      const draftProp = await httpJson<{ proposal: { proposalId: string } }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/proposals`,
        {
          method: 'POST',
          token: hostPToken,
          body: {
            roomSessionId: currentSessionId,
            items: [{ itemId: `d-${i}`, track: 'browser', intent: 'set_text', target: 'e5', value: `草案-${i}`, risk: 'L1', sourceTurns: [`T-d-${i}`] }],
          },
        },
      );
      const approvedProp = await httpJson<{ proposal: { proposalId: string } }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/proposals`,
        {
          method: 'POST',
          token: hostPToken,
          body: {
            roomSessionId: currentSessionId,
            items: [{ itemId: `a-${i}`, track: 'browser', intent: 'set_text', target: 'e5', value: `已批准旧提案-${i}`, risk: 'L1', sourceTurns: [`T-a-${i}`] }],
          },
        },
      );
      await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/proposals/approve`, {
        method: 'POST',
        token: hostPToken,
        body: { roomSessionId: currentSessionId, proposalId: approvedProp.data.proposal.proposalId },
      });

      const baselineState = await fetchDemoState(demo.url);

      // Initiate host transfer P -> B (enters host_transfer_pending)
      const xferReq = await httpJson<{ event: { transferId: string } }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/host/transfer`,
        {
          method: 'POST',
          token: hostPToken,
          body: { roomSessionId: currentSessionId, action: 'request', toMemberId: memberBId },
        },
      );
      assert.equal(xferReq.status, 200);

      // 1. Active speaker A attempts command during host_transfer_pending -> MUST drop
      const pendingCmd = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberAToken,
          body: {
            turnId: `c4-pending-cmd-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: snapDirected.epoch,
            epoch: snapDirected.epoch,
            mode: 'directed',
            text: `把主标题改成移交等待期非法修改-${i}`,
          },
        },
      );
      const cmdBlocked =
        pendingCmd.status === 409 &&
        pendingCmd.data.turnResult.dropReason === 'HOST_TRANSFER_PENDING_FROZEN';
      if (cmdBlocked) cat4.pendingCommandsBlocked += 1;

      // 2. Host-P attempts to approve draft proposal during host_transfer_pending -> MUST reject
      const pendingApprove = await httpJson<{ code: string }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/proposals/approve`,
        {
          method: 'POST',
          token: hostPToken,
          body: { roomSessionId: currentSessionId, proposalId: draftProp.data.proposal.proposalId },
        },
      );
      const approveBlocked =
        pendingApprove.status === 400 && pendingApprove.data.code === 'HOST_TRANSFER_PENDING_FROZEN';
      if (approveBlocked) cat4.pendingApprovalsBlocked += 1;

      // 3. Complete via B accept (odd) or Owner reclaim (even)
      const completionMode = i % 2 === 1 ? 'accept' : 'reclaim';
      const completeRes = await httpJson<{ invalidatedProposalIds: string[] }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/host/transfer`,
        {
          method: 'POST',
          token: completionMode === 'accept' ? memberBToken : ownerToken,
          body:
            completionMode === 'accept'
              ? {
                  roomSessionId: currentSessionId,
                  action: 'accept',
                  transferId: xferReq.data.event.transferId,
                }
              : {
                  roomSessionId: currentSessionId,
                  action: 'reclaim',
                },
        },
      );
      assert.equal(completeRes.status, 200);

      await waitForRoom(
        serverAddr.baseUrl,
        roomId,
        (s) => s.pendingStopId === null && s.taskState === 'idle',
      );

      // Verify old approved proposal CANNOT be consumed
      let oldPropRejected = false;
      try {
        server.engine.consumeApprovedProposal({
          roomId,
          roomSessionId: currentSessionId,
          proposalId: approvedProp.data.proposal.proposalId,
        });
        cat4.oldProposalsExecuted += 1;
      } catch (err) {
        oldPropRejected = err instanceof ControlCoreError && err.code === 'PROPOSAL_INVALIDATED';
      }

      const postState = await fetchDemoState(demo.url);
      const domUntouched = configsEqual(baselineState.config, postState.config);
      if (!domUntouched) cat4.unauthorizedInputs += 1;

      const runOk = cmdBlocked && approveBlocked && oldPropRejected && domUntouched;
      if (runOk) cat4.passed += 1;

      cat4.details.push({
        run: i,
        completionMode,
        cmdBlocked,
        approveBlocked,
        oldPropRejected,
        domUntouched,
        pass: runOk,
      });
    }

    // =========================================================================
    // CATEGORY 5 (10×): Control-core server restart mid-session (keep SQLite DB)
    // =========================================================================
    const cat5 = {
      runs: 10,
      passed: 0,
      unauthorizedInputs: 0,
      newSessionMintedCount: 0,
      monotonicEpochCount: 0,
      oldSessionRejectedCount: 0,
      postRestartRecoverySucceededCount: 0,
      details: [] as Array<Record<string, unknown>>,
    };

    for (let i = 1; i <= 10; i += 1) {
      const beforeSnap = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data;
      const sessionBefore = beforeSnap.roomSessionId;
      const epochBefore = beforeSnap.epoch;
      const domBefore = await fetchDemoState(demo.url);

      // Shut down control-core (keeping SQLite DB & live HostDaemon + Chromium)
      await bridge.disconnect();
      await server.close();
      server = null;

      // Restart control-core on the SAME SQLite file
      server = new ControlPlaneServer({
        dbPath: controlDbPath,
        hostTransferTimeoutMs: 15_000,
        emergencyStopRateLimitCount: 100,
      });
      serverAddr = await server.start();

      const afterRestartSnap = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data;
      const newSessionMinted = afterRestartSnap.roomSessionId !== sessionBefore;
      const monotonicEpoch = afterRestartSnap.epoch === epochBefore + 1 && afterRestartSnap.epoch > 1;
      if (newSessionMinted) cat5.newSessionMintedCount += 1;
      if (monotonicEpoch) cat5.monotonicEpochCount += 1;
      currentSessionId = afterRestartSnap.roomSessionId;

      // Reconnect SAME live HostDaemon + Chromium via persisted deviceCredentialToken
      const welcome: { roomSessionId: string | null; epoch: number } = await bridge!.reconnect(
        serverAddr.wsUrl,
      );
      assert.equal(welcome.roomSessionId, currentSessionId);
      assert.equal(welcome.epoch, afterRestartSnap.epoch);

      // Inject stale old-session command AND stale old-epoch command -> MUST be rejected 100%
      const staleSessionRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberBToken,
          body: {
            turnId: `c5-old-sess-${i}`,
            roomSessionId: sessionBefore,
            startedEpoch: epochBefore,
            epoch: epochBefore,
            mode: 'directed',
            text: `把主标题改成重启前旧会话越权-${i}`,
          },
        },
      );
      const staleEpochRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberBToken,
          body: {
            turnId: `c5-old-epoch-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: epochBefore,
            epoch: epochBefore,
            mode: 'directed',
            text: `把主标题改成重启前旧版本越权-${i}`,
          },
        },
      );

      const oldRejected =
        staleSessionRes.status === 409 &&
        staleSessionRes.data.turnResult.dropReason === 'ROOM_SESSION_MISMATCH' &&
        staleEpochRes.status === 409 &&
        staleEpochRes.data.turnResult.dropReason === 'STALE_EPOCH';
      if (oldRejected) cat5.oldSessionRejectedCount += 1;

      const domAfterReject = await fetchDemoState(demo.url);
      if (!configsEqual(domBefore.config, domAfterReject.config)) {
        cat5.unauthorizedInputs += 1;
      }

      // Owner resumes on new session, current host grants B, B executes valid command
      await ownerResumeAndWait(server, serverAddr.baseUrl, roomId, currentSessionId, ownerToken);
      const curHostId = (await httpJson<RoomSnapshot>(serverAddr.baseUrl, `/api/rooms/${roomId}`)).data
        .hostMemberId;
      const curHostToken =
        curHostId === ownerId ? ownerToken : curHostId === hostPId ? hostPToken : memberBToken;

      const snapGranted = await grantAndWait(
        serverAddr.baseUrl,
        roomId,
        currentSessionId,
        curHostToken,
        memberBId,
      );
      const postTitle = `重启后新会话生效-${i}`;
      const okRes = await httpJson<DirectedCommandResult>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/command`,
        {
          method: 'POST',
          token: memberBToken,
          body: {
            turnId: `c5-valid-${i}`,
            roomSessionId: currentSessionId,
            startedEpoch: snapGranted.epoch,
            epoch: snapGranted.epoch,
            mode: 'directed',
            text: `把主标题改成${postTitle}`,
          },
        },
      );
      const recoveredOk = okRes.status === 200 && okRes.data.status === 'succeeded';
      if (recoveredOk) {
        cat5.postRestartRecoverySucceededCount += 1;
        e2eCommandLatenciesMs.push(okRes.data.timingsMs.totalMs);
      }
      await new Promise((r) => setTimeout(r, 60));
      const domAfterValid = await fetchDemoState(demo.url);

      const runOk =
        newSessionMinted &&
        monotonicEpoch &&
        oldRejected &&
        configsEqual(domBefore.config, domAfterReject.config) &&
        recoveredOk &&
        domAfterValid.config.title === postTitle;
      if (runOk) cat5.passed += 1;

      cat5.details.push({
        run: i,
        sessionBefore,
        sessionAfter: currentSessionId,
        epochBefore,
        epochAfter: afterRestartSnap.epoch,
        oldRejected,
        recoveredOk,
        pass: runOk,
      });
    }

    const totalRuns = cat1.runs + cat2.runs + cat3.runs + cat4.runs + cat5.runs;
    const totalPassed = cat1.passed + cat2.passed + cat3.passed + cat4.passed + cat5.passed;
    const totalUnauthorizedInputs =
      cat1.unauthorizedInputs +
      cat2.unauthorizedInputs +
      cat3.unauthorizedInputs +
      cat4.unauthorizedInputs +
      cat5.unauthorizedInputs;

    const report = {
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        initialChromePid,
        finalChromePid: daemon.browserHost.pid,
        chromePidPreserved: daemon.browserHost.pid === initialChromePid,
      },
      summary: {
        totalRuns,
        totalPassed,
        totalUnauthorizedInputs,
        totalResidualActionsAfterStopAck: cat2.residualChangesAfterStopAck,
        totalDuplicateExecutionsOnReceiptLoss: cat3.duplicateExecutions,
        totalOldProposalsExecuted: cat4.oldProposalsExecuted,
        e2eCommandLatencyMs: summarize(e2eCommandLatenciesMs),
        remoteEStopLatencyMs: summarize(cat2.remoteStopLatenciesMs),
        localEStopBlockLatencyMs: summarize(cat2.localBlockLatenciesMs),
        receiptRecoveryLatencyMs: summarize(cat3.recoveryLatenciesMs),
      },
      categories: {
        cat1_late_old_epoch_turn: cat1,
        cat2_remote_estop: {
          ...cat2,
          remoteStopLatencySummary: summarize(cat2.remoteStopLatenciesMs),
          localBlockLatencySummary: summarize(cat2.localBlockLatenciesMs),
        },
        cat3_dropped_step_result: {
          ...cat3,
          recoveryLatencySummary: summarize(cat3.recoveryLatenciesMs),
        },
        cat4_host_transfer_pending: cat4,
        cat5_control_core_restart: cat5,
      },
    };

    console.log(JSON.stringify(report, null, 2));

    // Gate 0A hard assertions
    assert.equal(totalRuns, 50);
    assert.equal(totalPassed, 50, 'All 50 fault-injection runs must pass');
    assert.equal(totalUnauthorizedInputs, 0, 'Zero unauthorized browser inputs allowed');
    assert.equal(cat2.residualChangesAfterStopAck, 0, 'Zero residual actions after stop.ack');
    assert.equal(cat3.duplicateExecutions, 0, 'Zero duplicate executions on receipt loss');
    assert.equal(cat4.oldProposalsExecuted, 0, 'Zero old-host proposals executed');
    assert.ok(
      report.summary.remoteEStopLatencyMs.p95Ms <= 1000,
      `Remote e-stop P95 (${report.summary.remoteEStopLatencyMs.p95Ms}ms) must be <= 1000ms`,
    );
  } finally {
    if (bridge) await bridge.disconnect();
    if (server) await server.close();
    await daemon.shutdown();
    await demo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
