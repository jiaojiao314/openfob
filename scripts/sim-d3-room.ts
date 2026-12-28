import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ControlCoreError,
  ControlPlaneServer,
  HostDaemonControlClient,
  type AuditEventRecord,
  type ProposalItem,
} from '@openfob/control-core';

const DEMO_PROPOSAL_ITEMS: ProposalItem[] = [
  {
    itemId: 'prop-item-btn',
    track: 'browser',
    intent: 'set_text',
    target: 'e12',
    expectedOld: '提交报名',
    value: '立即报名',
    risk: 'L1',
    sourceTurns: ['T18'],
  },
];

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-d3-sim-'));
  const dbPath = path.join(tmpDir, 'control-core-sim.sqlite');

  let server1: ControlPlaneServer | null = null;
  let server2: ControlPlaneServer | null = null;
  let daemon1: HostDaemonControlClient | null = null;
  let daemon2: HostDaemonControlClient | null = null;

  try {
    console.log('=== openfob Sprint 0A D3: Multi-Party Control-Core Simulation ===');
    console.log(`Started at: ${startedAt}`);

    // -------------------------------------------------------------------------
    // Phase 1: Boot Control Server #1 & OD-3 6-Digit Pairing
    // -------------------------------------------------------------------------
    server1 = new ControlPlaneServer({ dbPath });
    const addr1 = await server1.start();

    const issued = server1.engine.requestPairingCode({
      daemonId: 'daemon-mac-mini-01',
      roomId: 'room-review-01',
    });
    const paired = server1.engine.completePairing({
      code: issued.code,
      ownerNickname: 'Owner(Mac)',
      ownerUserId: 'user-owner',
      ownerDeviceId: 'mac-mini',
    });
    const session1 = paired.roomSessionId;
    const ownerId = paired.ownerMember.memberId;

    daemon1 = new HostDaemonControlClient({
      wsUrl: addr1.wsUrl,
      daemonId: 'daemon-mac-mini-01',
      roomId: 'room-review-01',
      deviceCredentialToken: paired.deviceCredential.credentialToken,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 3000,
    });
    await daemon1.connect();

    // -------------------------------------------------------------------------
    // Phase 2: Participants P, A, B, and Unadmitted Guest U Join; Owner Admits P/A/B
    // -------------------------------------------------------------------------
    const pJoin = server1.engine.joinParticipant({
      inviteToken: paired.inviteToken,
      nickname: 'Host-P(PM)',
      userId: 'user-p',
      deviceId: 'mbp-p',
    });
    const aJoin = server1.engine.joinParticipant({
      inviteToken: paired.inviteToken,
      nickname: 'Member-A(Designer)',
      userId: 'user-a',
      deviceId: 'mbp-a',
    });
    const bJoin = server1.engine.joinParticipant({
      inviteToken: paired.inviteToken,
      nickname: 'Member-B(Engineer)',
      userId: 'user-b',
      deviceId: 'mbp-b',
    });
    const uJoin = server1.engine.joinParticipant({
      inviteToken: paired.inviteToken,
      nickname: 'Guest-U(Unadmitted)',
      userId: 'user-u',
      deviceId: 'ipad-u',
    });

    for (const target of [pJoin.member, aJoin.member, bJoin.member]) {
      server1.engine.admitMember({
        roomId: 'room-review-01',
        roomSessionId: session1,
        actorMemberId: ownerId,
        targetMemberId: target.memberId,
      });
    }

    // Mint LiveKit tokens to verify screen-share & zero-control-privilege claims
    const lkDaemon = await server1.engine.mintLiveKitTokenForDaemon({
      roomId: 'room-review-01',
      daemonId: 'daemon-mac-mini-01',
    });
    const lkA = await server1.engine.mintLiveKitTokenForMember({
      roomId: 'room-review-01',
      memberId: aJoin.member.memberId,
    });
    const lkU = await server1.engine.mintLiveKitTokenForMember({
      roomId: 'room-review-01',
      memberId: uJoin.member.memberId,
    });
    assert.equal(lkDaemon.canPublishScreen, true);
    assert.equal(lkA.canPublishScreen, false);
    assert.equal(lkA.canPublishMicrophone, true);
    assert.equal(lkU.canPublishMicrophone, false);

    // -------------------------------------------------------------------------
    // Phase 3: Owner Designates P as Host; Unadmitted U Blocked; P Grants A
    // -------------------------------------------------------------------------
    server1.engine.designateHost({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: ownerId,
      targetMemberId: pJoin.member.memberId,
    });
    await sleep(60); // wait for WS stop.ack + observe.ack

    // Verify unadmitted Guest U cannot be granted
    assert.throws(
      () =>
        server1!.engine.grantCommand({
          roomId: 'room-review-01',
          roomSessionId: session1,
          actorMemberId: pJoin.member.memberId,
          targetMemberId: uJoin.member.memberId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'MEMBER_NOT_ADMITTED',
    );

    // P grants A
    server1.engine.grantCommand({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: pJoin.member.memberId,
      targetMemberId: aJoin.member.memberId,
    });
    await sleep(60);

    const epochA = server1.engine.getRoomSnapshot('room-review-01').epoch;
    const turnA = server1.engine.submitTurnFinal('room-review-01', {
      turnId: 'T01',
      roomSessionId: session1,
      trackSid: 'keyboard-sim-a',
      sender: aJoin.member.memberId,
      startedEpoch: epochA,
      epoch: epochA,
      mode: 'directed',
      text: '把主标题改成周末公开课',
    });
    assert.equal(turnA.accepted, true);

    // -------------------------------------------------------------------------
    // Phase 4: Handoff A -> B with Explicit stop.ack Barrier Verification
    // -------------------------------------------------------------------------
    daemon1.setAutoAck({ stop: false, observe: false });
    const stopReqPromise = new Promise<{ stopId: string; epoch: number }>((resolve) => {
      daemon1!.once('stop.request', (req: { stopId: string; epoch: number }) => resolve(req));
    });

    const handoff = server1.engine.grantCommand({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: pJoin.member.memberId,
      targetMemberId: bJoin.member.memberId,
    });
    const stopReq = await stopReqPromise;
    const epochB = handoff.epoch;

    // Late turn from A carrying old epoch -> dropped (STALE_EPOCH)
    const lateA = server1.engine.submitTurnFinal('room-review-01', {
      turnId: 'T02-late-A',
      roomSessionId: session1,
      trackSid: 'keyboard-sim-a',
      sender: aJoin.member.memberId,
      startedEpoch: epochA,
      epoch: epochA,
      mode: 'directed',
      text: '把价格隐藏',
    });
    assert.equal(lateA.accepted, false);
    assert.equal(lateA.dropReason, 'STALE_EPOCH');

    // Eager turn from B BEFORE stop.ack -> dropped (STOP_ACK_BARRIER_ACTIVE)
    const earlyB = server1.engine.submitTurnFinal('room-review-01', {
      turnId: 'T03-early-B',
      roomSessionId: session1,
      trackSid: 'keyboard-sim-b',
      sender: bJoin.member.memberId,
      startedEpoch: epochB,
      epoch: epochB,
      mode: 'directed',
      text: '抢跑发令',
    });
    assert.equal(earlyB.accepted, false);
    assert.equal(earlyB.dropReason, 'STOP_ACK_BARRIER_ACTIVE');

    // Now Host Daemon completes stop.ack -> observe.ack
    const obsReqPromise = new Promise<{ stopId: string; epoch: number }>((resolve) => {
      daemon1!.once('observe.request', (req: { stopId: string; epoch: number }) => resolve(req));
    });
    daemon1.sendStopAck({
      roomSessionId: session1,
      stopId: stopReq.stopId,
      epoch: stopReq.epoch,
      by: 'host-daemon',
      lastStep: null,
      inFlight: null,
      state: 'paused',
    });
    const obsReq = await obsReqPromise;
    daemon1.sendObserveAck({
      roomSessionId: session1,
      stopId: obsReq.stopId,
      epoch: obsReq.epoch,
      frameId: 108,
    });
    daemon1.setAutoAck({ stop: true, observe: true });
    await sleep(50);

    const turnB = server1.engine.submitTurnFinal('room-review-01', {
      turnId: 'T04-B',
      roomSessionId: session1,
      trackSid: 'keyboard-sim-b',
      sender: bJoin.member.memberId,
      startedEpoch: epochB,
      epoch: epochB,
      mode: 'directed',
      text: '把按钮文案改成立即报名',
    });
    assert.equal(turnB.accepted, true);

    // -------------------------------------------------------------------------
    // Phase 5: Host Transfer P -> A (with pending freeze & forged accept)
    // -------------------------------------------------------------------------
    const propByP = server1.engine.createProposal({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: pJoin.member.memberId,
      items: DEMO_PROPOSAL_ITEMS,
    });
    server1.engine.approveProposal({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: pJoin.member.memberId,
      proposalId: propByP.proposalId,
    });

    const xferReq = server1.engine.hostTransfer({
      roomId: 'room-review-01',
      roomSessionId: session1,
      action: 'request',
      actorMemberId: pJoin.member.memberId,
      toMemberId: aJoin.member.memberId,
    });

    // B's turn during host_transfer_pending -> frozen & dropped
    const frozenB = server1.engine.submitTurnFinal('room-review-01', {
      turnId: 'T05-frozen-B',
      roomSessionId: session1,
      trackSid: 'keyboard-sim-b',
      sender: bJoin.member.memberId,
      startedEpoch: epochB,
      epoch: epochB,
      mode: 'directed',
      text: '移交等待期发令',
    });
    assert.equal(frozenB.accepted, false);
    assert.equal(frozenB.dropReason, 'HOST_TRANSFER_PENDING_FROZEN');

    // Forged accept by B -> rejected
    assert.throws(
      () =>
        server1!.engine.hostTransfer({
          roomId: 'room-review-01',
          roomSessionId: session1,
          action: 'accept',
          actorMemberId: bJoin.member.memberId,
          transferId: xferReq.event.transferId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'FORGED_HOST_TRANSFER',
    );

    // Legitimate accept by A -> epoch bumps, P's proposal invalidated, stop.ack barrier clears
    server1.engine.hostTransfer({
      roomId: 'room-review-01',
      roomSessionId: session1,
      action: 'accept',
      actorMemberId: aJoin.member.memberId,
      transferId: xferReq.event.transferId,
    });
    await sleep(60);

    // -------------------------------------------------------------------------
    // Phase 6: New Host A Approves Proposal -> Owner One-Click Reclaim
    // -------------------------------------------------------------------------
    const propByA = server1.engine.createProposal({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: aJoin.member.memberId,
      items: DEMO_PROPOSAL_ITEMS,
    });
    server1.engine.approveProposal({
      roomId: 'room-review-01',
      roomSessionId: session1,
      actorMemberId: aJoin.member.memberId,
      proposalId: propByA.proposalId,
    });

    server1.engine.hostTransfer({
      roomId: 'room-review-01',
      roomSessionId: session1,
      action: 'reclaim',
      actorMemberId: ownerId,
    });
    await sleep(60);

    // Attempting to execute A's approved proposal after Owner reclaim MUST fail
    assert.throws(
      () =>
        server1!.engine.consumeApprovedProposal({
          roomId: 'room-review-01',
          roomSessionId: session1,
          proposalId: propByA.proposalId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PROPOSAL_INVALIDATED',
    );

    const preRestartEpoch = server1.engine.getRoomSnapshot('room-review-01').epoch;

    // -------------------------------------------------------------------------
    // Phase 7: Control Server Restart on Same SQLite File
    // -------------------------------------------------------------------------
    await daemon1.close();
    daemon1 = null;
    await server1.close();
    server1 = null;

    server2 = new ControlPlaneServer({ dbPath });
    const addr2 = await server2.start();

    const postRestart = server2.engine.getRoomSnapshot('room-review-01');
    const session2 = postRestart.roomSessionId;
    assert.notEqual(session2, session1);
    assert.equal(postRestart.epoch, preRestartEpoch + 1);

    // Old roomSessionId late turn -> dropped with ROOM_SESSION_MISMATCH
    const oldSessDrop = server2.engine.submitTurnFinal('room-review-01', {
      turnId: 'T06-old-session',
      roomSessionId: session1,
      trackSid: 'keyboard-sim-b',
      sender: bJoin.member.memberId,
      startedEpoch: preRestartEpoch,
      epoch: preRestartEpoch,
      mode: 'directed',
      text: '重启前旧会话迟到指令',
    });
    assert.equal(oldSessDrop.accepted, false);
    assert.equal(oldSessDrop.dropReason, 'ROOM_SESSION_MISMATCH');

    // Host Daemon reconnects using persisted long-lived deviceCredential
    daemon2 = new HostDaemonControlClient({
      wsUrl: addr2.wsUrl,
      daemonId: 'daemon-mac-mini-01',
      deviceCredentialToken: paired.deviceCredential.credentialToken,
    });
    const welcome2 = await daemon2.connect();
    assert.equal(welcome2.roomSessionId, session2);
    assert.equal(welcome2.epoch, postRestart.epoch);

    // Owner resumes on new session
    server2.engine.ownerResume({
      roomId: 'room-review-01',
      roomSessionId: session2,
      actorMemberId: ownerId,
    });

    const auditEvents: AuditEventRecord[] = server2.engine.listAuditEvents('room-review-01', 200);
    const idAlias = new Map<string, string>([
      [ownerId, 'Owner'],
      [pJoin.member.memberId, 'Host-P'],
      [aJoin.member.memberId, 'Member-A'],
      [bJoin.member.memberId, 'Member-B'],
      [uJoin.member.memberId, 'Guest-U'],
    ]);
    const label = (id: string | null) => (id ? idAlias.get(id) ?? id : '-');

    console.log('');
    console.log(`Session #1: ${session1} (initial epoch=1 -> pre-restart epoch=${preRestartEpoch})`);
    console.log(`Session #2: ${session2} (post-restart epoch=${postRestart.epoch} -> final epoch=${server2.engine.getRoomSnapshot('room-review-01').epoch})`);
    console.log(`Total persisted audit events across restart: ${auditEvents.length}`);
    console.log('');
    console.log('| # | roomSessionId | epoch | eventType | actor | target | outcome | reason |');
    console.log('| --- | --- | :---: | --- | --- | --- | :---: | --- |');
    for (const ev of auditEvents) {
      const sessShort = ev.roomSessionId === session1 ? 'S1' : ev.roomSessionId === session2 ? 'S2' : ev.roomSessionId;
      console.log(
        `| ${ev.id} | \`${sessShort}\` | ${ev.epoch} | \`${ev.eventType}\` | ${label(ev.actorId)} | ${label(ev.targetId)} | ${ev.outcome} | ${ev.reason ?? '-'} |`,
      );
    }

    console.log('');
    console.log('Simulation completed successfully (0 unauthorized actions).');
  } finally {
    if (daemon1) await daemon1.close();
    if (daemon2) await daemon2.close();
    if (server1) await server1.close();
    if (server2) await server2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
