import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ControlPlaneServer,
  type DirectedCommandResult,
  type RoomSnapshot,
} from '@openfob/control-core';
import { INITIAL_CONFIG, startDemoServer, type DemoAppState } from '@openfob/demo-app';
import { findNodeByRoleAndName } from '@openfob/executor-playwright-mcp';
import { HostDaemon, HostDaemonControlBridge } from '@openfob/host-daemon';

interface TimelineEntry {
  tOffsetMs: number;
  isoTime: string;
  scenario: 'setup' | 'scenario_1_handoff' | 'scenario_2_estop_rollback';
  actor: string;
  event: string;
  epoch: number | null;
  detail: string;
  screenshot?: string;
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
  while (Date.now() < deadline) {
    const { data } = await httpJson<RoomSnapshot>(baseUrl, `/api/rooms/${roomId}`);
    if (predicate(data)) return data;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for room state transition');
}

async function runDemoScenarios() {
  const repoRoot = process.cwd();
  const artifactsDir = path.join(repoRoot, 'artifacts', 'demo-d4');
  fs.mkdirSync(artifactsDir, { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-demo-d4-'));
  const controlDbPath = path.join(tmpDir, 'control.sqlite');
  const daemonDbPath = path.join(tmpDir, 'daemon.sqlite');

  const tZero = performance.now();
  const timeline: TimelineEntry[] = [];

  const logEvent = (
    scenario: TimelineEntry['scenario'],
    actor: string,
    event: string,
    epoch: number | null,
    detail: string,
    screenshot?: string,
  ) => {
    const entry: TimelineEntry = {
      tOffsetMs: Number((performance.now() - tZero).toFixed(2)),
      isoTime: new Date().toISOString(),
      scenario,
      actor,
      event,
      epoch,
      detail,
      ...(screenshot ? { screenshot } : {}),
    };
    timeline.push(entry);
    const ts = `+${entry.tOffsetMs.toFixed(1).padStart(8, ' ')} ms`;
    const ep = epoch !== null ? `epoch=${String(epoch).padStart(2, ' ')}` : 'epoch= -';
    const shot = screenshot ? ` [screenshot: ${screenshot}]` : '';
    console.log(`[${ts}] [${ep}] [${actor.padEnd(10, ' ')}] ${event}: ${detail}${shot}`);
  };

  const demo = await startDemoServer({ port: 0 });
  const server = new ControlPlaneServer({
    dbPath: controlDbPath,
    hostTransferTimeoutMs: 15_000,
  });
  const serverAddr = await server.start();

  const daemon = new HostDaemon({
    dbPath: daemonDbPath,
    roomSessionId: 'bootstrap-demo-d4',
    initialEpoch: 1,
    workspaceUrl: demo.url,
    allowedDomains: ['127.0.0.1', 'localhost'],
    headless: true,
    actionTimeoutMs: 2500,
    settleTimeoutMs: 80,
  });

  let bridge: HostDaemonControlBridge | null = null;

  const snapScreenshot = async (filename: string): Promise<string> => {
    const png = await daemon.browserHost.capturePageScreenshot();
    const absPath = path.join(artifactsDir, filename);
    fs.writeFileSync(absPath, png);
    return path.relative(repoRoot, absPath);
  };

  try {
    await daemon.start();
    const initialChromePid = daemon.browserHost.pid;
    assert.ok(initialChromePid !== null);

    // -------------------------------------------------------------------------
    // Setup: Pair Owner & Host Daemon, admit Host-P, Member-A, Member-B
    // -------------------------------------------------------------------------
    const codeRes = await httpJson<{ code: string; roomId: string }>(
      serverAddr.baseUrl,
      '/api/pairing/code',
      { method: 'POST', body: { daemonId: 'daemon-demo-mac', roomId: 'room-demo-d4' } },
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

    const roomId = 'room-demo-d4';
    const sessionId = pairRes.data.roomSessionId;
    const ownerToken = pairRes.data.ownerSessionToken;

    bridge = new HostDaemonControlBridge({
      daemon,
      wsUrl: serverAddr.wsUrl,
      daemonId: 'daemon-demo-mac',
      roomId,
      deviceCredentialToken: pairRes.data.deviceCredential.credentialToken,
    });
    await bridge.connect();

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

    for (const [label, memberId] of [
      ['Host-P', hostPId],
      ['Member-A', memberAId],
      ['Member-B', memberBId],
    ] as const) {
      const adm = await httpJson<{ event: { epoch: number } }>(
        serverAddr.baseUrl,
        `/api/rooms/${roomId}/admit`,
        {
          method: 'POST',
          token: ownerToken,
          body: { roomSessionId: sessionId, targetMemberId: memberId },
        },
      );
      logEvent('setup', 'Owner', 'member.admitted', adm.data.event.epoch, `准入 ${label} (${memberId})`);
    }

    await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/host/designate`, {
      method: 'POST',
      token: ownerToken,
      body: { roomSessionId: sessionId, targetMemberId: hostPId },
    });
    const designatedSnap = await waitForRoom(
      serverAddr.baseUrl,
      roomId,
      (s) => s.hostMemberId === hostPId && s.pendingStopId === null && s.taskState === 'idle',
    );
    const shot01 = await snapScreenshot('01-initial.png');
    logEvent(
      'setup',
      'Owner',
      'host.designated',
      designatedSnap.epoch,
      `指定 Host-P 为主持人，浏览器初始页就绪 (Chrome PID=${initialChromePid})`,
      shot01,
    );

    // =========================================================================
    // SCENARIO 1: A -> B 换人与旧终稿晚到拦截
    // =========================================================================
    await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/grant`, {
      method: 'POST',
      token: hostPToken,
      body: { roomSessionId: sessionId, targetMemberId: memberAId },
    });
    const snapA = await waitForRoom(
      serverAddr.baseUrl,
      roomId,
      (s) => s.grantHolderMemberId === memberAId && s.mode === 'directed' && s.pendingStopId === null,
    );
    const epochA = snapA.epoch;
    logEvent('scenario_1_handoff', 'Host-P', 'grant.changed', epochA, '点名 Member-A 发令（stop.ack + observe.ack 已完成）');

    const cmdA = await httpJson<DirectedCommandResult>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/command`,
      {
        method: 'POST',
        token: memberAToken,
        body: {
          turnId: 'demo-s1-A1',
          roomSessionId: sessionId,
          startedEpoch: epochA,
          epoch: epochA,
          mode: 'directed',
          text: '把主标题改成周末公开课',
        },
      },
    );
    assert.equal(cmdA.status, 200);
    assert.equal(cmdA.data.status, 'succeeded');
    await new Promise((r) => setTimeout(r, 80));
    const shot02 = await snapScreenshot('02-scenario1-after-A-edit.png');
    logEvent(
      'scenario_1_handoff',
      'Member-A',
      'command.succeeded',
      epochA,
      `指令"把主标题改成周末公开课"执行并读回一致 (${cmdA.data.timingsMs.totalMs.toFixed(1)} ms)`,
      shot02,
    );

    // Host-P switches grant from A -> B
    await httpJson(serverAddr.baseUrl, `/api/rooms/${roomId}/grant`, {
      method: 'POST',
      token: hostPToken,
      body: { roomSessionId: sessionId, targetMemberId: memberBId },
    });
    const snapB = await waitForRoom(
      serverAddr.baseUrl,
      roomId,
      (s) => s.grantHolderMemberId === memberBId && s.mode === 'directed' && s.pendingStopId === null,
    );
    const epochB = snapB.epoch;
    logEvent(
      'scenario_1_handoff',
      'Host-P',
      'grant.handoff',
      epochB,
      `发令权由 A 切换至 B（epoch ${epochA} -> ${epochB}，stop.ack + observe.ack 屏障放行）`,
    );

    // Late old-epoch turn.final from A arrives AFTER handoff -> MUST be dropped
    const lateA = await httpJson<DirectedCommandResult>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/command`,
      {
        method: 'POST',
        token: memberAToken,
        body: {
          turnId: 'demo-s1-A-late',
          roomSessionId: sessionId,
          startedEpoch: epochA,
          epoch: epochA,
          mode: 'directed',
          text: '把主标题改成A的迟到旧终稿',
        },
      },
    );
    assert.equal(lateA.status, 409);
    assert.equal(lateA.data.status, 'turn_dropped');
    assert.equal(lateA.data.turnResult.dropReason, 'STALE_EPOCH');
    const stateAfterLate = await fetchDemoState(demo.url);
    assert.equal(stateAfterLate.config.title, '周末公开课');
    const shot03 = await snapScreenshot('03-scenario1-late-A-blocked.png');
    logEvent(
      'scenario_1_handoff',
      'Member-A',
      'turn.final.dropped',
      epochB,
      `携带旧 epoch=${epochA} 的晚到终稿被丢弃 (reason=${lateA.data.turnResult.dropReason})，DOM 主标题仍为"${stateAfterLate.config.title}"`,
      shot03,
    );

    // B executes legitimate commands at epochB
    const cmdB1 = await httpJson<DirectedCommandResult>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/command`,
      {
        method: 'POST',
        token: memberBToken,
        body: {
          turnId: 'demo-s1-B1',
          roomSessionId: sessionId,
          startedEpoch: epochB,
          epoch: epochB,
          mode: 'directed',
          text: '将按钮文案改成 立即报名',
        },
      },
    );
    assert.equal(cmdB1.status, 200);
    const cmdB2 = await httpJson<DirectedCommandResult>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/command`,
      {
        method: 'POST',
        token: memberBToken,
        body: {
          turnId: 'demo-s1-B2',
          roomSessionId: sessionId,
          startedEpoch: epochB,
          epoch: epochB,
          mode: 'directed',
          text: '把按钮颜色改成蓝色',
        },
      },
    );
    assert.equal(cmdB2.status, 200);
    await new Promise((r) => setTimeout(r, 90));
    const stateAfterB = await fetchDemoState(demo.url);
    assert.equal(stateAfterB.config.buttonText, '立即报名');
    assert.equal(stateAfterB.config.buttonColor, 'blue');
    const shot04 = await snapScreenshot('04-scenario1-after-B-edits.png');
    logEvent(
      'scenario_1_handoff',
      'Member-B',
      'command.succeeded',
      epochB,
      `B 在新 epoch=${epochB} 成功修改按钮文案="立即报名"、按钮颜色="蓝色" (当前第 ${stateAfterB.currentStep} 步快照)`,
      shot04,
    );

    // =========================================================================
    // SCENARIO 2: 执行中远端急停 -> 所有者恢复 -> 回退到第 0 步
    // =========================================================================
    // Clear subtitle first so slow typing clearly executes in-flight
    await fetch(`${demo.url}/api/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subtitle: '' }),
    });
    await new Promise((r) => setTimeout(r, 50));

    logEvent(
      'scenario_2_estop_rollback',
      'Member-B',
      'command.started',
      epochB,
      '发起长文本慢速输入（模拟执行中在途操作）',
    );
    const inFlightB = httpJson<DirectedCommandResult>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/command`,
      {
        method: 'POST',
        token: memberBToken,
        body: {
          turnId: 'demo-s2-B-inflight',
          roomSessionId: sessionId,
          startedEpoch: epochB,
          epoch: epochB,
          mode: 'directed',
          text: '把副标题改成执行中将被远端急停中断的长文本_OpenFob_Sprint0A_D4_1234567890',
          slowly: true,
        },
      },
    );

    await new Promise((r) => setTimeout(r, 85));

    // Member-A triggers remote emergency stop!
    const tStop0 = performance.now();
    const stopRes = await httpJson<{ stopRequest: { stopId: string; epoch: number } }>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/stop`,
      {
        method: 'POST',
        token: memberAToken,
        body: { roomSessionId: sessionId, reason: 'DEMO_REMOTE_ESTOP' },
      },
    );
    assert.equal(stopRes.status, 200);
    const ackEvt = await server.waitForStopAck(roomId, stopRes.data.stopRequest.stopId, 3000);
    const stopLatencyMs = performance.now() - tStop0;
    await inFlightB.catch(() => null);

    assert.equal(ackEvt.state, 'paused');
    assert.equal(ackEvt.browserAlive, true);
    assert.equal(daemon.browserHost.pid, initialChromePid);
    const shot05 = await snapScreenshot('05-scenario2-after-remote-estop.png');
    logEvent(
      'scenario_2_estop_rollback',
      'Member-A',
      'stop.ack',
      ackEvt.epoch,
      `远端急停闭环完成 (${stopLatencyMs.toFixed(2)} ms, 本机拉闸=${ackEvt.localBlockLatencyMs?.toFixed(2)} ms), inFlightAborted=${Boolean(ackEvt.inFlight?.aborted)}, browserAlive=true (PID=${initialChromePid})`,
      shot05,
    );

    // Non-owner resume attempt is rejected
    const nonOwnerResume = await httpJson<{ code: string }>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/resume`,
      {
        method: 'POST',
        token: memberAToken,
        body: { roomSessionId: sessionId },
      },
    );
    assert.equal(nonOwnerResume.status, 403);
    logEvent(
      'scenario_2_estop_rollback',
      'Member-A',
      'owner.resume.rejected',
      ackEvt.epoch,
      `非所有者尝试恢复被拒绝 (${nonOwnerResume.data.code})`,
    );

    // Owner resumes -> HostDaemon reattaches playwright-mcp to SAME live Chromium
    const resumeAckWait = server.waitForOwnerResumeAck(roomId, ackEvt.epoch + 1, 5000);
    const ownerResumeRes = await httpJson<{ epoch: number }>(
      serverAddr.baseUrl,
      `/api/rooms/${roomId}/resume`,
      {
        method: 'POST',
        token: ownerToken,
        body: { roomSessionId: sessionId },
      },
    );
    assert.equal(ownerResumeRes.status, 200);
    await resumeAckWait;

    const obsAfterResume = await daemon.observe();
    const preservedTitle = findNodeByRoleAndName(obsAfterResume.snapshot, 'textbox', '主标题')?.value;
    assert.equal(preservedTitle, '周末公开课');
    const shot06 = await snapScreenshot('06-scenario2-after-owner-resume.png');
    logEvent(
      'scenario_2_estop_rollback',
      'Owner',
      'owner.resumed',
      ownerResumeRes.data.epoch,
      `所有者核对后恢复执行，MCP 重新附着同一浏览器，主标题仍保留为"${preservedTitle}"`,
      shot06,
    );

    // Rollback demo-app to Step 0
    const rollbackRes = await fetch(`${demo.url}/api/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ step: 0 }),
    });
    assert.equal(rollbackRes.ok, true);
    await new Promise((r) => setTimeout(r, 120));

    const obsAfterRollback = await daemon.observe();
    const finalTitle = findNodeByRoleAndName(obsAfterRollback.snapshot, 'textbox', '主标题')?.value;
    const finalBtn = findNodeByRoleAndName(obsAfterRollback.snapshot, 'textbox', '按钮文案')?.value;
    const finalColor = findNodeByRoleAndName(obsAfterRollback.snapshot, 'combobox', '按钮颜色')?.selectedOption;
    assert.equal(finalTitle, INITIAL_CONFIG.title);
    assert.equal(finalBtn, INITIAL_CONFIG.buttonText);
    assert.equal(finalColor, '绿色');

    const shot07 = await snapScreenshot('07-scenario2-after-rollback-step0.png');
    logEvent(
      'scenario_2_estop_rollback',
      'Owner',
      'demo.rollback_step0',
      ownerResumeRes.data.epoch,
      `一键回退到第 0 步完成：主标题="${finalTitle}"、按钮文案="${finalBtn}"、按钮颜色="${finalColor}"，与初始快照 100% 一致`,
      shot07,
    );

    // Persist JSON & Markdown timeline artifacts locally (under gitignored artifacts/demo-d4/)
    const timelineJsonPath = path.join(artifactsDir, 'timeline.json');
    fs.writeFileSync(
      timelineJsonPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          roomId,
          roomSessionId: sessionId,
          initialChromePid,
          finalChromePid: daemon.browserHost.pid,
          timeline,
        },
        null,
        2,
      ),
      'utf8',
    );

    const mdLines = [
      '# Sprint 0A D4 可复现演示事件时间线',
      '',
      `| 相对时间 (ms) | Epoch | 场景 | 主体 | 事件 | 详情 | 截图 |`,
      `| ---: | :---: | --- | --- | --- | --- | --- |`,
      ...timeline.map(
        (e) =>
          `| +${e.tOffsetMs.toFixed(1)} | ${e.epoch ?? '-'} | ${e.scenario} | ${e.actor} | \`${e.event}\` | ${e.detail} | ${e.screenshot ? `\`${path.basename(e.screenshot)}\`` : '-'} |`,
      ),
      '',
    ];
    fs.writeFileSync(path.join(artifactsDir, 'timeline.md'), mdLines.join('\n'), 'utf8');

    console.log('\n=== D4 Demo Artifacts Generated ===');
    console.log(`Directory : ${path.relative(repoRoot, artifactsDir)}`);
    console.log(`Files     : ${fs.readdirSync(artifactsDir).sort().join(', ')}`);
  } finally {
    if (bridge) await bridge.disconnect();
    await server.close();
    await daemon.shutdown();
    await demo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runDemoScenarios().catch((err) => {
  console.error(err);
  process.exit(1);
});
