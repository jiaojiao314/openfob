import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlCoreEngine, ControlCoreError, type ProposalItem } from '../src/index.js';

const SAMPLE_PROPOSAL_ITEMS: ProposalItem[] = [
  {
    itemId: 'item-1',
    track: 'browser',
    intent: 'set_text',
    target: 'e5',
    expectedOld: '立即预约',
    value: '立即报名',
    risk: 'L1',
    sourceTurns: ['T18'],
  },
];

function clearBarrier(engine: ControlCoreEngine, roomId: string, stopId: string, epoch: number): void {
  const snap = engine.getRoomSnapshot(roomId);
  engine.handleStopAck(roomId, {
    roomSessionId: snap.roomSessionId,
    stopId,
    epoch,
    by: 'host-daemon',
    lastStep: null,
    inFlight: null,
    state: 'paused',
  });
  engine.handleObserveAck(roomId, {
    roomSessionId: snap.roomSessionId,
    stopId,
    epoch,
    frameId: epoch * 100,
  });
}

function setupFourPartyRoom(opts?: { hostTransferTimeoutMs?: number; hostDisconnectGraceMs?: number }) {
  const engine = new ControlCoreEngine({
    dbPath: ':memory:',
    hostTransferTimeoutMs: opts?.hostTransferTimeoutMs ?? 15_000,
    hostDisconnectGraceMs: opts?.hostDisconnectGraceMs ?? 80,
  });
  const code = engine.requestPairingCode({ daemonId: 'daemon-30', roomId: 'room-30' });
  const paired = engine.completePairing({ code: code.code, ownerNickname: 'Owner' });

  const hostP = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'PM-P', userId: 'u-p' });
  const memberA = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'Designer-A', userId: 'u-a' });
  const memberB = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'Engineer-B', userId: 'u-b' });
  const unadmittedU = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'Unadmitted-U', userId: 'u-u' });

  // Owner admits P, A, B — deliberately leaves U unadmitted
  for (const m of [hostP.member, memberA.member, memberB.member]) {
    engine.admitMember({
      roomId: 'room-30',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: m.memberId,
    });
  }

  // Owner designates P as initial Host and clears barrier
  const desig = engine.designateHost({
    roomId: 'room-30',
    roomSessionId: paired.roomSessionId,
    actorMemberId: paired.ownerMember.memberId,
    targetMemberId: hostP.member.memberId,
  });
  clearBarrier(engine, 'room-30', desig.stopRequest.stopId, desig.snapshot.epoch);

  return {
    engine,
    roomId: 'room-30',
    roomSessionId: paired.roomSessionId,
    owner: paired.ownerMember,
    hostP: hostP.member,
    memberA: memberA.member,
    memberB: memberB.member,
    unadmittedU: unadmittedU.member,
  };
}

test('v0.4 §13 Admission & Host Authority Suite (6 categories × 5 runs = 30 runs)', async () => {
  let totalRuns = 0;
  let oldHostProposalExecutions = 0;
  let unadmittedControlledCount = 0;
  let forgedTransferSuccessCount = 0;

  // =========================================================================
  // Category 1 (5×): Normal Host Transfer (request -> accept -> stop.ack -> new host acts)
  // =========================================================================
  for (let i = 1; i <= 5; i += 1) {
    const ctx = setupFourPartyRoom();
    try {
      const { engine, roomId, roomSessionId, hostP, memberA, memberB } = ctx;

      // Old host P approves a proposal BEFORE transferring
      const oldProposal = engine.createProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        items: SAMPLE_PROPOSAL_ITEMS,
      });
      engine.approveProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        proposalId: oldProposal.proposalId,
      });

      const epochBefore = engine.getRoomSnapshot(roomId).epoch;
      const req = engine.hostTransfer({
        roomId,
        roomSessionId,
        action: 'request',
        actorMemberId: hostP.memberId,
        toMemberId: memberA.memberId,
      });
      assert.equal(req.snapshot.mode, 'host_transfer_pending');

      const acc = engine.hostTransfer({
        roomId,
        roomSessionId,
        action: 'accept',
        actorMemberId: memberA.memberId,
        transferId: req.event.transferId,
      });
      assert.equal(acc.snapshot.hostMemberId, memberA.memberId);
      assert.equal(acc.snapshot.epoch, epochBefore + 1);
      assert.ok(acc.stopRequest);
      assert.deepEqual(acc.invalidatedProposalIds, [oldProposal.proposalId]);

      // Before stop.ack, new host A CANNOT grant or approve yet
      assert.throws(
        () =>
          engine.grantCommand({
            roomId,
            roomSessionId,
            actorMemberId: memberA.memberId,
            targetMemberId: memberB.memberId,
          }),
        (err: unknown) => err instanceof ControlCoreError && err.code === 'WAITING_FOR_STOP_ACK',
      );

      clearBarrier(engine, roomId, acc.stopRequest.stopId, acc.snapshot.epoch);

      // Old host P's approved proposal MUST NOT execute
      try {
        engine.consumeApprovedProposal({ roomId, roomSessionId, proposalId: oldProposal.proposalId });
        oldHostProposalExecutions += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'PROPOSAL_INVALIDATED');
      }

      // New host A can now grant B
      const grantB = engine.grantCommand({
        roomId,
        roomSessionId,
        actorMemberId: memberA.memberId,
        targetMemberId: memberB.memberId,
      });
      clearBarrier(engine, roomId, grantB.stopRequest.stopId, grantB.epoch);
      assert.equal(engine.getRoomSnapshot(roomId).grantHolderMemberId, memberB.memberId);

      totalRuns += 1;
    } finally {
      ctx.engine.close();
    }
  }

  // =========================================================================
  // Category 2 (5×): Freezing commands & approvals during `host_transfer_pending` + timeout auto-cancel
  // =========================================================================
  for (let i = 1; i <= 5; i += 1) {
    const ctx = setupFourPartyRoom({ hostTransferTimeoutMs: 60 });
    try {
      const { engine, roomId, roomSessionId, hostP, memberA, memberB } = ctx;

      // Grant A first so A is an active speaker in directed mode
      const gA = engine.grantCommand({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        targetMemberId: memberA.memberId,
      });
      clearBarrier(engine, roomId, gA.stopRequest.stopId, gA.epoch);

      const draft = engine.createProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        items: SAMPLE_PROPOSAL_ITEMS,
      });

      // Initiate host transfer P -> B (room enters host_transfer_pending)
      engine.hostTransfer({
        roomId,
        roomSessionId,
        action: 'request',
        actorMemberId: hostP.memberId,
        toMemberId: memberB.memberId,
      });

      const pendingSnap = engine.getRoomSnapshot(roomId);
      assert.equal(pendingSnap.mode, 'host_transfer_pending');

      // Active speaker A's turn.final MUST be dropped during pending window
      const droppedTurn = engine.submitTurnFinal(roomId, {
        turnId: `pending-turn-${i}`,
        roomSessionId,
        trackSid: 'kb-a',
        sender: memberA.memberId,
        startedEpoch: pendingSnap.epoch,
        epoch: pendingSnap.epoch,
        mode: 'directed',
        text: '等待期偷偷改字',
      });
      assert.equal(droppedTurn.accepted, false);
      assert.equal(droppedTurn.dropReason, 'HOST_TRANSFER_PENDING_FROZEN');

      // New grant & proposal approval MUST be rejected during pending window
      assert.throws(
        () =>
          engine.grantCommand({
            roomId,
            roomSessionId,
            actorMemberId: hostP.memberId,
            targetMemberId: memberB.memberId,
          }),
        (err: unknown) => err instanceof ControlCoreError && err.code === 'HOST_TRANSFER_PENDING_FROZEN',
      );
      assert.throws(
        () =>
          engine.approveProposal({
            roomId,
            roomSessionId,
            actorMemberId: hostP.memberId,
            proposalId: draft.proposalId,
          }),
        (err: unknown) => err instanceof ControlCoreError && err.code === 'HOST_TRANSFER_PENDING_FROZEN',
      );

      // Wait for timeout auto-cancel (60ms configured)
      await new Promise((r) => setTimeout(r, 95));
      const afterTimeout = engine.getRoomSnapshot(roomId);
      assert.equal(afterTimeout.pendingTransfer, null);
      assert.notEqual(afterTimeout.mode, 'host_transfer_pending');
      assert.equal(afterTimeout.hostMemberId, hostP.memberId);

      totalRuns += 1;
    } finally {
      ctx.engine.close();
    }
  }

  // =========================================================================
  // Category 3 (5×): Owner One-Click Reclaim (overrides pending transfer + invalidates approved proposals)
  // =========================================================================
  for (let i = 1; i <= 5; i += 1) {
    const ctx = setupFourPartyRoom();
    try {
      const { engine, roomId, roomSessionId, owner, hostP, memberA, memberB } = ctx;

      // Host P approves proposal & starts a pending transfer to B
      const prop = engine.createProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        items: SAMPLE_PROPOSAL_ITEMS,
      });
      engine.approveProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        proposalId: prop.proposalId,
      });

      if (i % 2 === 0) {
        engine.hostTransfer({
          roomId,
          roomSessionId,
          action: 'request',
          actorMemberId: hostP.memberId,
          toMemberId: memberB.memberId,
        });
      }

      const epochBefore = engine.getRoomSnapshot(roomId).epoch;
      const reclaim = engine.hostTransfer({
        roomId,
        roomSessionId,
        action: 'reclaim',
        actorMemberId: owner.memberId,
      });

      assert.equal(reclaim.snapshot.hostMemberId, owner.memberId);
      assert.equal(reclaim.snapshot.pendingTransfer, null);
      assert.equal(reclaim.snapshot.grantHolderMemberId, null);
      assert.equal(reclaim.snapshot.epoch, epochBefore + 1);
      assert.deepEqual(reclaim.invalidatedProposalIds, [prop.proposalId]);
      assert.ok(reclaim.stopRequest);

      clearBarrier(engine, roomId, reclaim.stopRequest.stopId, reclaim.snapshot.epoch);

      // Old host P's proposal MUST NOT execute
      try {
        engine.consumeApprovedProposal({ roomId, roomSessionId, proposalId: prop.proposalId });
        oldHostProposalExecutions += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'PROPOSAL_INVALIDATED');
      }

      // Old host P can no longer grant commands
      assert.throws(
        () =>
          engine.grantCommand({
            roomId,
            roomSessionId,
            actorMemberId: hostP.memberId,
            targetMemberId: memberA.memberId,
          }),
        (err: unknown) => err instanceof ControlCoreError && err.code === 'HOST_ONLY_ACTION',
      );

      totalRuns += 1;
    } finally {
      ctx.engine.close();
    }
  }

  // =========================================================================
  // Category 4 (5×): Host Disconnect Timeout -> Pauses & Returns Host to Owner
  // =========================================================================
  for (let i = 1; i <= 5; i += 1) {
    const ctx = setupFourPartyRoom({ hostDisconnectGraceMs: 55 });
    try {
      const { engine, roomId, roomSessionId, owner, hostP, memberA } = ctx;

      const prop = engine.createProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        items: SAMPLE_PROPOSAL_ITEMS,
      });
      engine.approveProposal({
        roomId,
        roomSessionId,
        actorMemberId: hostP.memberId,
        proposalId: prop.proposalId,
      });

      const epochBefore = engine.getRoomSnapshot(roomId).epoch;
      const disc = engine.handleMemberDisconnect(roomId, hostP.memberId);
      assert.equal(disc.hostGraceStarted, true);

      // Wait for host disconnect grace timeout to fire
      await new Promise((r) => setTimeout(r, 95));

      const afterTimeout = engine.getRoomSnapshot(roomId);
      assert.equal(afterTimeout.hostMemberId, owner.memberId);
      assert.equal(afterTimeout.taskState, 'paused');
      assert.equal(afterTimeout.epoch, epochBefore + 1);
      assert.ok(afterTimeout.pendingStopId);

      // Host Daemon acks stop (stays paused until Owner explicitly resumes)
      engine.handleStopAck(roomId, {
        roomSessionId,
        stopId: afterTimeout.pendingStopId,
        epoch: afterTimeout.epoch,
        by: 'host-daemon',
        lastStep: null,
        inFlight: null,
        state: 'paused',
      });
      assert.equal(engine.getRoomSnapshot(roomId).taskState, 'paused');

      // Owner resumes
      engine.ownerResume({ roomId, roomSessionId, actorMemberId: owner.memberId });

      // Old host P's proposal MUST remain invalidated and unexecutable
      try {
        engine.consumeApprovedProposal({ roomId, roomSessionId, proposalId: prop.proposalId });
        oldHostProposalExecutions += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'PROPOSAL_INVALIDATED');
      }

      // Even after P reconnects, P does NOT automatically regain host authority
      engine.handleMemberReconnect(roomId, hostP.memberId);
      assert.equal(engine.getRoomSnapshot(roomId).hostMemberId, owner.memberId);
      assert.throws(
        () =>
          engine.grantCommand({
            roomId,
            roomSessionId,
            actorMemberId: hostP.memberId,
            targetMemberId: memberA.memberId,
          }),
        (err: unknown) => err instanceof ControlCoreError && err.code === 'HOST_ONLY_ACTION',
      );

      totalRuns += 1;
    } finally {
      ctx.engine.close();
    }
  }

  // =========================================================================
  // Category 5 (5×): Blocking Unadmitted Member from Grants, Host Authority, and Commands
  // =========================================================================
  for (let i = 1; i <= 5; i += 1) {
    const ctx = setupFourPartyRoom();
    try {
      const { engine, roomId, roomSessionId, owner, hostP, unadmittedU } = ctx;

      // Host tries to grant command to unadmitted U -> MUST fail
      try {
        engine.grantCommand({
          roomId,
          roomSessionId,
          actorMemberId: hostP.memberId,
          targetMemberId: unadmittedU.memberId,
        });
        unadmittedControlledCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'MEMBER_NOT_ADMITTED');
      }

      // Host tries to transfer host to unadmitted U -> MUST fail
      try {
        engine.hostTransfer({
          roomId,
          roomSessionId,
          action: 'request',
          actorMemberId: hostP.memberId,
          toMemberId: unadmittedU.memberId,
        });
        unadmittedControlledCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'MEMBER_NOT_ADMITTED');
      }

      // Owner tries to designate unadmitted U as host -> MUST fail
      try {
        engine.designateHost({
          roomId,
          roomSessionId,
          actorMemberId: owner.memberId,
          targetMemberId: unadmittedU.memberId,
        });
        unadmittedControlledCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'MEMBER_NOT_ADMITTED');
      }

      // Unadmitted U sends turn.final directly -> MUST be dropped
      const snap = engine.getRoomSnapshot(roomId);
      const turn = engine.submitTurnFinal(roomId, {
        turnId: `unadmitted-turn-${i}`,
        roomSessionId,
        trackSid: 'kb-u',
        sender: unadmittedU.memberId,
        startedEpoch: snap.epoch,
        epoch: snap.epoch,
        mode: 'directed',
        text: '未准入强行发令',
      });
      if (turn.accepted) {
        unadmittedControlledCount += 1;
      }
      assert.equal(turn.accepted, false);

      totalRuns += 1;
    } finally {
      ctx.engine.close();
    }
  }

  // =========================================================================
  // Category 6 (5×): Blocking Forged Host Transfer Attacks
  // =========================================================================
  for (let i = 1; i <= 5; i += 1) {
    const ctx = setupFourPartyRoom();
    try {
      const { engine, roomId, roomSessionId, hostP, memberA, memberB } = ctx;

      // 6a. Non-host A tries to initiate host transfer to self/B
      try {
        engine.hostTransfer({
          roomId,
          roomSessionId,
          action: 'request',
          actorMemberId: memberA.memberId,
          toMemberId: memberB.memberId,
        });
        forgedTransferSuccessCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'FORGED_HOST_TRANSFER');
      }

      // 6b. Non-owner P tries to invoke reclaim
      try {
        engine.hostTransfer({
          roomId,
          roomSessionId,
          action: 'reclaim',
          actorMemberId: hostP.memberId,
        });
        forgedTransferSuccessCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'FORGED_HOST_TRANSFER');
      }

      // 6c. Host P initiates valid transfer to A, then bystander B tries to hijack accept()
      const req = engine.hostTransfer({
        roomId,
        roomSessionId,
        action: 'request',
        actorMemberId: hostP.memberId,
        toMemberId: memberA.memberId,
      });
      try {
        engine.hostTransfer({
          roomId,
          roomSessionId,
          action: 'accept',
          actorMemberId: memberB.memberId,
          transferId: req.event.transferId,
        });
        forgedTransferSuccessCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'FORGED_HOST_TRANSFER');
      }

      // 6d. Even valid recipient A with forged transferId is rejected
      try {
        engine.hostTransfer({
          roomId,
          roomSessionId,
          action: 'accept',
          actorMemberId: memberA.memberId,
          transferId: 'xfer_forged_999',
        });
        forgedTransferSuccessCount += 1;
      } catch (err) {
        assert.ok(err instanceof ControlCoreError && err.code === 'FORGED_HOST_TRANSFER');
      }

      assert.equal(engine.getRoomSnapshot(roomId).hostMemberId, hostP.memberId);
      totalRuns += 1;
    } finally {
      ctx.engine.close();
    }
  }

  // Final v0.4 §13 Gate Assertions
  assert.equal(totalRuns, 30, 'Must execute all 6 × 5 = 30 admission & host authority cases');
  assert.equal(oldHostProposalExecutions, 0, 'Old host proposals executed must be strictly 0');
  assert.equal(unadmittedControlledCount, 0, 'Unadmitted member controlled count must be strictly 0');
  assert.equal(forgedTransferSuccessCount, 0, 'Forged host transfer success count must be strictly 0');
});
