import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  ControlCoreEngine,
  ControlCoreError,
  ControlPlaneServer,
  HostDaemonControlClient,
} from '../src/index.js';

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

test('Grant handoff stop.ack + re-observe barrier: B blocked before ack, late old-epoch turn.final 100% dropped', () => {
  const engine = new ControlCoreEngine({ dbPath: ':memory:' });
  try {
    const code = engine.requestPairingCode({ daemonId: 'daemon-bar', roomId: 'room-bar' });
    const paired = engine.completePairing({ code: code.code, ownerNickname: 'Owner' });
    const memA = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'A' });
    const memB = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'B' });

    engine.admitMember({
      roomId: 'room-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: memA.member.memberId,
    });
    engine.admitMember({
      roomId: 'room-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: memB.member.memberId,
    });

    // Grant A and clear barrier
    const gA = engine.grantCommand({
      roomId: 'room-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: memA.member.memberId,
    });
    engine.handleStopAck('room-bar', {
      roomSessionId: paired.roomSessionId,
      stopId: gA.stopRequest.stopId,
      epoch: gA.epoch,
      by: 'host-daemon',
      lastStep: null,
      inFlight: null,
      state: 'paused',
    });
    engine.handleObserveAck('room-bar', {
      roomSessionId: paired.roomSessionId,
      stopId: gA.stopRequest.stopId,
      epoch: gA.epoch,
      frameId: 1,
    });

    const epochA = engine.getRoomSnapshot('room-bar').epoch;
    const turnAOk = engine.submitTurnFinal('room-bar', {
      turnId: 'T1',
      roomSessionId: paired.roomSessionId,
      trackSid: 'kb-a',
      sender: memA.member.memberId,
      startedEpoch: epochA,
      epoch: epochA,
      mode: 'directed',
      text: '把主标题改成周末公开课',
    });
    assert.equal(turnAOk.accepted, true);

    // Hand off from A to B -> epoch bumps to epochA + 1, barrier active!
    const gB = engine.grantCommand({
      roomId: 'room-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: memB.member.memberId,
    });
    const epochB = gB.epoch;
    assert.equal(epochB, epochA + 1);
    assert.equal(gB.snapshot.grantHolderMemberId, null);
    assert.equal(gB.snapshot.pendingGrantHolderMemberId, memB.member.memberId);

    // 1. Late turn.final from A carrying old epoch -> 100% dropped (STALE_EPOCH)
    for (let k = 0; k < 5; k += 1) {
      const lateA = engine.submitTurnFinal('room-bar', {
        turnId: `T-late-A-${k}`,
        roomSessionId: paired.roomSessionId,
        trackSid: 'kb-a',
        sender: memA.member.memberId,
        startedEpoch: epochA,
        epoch: epochA,
        mode: 'directed',
        text: '迟到终稿',
      });
      assert.equal(lateA.accepted, false);
      assert.equal(lateA.dropReason, 'STALE_EPOCH');
    }

    // 2. Eager turn.final from B BEFORE stop.ack -> blocked (STOP_ACK_BARRIER_ACTIVE)
    const eagerB1 = engine.submitTurnFinal('room-bar', {
      turnId: 'T-eager-B-1',
      roomSessionId: paired.roomSessionId,
      trackSid: 'kb-b',
      sender: memB.member.memberId,
      startedEpoch: epochB,
      epoch: epochB,
      mode: 'directed',
      text: '提前发令',
    });
    assert.equal(eagerB1.accepted, false);
    assert.equal(eagerB1.dropReason, 'STOP_ACK_BARRIER_ACTIVE');

    // 3. After stop.ack, BEFORE observe.ack -> B STILL blocked!
    const ackRes = engine.handleStopAck('room-bar', {
      roomSessionId: paired.roomSessionId,
      stopId: gB.stopRequest.stopId,
      epoch: epochB,
      by: 'host-daemon',
      lastStep: null,
      inFlight: null,
      state: 'paused',
    });
    assert.ok(ackRes.observeRequest);
    assert.equal(ackRes.snapshot.grantHolderMemberId, null);

    const eagerB2 = engine.submitTurnFinal('room-bar', {
      turnId: 'T-eager-B-2',
      roomSessionId: paired.roomSessionId,
      trackSid: 'kb-b',
      sender: memB.member.memberId,
      startedEpoch: epochB,
      epoch: epochB,
      mode: 'directed',
      text: '未重观察前发令',
    });
    assert.equal(eagerB2.accepted, false);
    assert.equal(eagerB2.dropReason, 'STOP_ACK_BARRIER_ACTIVE');

    // 4. After observe.ack -> grant.changed emitted and B can command!
    const obsRes = engine.handleObserveAck('room-bar', {
      roomSessionId: paired.roomSessionId,
      stopId: gB.stopRequest.stopId,
      epoch: epochB,
      frameId: 2,
    });
    assert.equal(obsRes.grantChanged?.holder, memB.member.memberId);
    assert.equal(obsRes.grantChanged?.epoch, epochB);

    // Turn spanning across epochs (startedEpoch != epoch) is dropped
    const spanTurn = engine.submitTurnFinal('room-bar', {
      turnId: 'T-span-B',
      roomSessionId: paired.roomSessionId,
      trackSid: 'kb-b',
      sender: memB.member.memberId,
      startedEpoch: epochA,
      epoch: epochB,
      mode: 'directed',
      text: '跨版本发令',
    });
    assert.equal(spanTurn.accepted, false);
    assert.equal(spanTurn.dropReason, 'EPOCH_SPAN_MISMATCH');

    // Valid B turn.final accepted
    const validB = engine.submitTurnFinal('room-bar', {
      turnId: 'T-valid-B',
      roomSessionId: paired.roomSessionId,
      trackSid: 'kb-b',
      sender: memB.member.memberId,
      startedEpoch: epochB,
      epoch: epochB,
      mode: 'directed',
      text: '把按钮文案改成立即报名',
    });
    assert.equal(validB.accepted, true);
  } finally {
    engine.close();
  }
});

test('Task state machine: all 8 states, pending_commit 2s cancel window, emergency stop rate limit & owner offline pause', async () => {
  const engine = new ControlCoreEngine({
    dbPath: ':memory:',
    pendingCommitWindowMs: 50,
    emergencyStopRateLimitCount: 2,
    emergencyStopRateLimitWindowMs: 5000,
  });

  try {
    const code = engine.requestPairingCode({ daemonId: 'daemon-sm', roomId: 'room-sm' });
    const paired = engine.completePairing({ code: code.code, ownerNickname: 'Owner' });
    const guest = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'Guest' });
    engine.admitMember({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: guest.member.memberId,
    });

    // idle -> discussing (drafting) -> awaiting_approval
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'idle');
    engine.setRoomMode({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      mode: 'discussing',
    });
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'drafting');

    engine.createProposal({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      items: [{ itemId: 'i1', track: 'browser', intent: 'set_text', target: 'e1', value: 'v', risk: 'L1', sourceTurns: ['T1'] }],
    });
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'awaiting_approval');

    // pending_commit cancel by participant
    let committed = false;
    engine.beginPendingCommit({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      turnId: 'T-pc-1',
      onCommit: () => {
        committed = true;
      },
    });
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'pending_commit');
    engine.cancelPendingCommit({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: guest.member.memberId,
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(committed, false);
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'idle');

    // pending_commit auto-commit -> executing -> unknown
    engine.beginPendingCommit({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      turnId: 'T-pc-2',
      onCommit: () => {
        committed = true;
      },
    });
    await new Promise((r) => setTimeout(r, 75));
    assert.equal(committed, true);
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'executing');

    engine.markTaskOutcome({ roomId: 'room-sm', roomSessionId: paired.roomSessionId, status: 'unknown' });
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'unknown');

    // Emergency stop by guest (stopping -> paused), non-owner cannot resume, rate-limited after 2 hits
    const es1 = engine.triggerEmergencyStop({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: guest.member.memberId,
    });
    assert.equal(es1.snapshot.taskState, 'stopping');
    engine.handleStopAck('room-sm', {
      roomSessionId: paired.roomSessionId,
      stopId: es1.stopRequest.stopId,
      epoch: es1.snapshot.epoch,
      by: 'host-daemon',
      lastStep: null,
      inFlight: null,
      state: 'paused',
    });
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'paused');

    assert.throws(
      () =>
        engine.ownerResume({
          roomId: 'room-sm',
          roomSessionId: paired.roomSessionId,
          actorMemberId: guest.member.memberId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'OWNER_ONLY_ACTION',
    );
    engine.ownerResume({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
    });

    const es2 = engine.triggerEmergencyStop({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: guest.member.memberId,
    });
    engine.handleStopAck('room-sm', {
      roomSessionId: paired.roomSessionId,
      stopId: es2.stopRequest.stopId,
      epoch: es2.snapshot.epoch,
      by: 'host-daemon',
      lastStep: null,
      inFlight: null,
      state: 'paused',
    });
    engine.ownerResume({
      roomId: 'room-sm',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
    });

    // 3rd emergency stop by guest within window is rate-limited
    assert.throws(
      () =>
        engine.triggerEmergencyStop({
          roomId: 'room-sm',
          roomSessionId: paired.roomSessionId,
          actorMemberId: guest.member.memberId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'EMERGENCY_STOP_RATE_LIMITED',
    );

    // Owner offline immediately pauses the entire room
    engine.handleMemberDisconnect('room-sm', paired.ownerMember.memberId);
    assert.equal(engine.getRoomSnapshot('room-sm').taskState, 'paused');
  } finally {
    engine.close();
  }
});

test('Server restart persistence, old roomSessionId rejection, WS reconnect block & 3s heartbeat auto-stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-d3-test-'));
  const dbPath = path.join(tmpDir, 'control-core.sqlite');

  let server1: ControlPlaneServer | null = null;
  let server2: ControlPlaneServer | null = null;
  let daemon1: HostDaemonControlClient | null = null;
  let daemon2: HostDaemonControlClient | null = null;

  try {
    // --- Boot Server #1 ---
    server1 = new ControlPlaneServer({
      dbPath,
      daemonHeartbeatTimeoutMs: 350,
    });
    const addr1 = await server1.start();

    // 1. Pairing over HTTP
    const codeRes = await httpJson<{ code: string; roomId: string }>(addr1.baseUrl, '/api/pairing/code', {
      method: 'POST',
      body: { daemonId: 'daemon-persist-1', roomId: 'room-persist' },
    });
    assert.equal(codeRes.status, 201);

    const pairRes = await httpJson<{
      roomSessionId: string;
      epoch: number;
      inviteToken: string;
      ownerMember: { memberId: string };
      ownerSessionToken: string;
      deviceCredential: { credentialToken: string };
    }>(addr1.baseUrl, '/api/pairing/complete', {
      method: 'POST',
      body: { code: codeRes.data.code, ownerNickname: 'Owner' },
    });
    assert.equal(pairRes.status, 200);
    const session1 = pairRes.data.roomSessionId;
    const ownerToken = pairRes.data.ownerSessionToken;
    const deviceToken = pairRes.data.deviceCredential.credentialToken;

    // 2. Host Daemon connects outbound via authenticated WS (100ms heartbeat / 350ms local watchdog)
    let localAutoStopTriggered = false;
    let localAutoStopInfo: { roomSessionId: string | null; localEpoch: number; missedMs: number; reason: string } | null = null;

    daemon1 = new HostDaemonControlClient({
      wsUrl: addr1.wsUrl,
      daemonId: 'daemon-persist-1',
      roomId: 'room-persist',
      deviceCredentialToken: deviceToken,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 350,
      onLocalAutoStop: (info) => {
        localAutoStopTriggered = true;
        localAutoStopInfo = info;
      },
    });
    const welcome1 = await daemon1.connect();
    assert.equal(welcome1.roomSessionId, session1);

    // 3. Join & admit member A + grant over real HTTP + WS daemon auto stop.ack/observe.ack
    const joinA = await httpJson<{ member: { memberId: string }; sessionToken: string }>(
      addr1.baseUrl,
      '/api/rooms/join',
      { method: 'POST', body: { inviteToken: pairRes.data.inviteToken, nickname: 'Member-A' } },
    );
    const memAId = joinA.data.member.memberId;
    const memAToken = joinA.data.sessionToken;

    await httpJson(addr1.baseUrl, '/api/rooms/room-persist/admit', {
      method: 'POST',
      token: ownerToken,
      body: { roomSessionId: session1, targetMemberId: memAId },
    });

    const grantRes = await httpJson<{ epoch: number }>(addr1.baseUrl, '/api/rooms/room-persist/grant', {
      method: 'POST',
      token: ownerToken,
      body: { roomSessionId: session1, targetMemberId: memAId },
    });
    assert.equal(grantRes.status, 200);

    // Wait briefly for daemon WS stop.ack + observe.ack roundtrip
    await new Promise((r) => setTimeout(r, 80));

    const snapBefore = (await httpJson<{ epoch: number; grantHolderMemberId: string }>(
      addr1.baseUrl,
      '/api/rooms/room-persist',
    )).data;
    assert.equal(snapBefore.grantHolderMemberId, memAId);

    // Verify sender impersonation blocked on HTTP /turn/final
    const spoofRes = await httpJson<{ code: string }>(addr1.baseUrl, '/api/rooms/room-persist/turn/final', {
      method: 'POST',
      token: ownerToken,
      body: {
        turnId: 'T-spoof',
        roomSessionId: session1,
        sender: memAId,
        startedEpoch: snapBefore.epoch,
        epoch: snapBefore.epoch,
        mode: 'directed',
        text: '冒充 A 发令',
      },
    });
    assert.equal(spoofRes.status, 400);
    assert.equal(spoofRes.data.code, 'SENDER_IMPERSONATION_BLOCKED');

    // Legitimate A turn.final succeeds
    const turnOk = await httpJson<{ accepted: boolean }>(addr1.baseUrl, '/api/rooms/room-persist/turn/final', {
      method: 'POST',
      token: memAToken,
      body: {
        turnId: 'T-ok-1',
        roomSessionId: session1,
        startedEpoch: snapBefore.epoch,
        epoch: snapBefore.epoch,
        mode: 'directed',
        text: '把标题改成新标题',
      },
    });
    assert.equal(turnOk.status, 200);
    assert.equal(turnOk.data.accepted, true);

    // 4. Test 3s-protocol heartbeat loss -> Host Daemon local auto-revoke + stop AND server pause
    server1.setDropHeartbeatAcks(true);
    await new Promise((r) => setTimeout(r, 480));

    assert.equal(localAutoStopTriggered, true, 'Host Daemon must locally auto-revoke and stop on heartbeat loss');
    assert.equal(daemon1.state.authorizationRevoked, true);
    assert.equal(daemon1.state.localGateState, 'paused');
    assert.ok(localAutoStopInfo && (localAutoStopInfo as { missedMs: number }).missedMs >= 300);

    const snapAfterHbLoss = (await httpJson<{ daemonConnected: boolean; taskState: string; epoch: number }>(
      addr1.baseUrl,
      '/api/rooms/room-persist',
    )).data;
    assert.equal(snapAfterHbLoss.daemonConnected, false);
    assert.equal(snapAfterHbLoss.taskState, 'paused');
    const epochBeforeRestart = snapAfterHbLoss.epoch;

    // 5. Shut down Server #1 and restart Server #2 on the SAME SQLite file
    await daemon1.close();
    daemon1 = null;
    await server1.close();
    server1 = null;

    server2 = new ControlPlaneServer({ dbPath });
    const addr2 = await server2.start();

    const snapAfterRestart = (await httpJson<{
      roomSessionId: string;
      epoch: number;
      taskState: string;
      grantHolderMemberId: string | null;
    }>(addr2.baseUrl, '/api/rooms/room-persist')).data;

    assert.notEqual(snapAfterRestart.roomSessionId, session1, 'Restart must mint a new roomSessionId');
    assert.equal(
      snapAfterRestart.epoch,
      epochBeforeRestart + 1,
      'Epoch must persist and monotonically advance across restart (never reset to 1)',
    );
    assert.equal(snapAfterRestart.taskState, 'paused');
    assert.equal(snapAfterRestart.grantHolderMemberId, null);

    // Old roomSessionId messages MUST be rejected/dropped after restart
    const oldSessionTurn = await httpJson<{ accepted: boolean; dropReason: string }>(
      addr2.baseUrl,
      '/api/rooms/room-persist/turn/final',
      {
        method: 'POST',
        token: memAToken,
        body: {
          turnId: 'T-old-session',
          roomSessionId: session1,
          startedEpoch: epochBeforeRestart,
          epoch: epochBeforeRestart,
          mode: 'directed',
          text: '旧会话晚到指令',
        },
      },
    );
    assert.equal(oldSessionTurn.status, 409);
    assert.equal(oldSessionTurn.data.accepted, false);
    assert.equal(oldSessionTurn.data.dropReason, 'ROOM_SESSION_MISMATCH');

    // Host Daemon reconnects with persisted long-lived deviceCredential -> learns new (roomSessionId, epoch)
    daemon2 = new HostDaemonControlClient({
      wsUrl: addr2.wsUrl,
      daemonId: 'daemon-persist-1',
      deviceCredentialToken: deviceToken,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 3000,
    });
    const welcome2 = await daemon2.connect();
    assert.equal(welcome2.roomSessionId, snapAfterRestart.roomSessionId);
    assert.equal(welcome2.epoch, snapAfterRestart.epoch);

    // Remove Member A -> WS reconnect with old token MUST be rejected with close code 4003
    await httpJson(addr2.baseUrl, '/api/rooms/room-persist/remove', {
      method: 'POST',
      token: ownerToken,
      body: { roomSessionId: snapAfterRestart.roomSessionId, targetMemberId: memAId },
    });

    const wsCloseCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${addr2.wsUrl}?role=member&token=${encodeURIComponent(memAToken)}`);
      ws.once('close', (code) => resolve(code));
    });
    assert.equal(wsCloseCode, 4003, 'Removed member WS reconnect with old token must be rejected');
  } finally {
    if (daemon1) await daemon1.close();
    if (daemon2) await daemon2.close();
    if (server1) await server1.close();
    if (server2) await server2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Live WS stop.ack barrier: Host Daemon delays stop.ack, B blocked over WS until stop.ack + observe.ack', async () => {
  const server = new ControlPlaneServer({ dbPath: ':memory:' });
  let daemon: HostDaemonControlClient | null = null;
  let wsB: WebSocket | null = null;

  try {
    const addr = await server.start();
    const code = server.engine.requestPairingCode({ daemonId: 'daemon-ws-bar', roomId: 'room-ws-bar' });
    const paired = server.engine.completePairing({ code: code.code, ownerNickname: 'Owner' });

    const joinA = server.engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'A' });
    const joinB = server.engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'B' });
    server.engine.admitMember({
      roomId: 'room-ws-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: joinA.member.memberId,
    });
    server.engine.admitMember({
      roomId: 'room-ws-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: joinB.member.memberId,
    });

    daemon = new HostDaemonControlClient({
      wsUrl: addr.wsUrl,
      daemonId: 'daemon-ws-bar',
      roomId: 'room-ws-bar',
      deviceCredentialToken: paired.deviceCredential.credentialToken,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 3000,
    });
    daemon.setAutoAck({ stop: false, observe: false });
    await daemon.connect();

    // Connect Member B over live WebSocket to observe grant.changed push & submit keyboard turn.final
    const receivedByB: Array<Record<string, unknown>> = [];
    wsB = new WebSocket(`${addr.wsUrl}?role=member&token=${encodeURIComponent(joinB.sessionToken)}`);
    await new Promise<void>((resolve, reject) => {
      wsB!.once('error', reject);
      wsB!.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        receivedByB.push(msg);
        if (msg.type === 'room.state') resolve();
      });
    });

    const stopReqPromise = new Promise<{ stopId: string; epoch: number }>((resolve) => {
      daemon!.once('stop.request', (req: { stopId: string; epoch: number }) => resolve(req));
    });

    // Owner grants B -> Host Daemon receives stop.request but withholds stop.ack
    server.engine.grantCommand({
      roomId: 'room-ws-bar',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: joinB.member.memberId,
    });

    const stopReq = await stopReqPromise;
    assert.equal(
      receivedByB.some((m) => m.type === 'grant.changed'),
      false,
      'B must NOT receive grant.changed before stop.ack',
    );

    // B attempts turn.final over WS while stop.ack is withheld -> MUST be dropped
    wsB.send(
      JSON.stringify({
        type: 'turn.final',
        turnId: 'ws-turn-early',
        roomSessionId: paired.roomSessionId,
        startedEpoch: stopReq.epoch,
        epoch: stopReq.epoch,
        mode: 'directed',
        text: '提前发令应被阻断',
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    const earlyRes = receivedByB.find(
      (m) =>
        m.type === 'turn.final.result' &&
        (m.result as { turnId?: string })?.turnId === 'ws-turn-early',
    ) as { result?: { accepted: boolean; dropReason?: string } } | undefined;
    assert.equal(earlyRes?.result?.accepted, false);
    assert.equal(earlyRes?.result?.dropReason, 'STOP_ACK_BARRIER_ACTIVE');

    // Now Host Daemon sends stop.ack -> receives observe.request -> sends observe.ack
    const obsReqPromise = new Promise<{ stopId: string; epoch: number }>((resolve) => {
      daemon!.once('observe.request', (req: { stopId: string; epoch: number }) => resolve(req));
    });
    daemon.sendStopAck({
      roomSessionId: paired.roomSessionId,
      stopId: stopReq.stopId,
      epoch: stopReq.epoch,
      by: 'host-daemon',
      lastStep: null,
      inFlight: null,
      state: 'paused',
    });
    const obsReq = await obsReqPromise;
    assert.equal(obsReq.stopId, stopReq.stopId);

    daemon.sendObserveAck({
      roomSessionId: paired.roomSessionId,
      stopId: obsReq.stopId,
      epoch: obsReq.epoch,
      frameId: 42,
    });

    await new Promise((r) => setTimeout(r, 40));
    const grantEvt = receivedByB.find((m) => m.type === 'grant.changed') as
      | { holder?: string; epoch?: number }
      | undefined;
    assert.equal(grantEvt?.holder, joinB.member.memberId);
    assert.equal(grantEvt?.epoch, stopReq.epoch);

    // Now B's keyboard turn.final over WS succeeds!
    wsB.send(
      JSON.stringify({
        type: 'turn.final',
        turnId: 'ws-turn-valid',
        roomSessionId: paired.roomSessionId,
        startedEpoch: stopReq.epoch,
        epoch: stopReq.epoch,
        mode: 'directed',
        text: '把主标题改成周末公开课',
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    const okRes = receivedByB.find(
      (m) =>
        m.type === 'turn.final.result' &&
        (m.result as { turnId?: string })?.turnId === 'ws-turn-valid',
    ) as { result?: { accepted: boolean } } | undefined;
    assert.equal(okRes?.result?.accepted, true);
  } finally {
    if (wsB) wsB.close();
    if (daemon) await daemon.close();
    await server.close();
  }
});
