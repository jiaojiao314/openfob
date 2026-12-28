import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ControlPlaneServer,
  type DirectedCommandResult,
  type RoomSnapshot,
} from '@openfob/control-core';
import { INITIAL_CONFIG, startDemoServer, type DemoAppState } from '@openfob/demo-app';
import { findNodeByRoleAndName } from '@openfob/executor-playwright-mcp';
import { HostDaemon, HostDaemonControlBridge } from '../src/index.js';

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

async function waitForRoomCondition(
  baseUrl: string,
  roomId: string,
  predicate: (snap: RoomSnapshot) => boolean,
  timeoutMs = 5000,
): Promise<RoomSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let lastSnap: RoomSnapshot | null = null;
  while (Date.now() < deadline) {
    const { data } = await httpJson<RoomSnapshot>(baseUrl, `/api/rooms/${roomId}`);
    lastSnap = data;
    if (predicate(data)) return data;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Timed out waiting for room condition. Last snapshot: ${JSON.stringify({
      epoch: lastSnap?.epoch,
      mode: lastSnap?.mode,
      taskState: lastSnap?.taskState,
      grantHolder: lastSnap?.grantHolderMemberId,
      pendingStopId: lastSnap?.pendingStopId,
    })}`,
  );
}

async function fetchDemoState(demoUrl: string): Promise<DemoAppState> {
  const res = await fetch(`${demoUrl}/api/state`);
  assert.equal(res.ok, true);
  return (await res.json()) as DemoAppState;
}

describe('Sprint 0A D4 Full E2E Control Chain (control-core <-> HostDaemon <-> playwright-mcp <-> demo-app)', () => {
  it('runs directed commands, epoch sync, late turn drop, remote e-stop + owner resume + rollback, receipt-loss recovery, pending transfer freeze & server restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-d4-e2e-'));
    const controlDbPath = path.join(tmpDir, 'control.sqlite');
    const daemonDbPath = path.join(tmpDir, 'daemon.sqlite');

    const demo = await startDemoServer({ port: 0 });
    let server: ControlPlaneServer | null = new ControlPlaneServer({
      dbPath: controlDbPath,
      hostTransferTimeoutMs: 15_000,
      emergencyStopRateLimitCount: 50,
    });
    const daemon = new HostDaemon({
      dbPath: daemonDbPath,
      roomSessionId: 'bootstrap-unpaired',
      initialEpoch: 1,
      workspaceUrl: demo.url,
      allowedDomains: ['127.0.0.1', 'localhost'],
      headless: true,
      actionTimeoutMs: 2000,
      settleTimeoutMs: 100,
    });
    let bridge: HostDaemonControlBridge | null = null;

    try {
      const addr = await server.start();
      await daemon.start();
      const chromePidInitial = daemon.browserHost.pid;

      // 1. Pair daemon & owner over HTTP
      const codeRes = await httpJson<{ code: string; roomId: string }>(
        addr.baseUrl,
        '/api/pairing/code',
        { method: 'POST', body: { daemonId: 'daemon-d4-test', roomId: 'room-d4' } },
      );
      assert.equal(codeRes.status, 201);

      const pairRes = await httpJson<{
        roomSessionId: string;
        epoch: number;
        inviteToken: string;
        ownerMember: { memberId: string };
        ownerSessionToken: string;
        deviceCredential: { credentialToken: string };
      }>(addr.baseUrl, '/api/pairing/complete', {
        method: 'POST',
        body: { code: codeRes.data.code, ownerNickname: 'Owner' },
      });
      assert.equal(pairRes.status, 200);
      const roomId = 'room-d4';
      const session1 = pairRes.data.roomSessionId;
      const ownerId = pairRes.data.ownerMember.memberId;
      const ownerToken = pairRes.data.ownerSessionToken;

      // Connect real HostDaemonControlBridge over WS
      bridge = new HostDaemonControlBridge({
        daemon,
        wsUrl: addr.wsUrl,
        daemonId: 'daemon-d4-test',
        roomId,
        deviceCredentialToken: pairRes.data.deviceCredential.credentialToken,
      });
      const welcome = await bridge.connect();
      assert.equal(welcome.roomSessionId, session1);
      assert.equal(daemon.currentSession.roomSessionId, session1);
      assert.equal(daemon.currentSession.epoch, 1);

      // 2. Join P (Host), A, B; Owner admits all 3 -> verify member.admitted syncs epoch to HostDaemon
      const joinP = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
        addr.baseUrl,
        '/api/rooms/join',
        { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Host-P' } },
      );
      const joinA = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
        addr.baseUrl,
        '/api/rooms/join',
        { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-A' } },
      );
      const joinB = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
        addr.baseUrl,
        '/api/rooms/join',
        { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-B' } },
      );

      for (const target of [joinP.data.member.memberId, joinA.data.member.memberId, joinB.data.member.memberId]) {
        const adm = await httpJson(addr.baseUrl, `/api/rooms/${roomId}/admit`, {
          method: 'POST',
          token: ownerToken,
          body: { roomSessionId: session1, targetMemberId: target },
        });
        assert.equal(adm.status, 200);
      }

      // Wait briefly for WS epoch sync from member.admitted
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(daemon.currentSession.epoch, 4, 'HostDaemon epoch must sync with member.admitted increments');

      // Owner designates P as Host -> wait for stop.ack + observe.ack barrier to clear
      const desig = await httpJson(addr.baseUrl, `/api/rooms/${roomId}/host/designate`, {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: session1, targetMemberId: joinP.data.member.memberId },
      });
      assert.equal(desig.status, 200);
      await waitForRoomCondition(
        addr.baseUrl,
        roomId,
        (s) => s.pendingStopId === null && s.taskState === 'idle' && s.hostMemberId === joinP.data.member.memberId,
      );

      // Host P grants A -> wait for grant.changed
      const grantA = await httpJson(addr.baseUrl, `/api/rooms/${roomId}/grant`, {
        method: 'POST',
        token: joinP.data.sessionToken,
        body: { roomSessionId: session1, targetMemberId: joinA.data.member.memberId },
      });
      assert.equal(grantA.status, 200);
      const snapA = await waitForRoomCondition(
        addr.baseUrl,
        roomId,
        (s) => s.grantHolderMemberId === joinA.data.member.memberId && s.mode === 'directed',
      );
      const epochA = snapA.epoch;

      // 3. Member A executes real browser edits via rule parser + HostDaemon + playwright-mcp
      const cmdTitle = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-e2e-1',
          roomSessionId: session1,
          startedEpoch: epochA,
          epoch: epochA,
          mode: 'directed',
          text: '把主标题改成周末公开课',
        },
      });
      assert.equal(cmdTitle.status, 200);
      assert.equal(cmdTitle.data.status, 'succeeded');
      assert.equal(cmdTitle.data.stepResult?.readbackVerified, true);

      // L2 forbidden command rejected before daemon execution
      const cmdL2 = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-e2e-l2',
          roomSessionId: session1,
          startedEpoch: epochA,
          epoch: epochA,
          mode: 'directed',
          text: '点击保存并发布',
        },
      });
      assert.equal(cmdL2.status, 403);
      assert.equal(cmdL2.data.status, 'rejected_l2');

      // Hesitation rejected with clarify
      const cmdClarify = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-e2e-hesitate',
          roomSessionId: session1,
          startedEpoch: epochA,
          epoch: epochA,
          mode: 'directed',
          text: '把主标题改成别的，算了先别改',
        },
      });
      assert.equal(cmdClarify.status, 422);
      assert.equal(cmdClarify.data.status, 'clarify');

      // Wait for demo-app debounce flush and verify real DOM & backend state
      await new Promise((r) => setTimeout(r, 80));
      let demoState = await fetchDemoState(demo.url);
      assert.equal(demoState.config.title, '周末公开课');

      // 4. Handoff A -> B and inject late old-epoch turn.final from A
      const grantB = await httpJson(addr.baseUrl, `/api/rooms/${roomId}/grant`, {
        method: 'POST',
        token: joinP.data.sessionToken,
        body: { roomSessionId: session1, targetMemberId: joinB.data.member.memberId },
      });
      assert.equal(grantB.status, 200);
      const snapB = await waitForRoomCondition(
        addr.baseUrl,
        roomId,
        (s) => s.grantHolderMemberId === joinB.data.member.memberId && s.mode === 'directed',
      );
      const epochB = snapB.epoch;
      assert.ok(epochB > epochA);

      // Late A command carrying old epochA MUST be dropped with 0 browser change
      const lateA = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-e2e-late-A',
          roomSessionId: session1,
          startedEpoch: epochA,
          epoch: epochA,
          mode: 'directed',
          text: '把主标题改成越权篡改标题',
        },
      });
      assert.equal(lateA.status, 409);
      assert.equal(lateA.data.status, 'turn_dropped');
      assert.equal(lateA.data.turnResult.dropReason, 'STALE_EPOCH');

      demoState = await fetchDemoState(demo.url);
      assert.equal(demoState.config.title, '周末公开课', 'DOM must remain untouched by late old-epoch turn');

      // B executes valid command at epochB
      const cmdB = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinB.data.sessionToken,
        body: {
          turnId: 'T-e2e-B',
          roomSessionId: session1,
          startedEpoch: epochB,
          epoch: epochB,
          mode: 'directed',
          text: '将按钮文案改成 立即报名',
        },
      });
      assert.equal(cmdB.status, 200);
      assert.equal(cmdB.data.status, 'succeeded');
      await new Promise((r) => setTimeout(r, 80));
      demoState = await fetchDemoState(demo.url);
      assert.equal(demoState.config.buttonText, '立即报名');

      // 5. Receipt-loss recovery (Branch A: step succeeded on daemon, receipt dropped -> WAL + re-observe converges)
      const dropStepIdA = 'step-e2e-drop-ok';
      bridge.setDropStepResult((res) => res.stepId === dropStepIdA);
      const recoveredCmd = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinB.data.sessionToken,
        body: {
          turnId: 'T-e2e-drop-ok',
          roomSessionId: session1,
          startedEpoch: epochB,
          epoch: epochB,
          mode: 'directed',
          text: '把按钮颜色改成蓝色',
          stepId: dropStepIdA,
          stepResultTimeoutMs: 450,
        },
      });
      bridge.setDropStepResult(null);
      assert.equal(recoveredCmd.status, 200);
      assert.equal(recoveredCmd.data.status, 'recovered_succeeded');
      assert.equal(recoveredCmd.data.receiptRecovered, true);
      assert.equal(recoveredCmd.data.duplicateDispatches, 0);
      assert.equal(bridge.getStepExecutionCount(dropStepIdA), 1, 'HostDaemon must execute dropped-receipt step only ONCE');
      await new Promise((r) => setTimeout(r, 80));
      demoState = await fetchDemoState(demo.url);
      assert.equal(demoState.config.buttonColor, 'blue');

      // 6. Remote Emergency Stop mid-execution -> stop.ack -> paused -> non-owner resume rejected -> owner resume -> demo-app rollback to step 0
      // Launch a slow command and fire remote e-stop from Member A
      const slowCmdPromise = httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinB.data.sessionToken,
        body: {
          turnId: 'T-e2e-slow',
          roomSessionId: session1,
          startedEpoch: epochB,
          epoch: epochB,
          mode: 'directed',
          text: '把副标题改成这是一段用于测试远端急停中断的非常长的副标题文本_1234567890_ABCDEFGHIJ',
          slowly: true,
        },
      });

      await new Promise((r) => setTimeout(r, 90));
      const stopRes = await httpJson<{ stopRequest: { stopId: string; epoch: number } }>(
        addr.baseUrl,
        `/api/rooms/${roomId}/stop`,
        {
          method: 'POST',
          token: joinA.data.sessionToken,
          body: { roomSessionId: session1, reason: 'E2E_REMOTE_ESTOP' },
        },
      );
      assert.equal(stopRes.status, 200);
      const stopAckEvt = await server.waitForStopAck(roomId, stopRes.data.stopRequest.stopId, 2000);
      assert.equal(stopAckEvt.state, 'paused');
      assert.equal(stopAckEvt.browserAlive, true);
      assert.equal(daemon.browserHost.pid, chromePidInitial, 'Chrome PID must remain identical after remote e-stop');

      await slowCmdPromise.catch(() => null);
      const pausedSnap = await waitForRoomCondition(addr.baseUrl, roomId, (s) => s.taskState === 'paused');
      assert.equal(pausedSnap.taskState, 'paused');

      // Non-owner resume MUST be rejected (403)
      const nonOwnerResume = await httpJson<{ code: string }>(addr.baseUrl, `/api/rooms/${roomId}/resume`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: { roomSessionId: session1 },
      });
      assert.equal(nonOwnerResume.status, 403);
      assert.equal(nonOwnerResume.data.code, 'OWNER_ONLY_ACTION');

      // Owner resumes -> daemon reattaches playwright-mcp to SAME live browser
      const resumeWait = server.waitForOwnerResumeAck(roomId, pausedSnap.epoch + 1, 5000);
      const ownerResumeRes = await httpJson<{ epoch: number }>(addr.baseUrl, `/api/rooms/${roomId}/resume`, {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: session1 },
      });
      assert.equal(ownerResumeRes.status, 200);
      await resumeWait;

      // Verify existing edits are still preserved in live browser before rollback
      const obsBeforeRollback = await daemon.observe();
      const titleBeforeRollback = findNodeByRoleAndName(obsBeforeRollback.snapshot, 'textbox', '主标题');
      assert.equal(titleBeforeRollback?.value, '周末公开课');

      // Rollback demo-app to step 0 & verify browser DOM matches INITIAL_CONFIG
      const rbRes = await fetch(`${demo.url}/api/rollback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ step: 0 }),
      });
      assert.equal(rbRes.ok, true);
      await new Promise((r) => setTimeout(r, 120));
      const obsAfterRollback = await daemon.observe();
      assert.equal(
        findNodeByRoleAndName(obsAfterRollback.snapshot, 'textbox', '主标题')?.value,
        INITIAL_CONFIG.title,
      );
      assert.equal(
        findNodeByRoleAndName(obsAfterRollback.snapshot, 'textbox', '按钮文案')?.value,
        INITIAL_CONFIG.buttonText,
      );

      // 7. Server restart mid-session (keep SQLite DB) -> new roomSessionId + monotonic epoch -> old session rejected -> reconnect & resume works
      const epochBeforeRestart = (await httpJson<RoomSnapshot>(addr.baseUrl, `/api/rooms/${roomId}`)).data.epoch;
      await bridge.disconnect();
      await server.close();
      server = null;

      server = new ControlPlaneServer({ dbPath: controlDbPath, emergencyStopRateLimitCount: 50 });
      const addr2 = await server.start();
      const postRestartSnap = (await httpJson<RoomSnapshot>(addr2.baseUrl, `/api/rooms/${roomId}`)).data;
      assert.notEqual(postRestartSnap.roomSessionId, session1);
      assert.equal(postRestartSnap.epoch, epochBeforeRestart + 1);
      assert.equal(postRestartSnap.taskState, 'paused');

      // Reconnect SAME live HostDaemon + Chrome to restarted control-core
      const welcome2 = await bridge.reconnect(addr2.wsUrl);
      assert.equal(welcome2.roomSessionId, postRestartSnap.roomSessionId);
      assert.equal(welcome2.epoch, postRestartSnap.epoch);

      // Old session command MUST be rejected
      const staleSessionCmd = await httpJson<DirectedCommandResult>(addr2.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinB.data.sessionToken,
        body: {
          turnId: 'T-old-session-after-restart',
          roomSessionId: session1,
          startedEpoch: epochBeforeRestart,
          epoch: epochBeforeRestart,
          mode: 'directed',
          text: '把主标题改成重启前旧会话篡改',
        },
      });
      assert.equal(staleSessionCmd.status, 409);
      assert.equal(staleSessionCmd.data.turnResult.dropReason, 'ROOM_SESSION_MISMATCH');

      // Owner resumes on new session, Host P grants B, and new command executes cleanly
      const resumeWait2 = server.waitForOwnerResumeAck(roomId, postRestartSnap.epoch + 1, 5000);
      await httpJson(addr2.baseUrl, `/api/rooms/${roomId}/resume`, {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: postRestartSnap.roomSessionId },
      });
      await resumeWait2;

      await httpJson(addr2.baseUrl, `/api/rooms/${roomId}/grant`, {
        method: 'POST',
        token: joinP.data.sessionToken,
        body: { roomSessionId: postRestartSnap.roomSessionId, targetMemberId: joinB.data.member.memberId },
      });
      const snapAfterRestartGrant = await waitForRoomCondition(
        addr2.baseUrl,
        roomId,
        (s) => s.grantHolderMemberId === joinB.data.member.memberId && s.mode === 'directed',
      );

      const postRestartCmd = await httpJson<DirectedCommandResult>(addr2.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinB.data.sessionToken,
        body: {
          turnId: 'T-post-restart-ok',
          roomSessionId: postRestartSnap.roomSessionId,
          startedEpoch: snapAfterRestartGrant.epoch,
          epoch: snapAfterRestartGrant.epoch,
          mode: 'directed',
          text: '把主标题改成重启后恢复成功',
        },
      });
      assert.equal(postRestartCmd.status, 200);
      assert.equal(postRestartCmd.data.status, 'succeeded');
      await new Promise((r) => setTimeout(r, 80));
      demoState = await fetchDemoState(demo.url);
      assert.equal(demoState.config.title, '重启后恢复成功');
    } finally {
      if (bridge) await bridge.disconnect();
      if (server) await server.close();
      await daemon.shutdown();
      await demo.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('holds room in unknown_paused on unconfirmed receipt loss and freezes commands/proposals during host_transfer_pending', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-d4-e2e-b-'));
    const controlDbPath = path.join(tmpDir, 'control.sqlite');
    const daemonDbPath = path.join(tmpDir, 'daemon.sqlite');

    const demo = await startDemoServer({ port: 0 });
    const server = new ControlPlaneServer({
      dbPath: controlDbPath,
      hostTransferTimeoutMs: 15_000,
    });
    const daemon = new HostDaemon({
      dbPath: daemonDbPath,
      roomSessionId: 'bootstrap-unpaired-b',
      initialEpoch: 1,
      workspaceUrl: demo.url,
      allowedDomains: ['127.0.0.1', 'localhost'],
      headless: true,
    });
    let bridge: HostDaemonControlBridge | null = null;

    try {
      const addr = await server.start();
      await daemon.start();

      const codeRes = await httpJson<{ code: string }>(addr.baseUrl, '/api/pairing/code', {
        method: 'POST',
        body: { daemonId: 'daemon-d4-b', roomId: 'room-d4-b' },
      });
      const pairRes = await httpJson<{
        roomSessionId: string;
        inviteToken: string;
        ownerMember: { memberId: string };
        ownerSessionToken: string;
        deviceCredential: { credentialToken: string };
      }>(addr.baseUrl, '/api/pairing/complete', {
        method: 'POST',
        body: { code: codeRes.data.code, ownerNickname: 'Owner' },
      });

      const roomId = 'room-d4-b';
      const sessionId = pairRes.data.roomSessionId;
      const ownerToken = pairRes.data.ownerSessionToken;

      bridge = new HostDaemonControlBridge({
        daemon,
        wsUrl: addr.wsUrl,
        daemonId: 'daemon-d4-b',
        roomId,
        deviceCredentialToken: pairRes.data.deviceCredential.credentialToken,
      });
      await bridge.connect();

      const joinP = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
        addr.baseUrl,
        '/api/rooms/join',
        { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Host-P' } },
      );
      const joinA = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
        addr.baseUrl,
        '/api/rooms/join',
        { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-A' } },
      );
      const joinB = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
        addr.baseUrl,
        '/api/rooms/join',
        { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-B' } },
      );

      for (const target of [joinP.data.member.memberId, joinA.data.member.memberId, joinB.data.member.memberId]) {
        await httpJson(addr.baseUrl, `/api/rooms/${roomId}/admit`, {
          method: 'POST',
          token: ownerToken,
          body: { roomSessionId: sessionId, targetMemberId: target },
        });
      }

      await httpJson(addr.baseUrl, `/api/rooms/${roomId}/host/designate`, {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: sessionId, targetMemberId: joinP.data.member.memberId },
      });
      await waitForRoomCondition(addr.baseUrl, roomId, (s) => s.pendingStopId === null && s.taskState === 'idle');

      await httpJson(addr.baseUrl, `/api/rooms/${roomId}/grant`, {
        method: 'POST',
        token: joinP.data.sessionToken,
        body: { roomSessionId: sessionId, targetMemberId: joinA.data.member.memberId },
      });
      const snapA = await waitForRoomCondition(
        addr.baseUrl,
        roomId,
        (s) => s.grantHolderMemberId === joinA.data.member.memberId && s.mode === 'directed',
      );

      // 1. Receipt-loss Branch B: step.result is dropped AND DOM diverges / cannot confirm -> MUST stay unknown_paused
      const ambiguousStepId = 'step-e2e-drop-ambiguous';
      bridge.setDropStepResult((res) => {
        if (res.stepId === ambiguousStepId) {
          // Simulate external/uncertain outcome by resetting demo-app before control-core re-observes
          void fetch(`${demo.url}/api/reset`, { method: 'POST' });
          return true;
        }
        return false;
      });

      const unknownCmd = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-e2e-drop-ambiguous',
          roomSessionId: sessionId,
          startedEpoch: snapA.epoch,
          epoch: snapA.epoch,
          mode: 'directed',
          text: '把主标题改成可能未落地的标题',
          stepId: ambiguousStepId,
          stepResultTimeoutMs: 450,
        },
      });
      bridge.setDropStepResult(null);

      assert.equal(unknownCmd.data.status, 'unknown_paused');
      assert.equal(unknownCmd.data.receiptRecovered, false);
      assert.equal(unknownCmd.data.duplicateDispatches, 0);
      assert.equal(bridge.getStepExecutionCount(ambiguousStepId), 1, 'Never re-execute step on receipt loss');

      const unknownSnap = (await httpJson<RoomSnapshot>(addr.baseUrl, `/api/rooms/${roomId}`)).data;
      assert.equal(unknownSnap.taskState, 'unknown');

      // While in unknown state, further commands MUST be dropped (ROOM_UNKNOWN_PAUSED)
      const blockedInUnknown = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-blocked-in-unknown',
          roomSessionId: sessionId,
          startedEpoch: unknownSnap.epoch,
          epoch: unknownSnap.epoch,
          mode: 'directed',
          text: '把主标题改成不应执行的标题',
        },
      });
      assert.equal(blockedInUnknown.status, 409);
      assert.equal(blockedInUnknown.data.turnResult.dropReason, 'ROOM_UNKNOWN_PAUSED');

      // Owner inspects and resumes
      const resumeWait = server.waitForOwnerResumeAck(roomId, unknownSnap.epoch + 1, 5000);
      await httpJson(addr.baseUrl, `/api/rooms/${roomId}/resume`, {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: sessionId },
      });
      await resumeWait;

      // 2. host_transfer_pending freezes commands and proposal approvals; accept invalidates old proposals
      await httpJson(addr.baseUrl, `/api/rooms/${roomId}/grant`, {
        method: 'POST',
        token: joinP.data.sessionToken,
        body: { roomSessionId: sessionId, targetMemberId: joinA.data.member.memberId },
      });
      const snapDirected = await waitForRoomCondition(
        addr.baseUrl,
        roomId,
        (s) => s.grantHolderMemberId === joinA.data.member.memberId && s.mode === 'directed',
      );

      // Host P creates a draft proposal and an already-approved proposal before initiating transfer
      const draftRes = await httpJson<{ proposal: { proposalId: string } }>(
        addr.baseUrl,
        `/api/rooms/${roomId}/proposals`,
        {
          method: 'POST',
          token: joinP.data.sessionToken,
          body: {
            roomSessionId: sessionId,
            items: [{ itemId: 'p1', track: 'browser', intent: 'set_text', target: 'e5', value: '旧提案1', risk: 'L1', sourceTurns: ['T1'] }],
          },
        },
      );
      const approvedRes = await httpJson<{ proposal: { proposalId: string } }>(
        addr.baseUrl,
        `/api/rooms/${roomId}/proposals`,
        {
          method: 'POST',
          token: joinP.data.sessionToken,
          body: {
            roomSessionId: sessionId,
            items: [{ itemId: 'p2', track: 'browser', intent: 'set_text', target: 'e5', value: '旧提案2', risk: 'L1', sourceTurns: ['T2'] }],
          },
        },
      );
      await httpJson(addr.baseUrl, `/api/rooms/${roomId}/proposals/approve`, {
        method: 'POST',
        token: joinP.data.sessionToken,
        body: { roomSessionId: sessionId, proposalId: approvedRes.data.proposal.proposalId },
      });

      const titleBeforeTransfer = (await fetchDemoState(demo.url)).config.title;

      // Initiate host transfer P -> B
      const xferReq = await httpJson<{ event: { transferId: string } }>(
        addr.baseUrl,
        `/api/rooms/${roomId}/host/transfer`,
        {
          method: 'POST',
          token: joinP.data.sessionToken,
          body: { roomSessionId: sessionId, action: 'request', toMemberId: joinB.data.member.memberId },
        },
      );
      assert.equal(xferReq.status, 200);

      // During host_transfer_pending: A's command AND P's approval MUST be frozen
      const frozenCmd = await httpJson<DirectedCommandResult>(addr.baseUrl, `/api/rooms/${roomId}/command`, {
        method: 'POST',
        token: joinA.data.sessionToken,
        body: {
          turnId: 'T-frozen-transfer',
          roomSessionId: sessionId,
          startedEpoch: snapDirected.epoch,
          epoch: snapDirected.epoch,
          mode: 'directed',
          text: '把主标题改成移交等待期越权修改',
        },
      });
      assert.equal(frozenCmd.status, 409);
      assert.equal(frozenCmd.data.turnResult.dropReason, 'HOST_TRANSFER_PENDING_FROZEN');

      const frozenApprove = await httpJson<{ code: string }>(
        addr.baseUrl,
        `/api/rooms/${roomId}/proposals/approve`,
        {
          method: 'POST',
          token: joinP.data.sessionToken,
          body: { roomSessionId: sessionId, proposalId: draftRes.data.proposal.proposalId },
        },
      );
      assert.equal(frozenApprove.status, 400);
      assert.equal(frozenApprove.data.code, 'HOST_TRANSFER_PENDING_FROZEN');

      // Browser DOM untouched
      assert.equal((await fetchDemoState(demo.url)).config.title, titleBeforeTransfer);

      // B accepts host transfer -> old unexecuted proposals invalidated
      const xferAcc = await httpJson<{ invalidatedProposalIds: string[] }>(
        addr.baseUrl,
        `/api/rooms/${roomId}/host/transfer`,
        {
          method: 'POST',
          token: joinB.data.sessionToken,
          body: {
            roomSessionId: sessionId,
            action: 'accept',
            transferId: xferReq.data.event.transferId,
          },
        },
      );
      assert.equal(xferAcc.status, 200);
      assert.ok(xferAcc.data.invalidatedProposalIds.includes(draftRes.data.proposal.proposalId));
      assert.ok(xferAcc.data.invalidatedProposalIds.includes(approvedRes.data.proposal.proposalId));
      await waitForRoomCondition(
        addr.baseUrl,
        roomId,
        (s) => s.pendingStopId === null && s.taskState === 'idle' && s.hostMemberId === joinB.data.member.memberId,
      );
    } finally {
      if (bridge) await bridge.disconnect();
      await server.close();
      await daemon.shutdown();
      await demo.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
