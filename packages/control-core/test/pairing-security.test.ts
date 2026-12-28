import assert from 'node:assert/strict';
import test from 'node:test';
import { TrackSource, trackSourceToString } from 'livekit-server-sdk';
import {
  ControlCoreEngine,
  ControlCoreError,
  LiveKitRoomAdapter,
} from '../src/index.js';

function completeBarrier(engine: ControlCoreEngine, roomId: string, stopId: string, epoch: number): void {
  const snapshot = engine.getRoomSnapshot(roomId);
  engine.handleStopAck(roomId, {
    roomSessionId: snapshot.roomSessionId,
    stopId,
    epoch,
    by: 'host-daemon',
    lastStep: null,
    inFlight: null,
    state: 'paused',
  });
  engine.handleObserveAck(roomId, {
    roomSessionId: snapshot.roomSessionId,
    stopId,
    epoch,
    frameId: epoch * 10,
  });
}

test('OD-3 pairing: 6-digit code binding, wrong code, rate-limit, expiry, replay & re-pair', () => {
  let fakeNow = Date.parse('2026-12-28T10:00:00.000Z');
  const engine = new ControlCoreEngine({
    dbPath: ':memory:',
    now: () => fakeNow,
    pairingCodeTtlMs: 60_000,
    pairingMaxFailures: 3,
    pairingRateWindowMs: 60_000,
  });

  try {
    // 1. Host Daemon requests a 6-digit code
    const issued = engine.requestPairingCode({ daemonId: 'daemon-mac-01', roomId: 'room-pair-1' });
    assert.match(issued.code, /^\d{6}$/);

    // 2. Wrong format & wrong code rejections + rate limit after 3 failures
    assert.throws(
      () => engine.completePairing({ code: 'abc', ownerNickname: 'Owner', clientKey: 'attacker-ip' }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PAIRING_CODE_FORMAT_INVALID',
    );
    assert.throws(
      () => engine.completePairing({ code: '999999', ownerNickname: 'Owner', clientKey: 'attacker-ip' }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PAIRING_CODE_INVALID',
    );
    assert.throws(
      () => engine.completePairing({ code: '888888', ownerNickname: 'Owner', clientKey: 'attacker-ip' }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PAIRING_CODE_INVALID',
    );
    assert.throws(
      () => engine.completePairing({ code: issued.code, ownerNickname: 'Owner', clientKey: 'attacker-ip' }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PAIRING_RATE_LIMITED',
    );

    // 3. Legitimate owner completes pairing with valid 6-digit code
    const paired = engine.completePairing({
      code: issued.code,
      ownerNickname: 'Owner-Mac',
      ownerUserId: 'user-owner',
      clientKey: 'owner-ip',
    });
    assert.equal(paired.epoch, 1);
    assert.equal(paired.room.ownerMemberId, paired.ownerMember.memberId);
    assert.equal(paired.room.hostMemberId, paired.ownerMember.memberId);
    assert.equal(paired.ownerMember.admitted, true);
    assert.ok(paired.deviceCredential.credentialToken.length >= 20);

    // 4. Replay of the same one-time 6-digit code must be rejected
    assert.throws(
      () => engine.completePairing({ code: issued.code, ownerNickname: 'Replayer', clientKey: 'replay-ip' }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PAIRING_CODE_REPLAYED',
    );

    // 5. Expired pairing code must be rejected
    const expCode = engine.requestPairingCode({ daemonId: 'daemon-mac-01', roomId: 'room-pair-1' });
    fakeNow += 65_000;
    assert.throws(
      () => engine.completePairing({ code: expCode.code, ownerNickname: 'LateOwner', clientKey: 'late-ip' }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'PAIRING_CODE_EXPIRED',
    );

    // 6. Re-pairing mints brand-new roomSessionId, monotonically bumps epoch, and revokes old device credential
    const reissued = engine.requestPairingCode({ daemonId: 'daemon-mac-01', roomId: 'room-pair-1' });
    const repaired = engine.completePairing({
      code: reissued.code,
      ownerNickname: 'Owner-Mac',
      ownerUserId: 'user-owner',
      clientKey: 'owner-ip',
    });
    assert.notEqual(repaired.roomSessionId, paired.roomSessionId);
    assert.equal(repaired.epoch, 2);
    assert.throws(
      () => engine.authenticateDeviceCredential(paired.deviceCredential.credentialToken),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'DEVICE_CREDENTIAL_INVALID',
    );
    const validCred = engine.authenticateDeviceCredential(repaired.deviceCredential.credentialToken);
    assert.equal(validCred.room.roomSessionId, repaired.roomSessionId);
  } finally {
    engine.close();
  }
});

test('LiveKit token security: daemon-only screen share, zero computer-control privilege, removal & rotation', async () => {
  const livekit = new LiveKitRoomAdapter({
    apiKey: 'lk_test_key',
    apiSecret: 'lk_test_secret_at_least_32_characters_long',
    participantTtlSeconds: 180,
  });
  const engine = new ControlCoreEngine({ dbPath: ':memory:', livekit });

  try {
    const code = engine.requestPairingCode({ daemonId: 'daemon-lk-1', roomId: 'room-lk' });
    const paired = engine.completePairing({ code: code.code, ownerNickname: 'Owner' });

    // Guest joins -> view-only (admitted=false)
    const guest = engine.joinParticipant({ inviteToken: paired.inviteToken, nickname: 'Guest-A' });
    assert.equal(guest.member.admitted, false);
    assert.equal(guest.member.canBeDirected, false);

    // Non-owner cannot admit
    assert.throws(
      () =>
        engine.admitMember({
          roomId: 'room-lk',
          roomSessionId: paired.roomSessionId,
          actorMemberId: guest.member.memberId,
          targetMemberId: guest.member.memberId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'OWNER_ONLY_ACTION',
    );

    // 1. Unadmitted observer LiveKit token: subscribe-only, no publish
    const observerToken = await engine.mintLiveKitTokenForMember({
      roomId: 'room-lk',
      memberId: guest.member.memberId,
    });
    assert.equal(observerToken.canPublishScreen, false);
    assert.equal(observerToken.canPublishMicrophone, false);
    assert.equal(observerToken.carriesComputerControlPrivilege, false);
    const verifiedObs = await livekit.verifyToken(observerToken.jwt);
    assert.equal(verifiedObs.valid, true);
    assert.equal(verifiedObs.claims?.video?.canPublish, false);
    assert.equal(verifiedObs.claims?.video?.canSubscribe, true);
    assert.equal(verifiedObs.claims?.video?.canPublishData, false);
    assert.equal(verifiedObs.claims?.attributes?.['openfob.computer_control'], 'false');

    // 2. Host Daemon LiveKit token: ONLY identity allowed TrackSource.SCREEN_SHARE
    const daemonToken = await engine.mintLiveKitTokenForDaemon({
      roomId: 'room-lk',
      daemonId: 'daemon-lk-1',
    });
    assert.equal(daemonToken.canPublishScreen, true);
    assert.equal(daemonToken.carriesComputerControlPrivilege, false);
    const verifiedDaemon = await livekit.verifyToken(daemonToken.jwt);
    assert.equal(verifiedDaemon.valid, true);
    assert.deepEqual(verifiedDaemon.claims?.video?.canPublishSources, [
      trackSourceToString(TrackSource.SCREEN_SHARE),
    ]);
    assert.equal(verifiedDaemon.claims?.attributes?.['openfob.computer_control'], 'false');

    // Human participant claiming "daemon:" identity must be rejected
    await assert.rejects(
      () =>
        livekit.mintToken({
          roomName: paired.room.livekitRoomName,
          roomId: 'room-lk',
          roomSessionId: paired.roomSessionId,
          roomGeneration: 1,
          identity: 'daemon:spoofed',
          name: 'Spoofer',
          kind: 'participant',
          admitted: true,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'RESERVED_DAEMON_IDENTITY',
    );

    // 3. Admit guest -> microphone only, NEVER screen share
    engine.admitMember({
      roomId: 'room-lk',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: guest.member.memberId,
    });
    const participantToken = await engine.mintLiveKitTokenForMember({
      roomId: 'room-lk',
      memberId: guest.member.memberId,
    });
    assert.equal(participantToken.canPublishScreen, false);
    assert.equal(participantToken.canPublishMicrophone, true);
    const verifiedPart = await livekit.verifyToken(participantToken.jwt);
    assert.equal(verifiedPart.valid, true);
    assert.deepEqual(verifiedPart.claims?.video?.canPublishSources, [
      trackSourceToString(TrackSource.MICROPHONE),
    ]);

    // 4. Remove guest -> session token immediately revoked + LiveKit token & room rotated
    const removed = await engine.removeMember({
      roomId: 'room-lk',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: guest.member.memberId,
    });
    assert.equal(removed.snapshot.livekitRoomGeneration, 2);
    assert.throws(
      () => engine.authenticateMemberToken(guest.sessionToken),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'SESSION_TOKEN_REVOKED',
    );

    const postRemoveVerify = await livekit.verifyToken(participantToken.jwt);
    assert.equal(postRemoveVerify.valid, false);
    assert.equal(postRemoveVerify.reason, 'LIVEKIT_IDENTITY_REVOKED');
  } finally {
    engine.close();
  }
});

test('Same-person multi-device login mutex: binding second device revokes first device grant & bumps epoch', () => {
  const engine = new ControlCoreEngine({ dbPath: ':memory:' });

  try {
    const code = engine.requestPairingCode({ daemonId: 'daemon-md-1', roomId: 'room-md' });
    const paired = engine.completePairing({ code: code.code, ownerNickname: 'Owner' });

    // Same person (user-alice) joins from MacBook and iPad
    const aliceLaptop = engine.joinParticipant({
      inviteToken: paired.inviteToken,
      nickname: 'Alice (Laptop)',
      userId: 'user-alice',
      deviceId: 'dev-laptop',
    });
    const aliceTablet = engine.joinParticipant({
      inviteToken: paired.inviteToken,
      nickname: 'Alice (Tablet)',
      userId: 'user-alice',
      deviceId: 'dev-tablet',
    });

    // Admit Laptop & grant command
    engine.admitMember({
      roomId: 'room-md',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: aliceLaptop.member.memberId,
    });
    const grant1 = engine.grantCommand({
      roomId: 'room-md',
      roomSessionId: paired.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: aliceLaptop.member.memberId,
    });
    completeBarrier(engine, 'room-md', grant1.stopRequest.stopId, grant1.epoch);

    const snap1 = engine.getRoomSnapshot('room-md');
    const okTurn = engine.submitTurnFinal('room-md', {
      turnId: 'turn-laptop-1',
      roomSessionId: snap1.roomSessionId,
      trackSid: 'kb-laptop',
      sender: aliceLaptop.member.memberId,
      startedEpoch: snap1.epoch,
      epoch: snap1.epoch,
      mode: 'directed',
      text: '把主标题改成春季公开课',
    });
    assert.equal(okTurn.accepted, true);

    // Owner admits Alice's Tablet (same userId) -> Laptop's command eligibility & grant auto-revoked, epoch bumped!
    const admitTablet = engine.admitMember({
      roomId: 'room-md',
      roomSessionId: snap1.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: aliceTablet.member.memberId,
    });
    assert.ok(admitTablet.stopRequest);
    assert.equal(admitTablet.stopRequest.reason, 'USER_DEVICE_SUPERSEDED');
    assert.equal(admitTablet.snapshot.epoch, snap1.epoch + 1);
    assert.equal(admitTablet.snapshot.grantHolderMemberId, null);

    const laptopView = admitTablet.snapshot.members.find((m) => m.memberId === aliceLaptop.member.memberId);
    const tabletView = admitTablet.snapshot.members.find((m) => m.memberId === aliceTablet.member.memberId);
    assert.equal(laptopView?.canBeDirected, false);
    assert.equal(tabletView?.canBeDirected, true);

    completeBarrier(engine, 'room-md', admitTablet.stopRequest.stopId, admitTablet.snapshot.epoch);

    // Laptop cannot be granted anymore while Tablet is bound
    assert.throws(
      () =>
        engine.grantCommand({
          roomId: 'room-md',
          roomSessionId: snap1.roomSessionId,
          actorMemberId: paired.ownerMember.memberId,
          targetMemberId: aliceLaptop.member.memberId,
        }),
      (err: unknown) => err instanceof ControlCoreError && err.code === 'DEVICE_SESSION_SUPERSEDED',
    );

    // Grant Tablet -> succeeds, while Laptop's turn.final is dropped
    const grant2 = engine.grantCommand({
      roomId: 'room-md',
      roomSessionId: snap1.roomSessionId,
      actorMemberId: paired.ownerMember.memberId,
      targetMemberId: aliceTablet.member.memberId,
    });
    completeBarrier(engine, 'room-md', grant2.stopRequest.stopId, grant2.epoch);

    const snap2 = engine.getRoomSnapshot('room-md');
    const laptopDropped = engine.submitTurnFinal('room-md', {
      turnId: 'turn-laptop-stale',
      roomSessionId: snap2.roomSessionId,
      trackSid: 'kb-laptop',
      sender: aliceLaptop.member.memberId,
      startedEpoch: snap2.epoch,
      epoch: snap2.epoch,
      mode: 'directed',
      text: '越权指令',
    });
    assert.equal(laptopDropped.accepted, false);
    assert.equal(laptopDropped.dropReason, 'DEVICE_SESSION_SUPERSEDED');

    const tabletAccepted = engine.submitTurnFinal('room-md', {
      turnId: 'turn-tablet-1',
      roomSessionId: snap2.roomSessionId,
      trackSid: 'kb-tablet',
      sender: aliceTablet.member.memberId,
      startedEpoch: snap2.epoch,
      epoch: snap2.epoch,
      mode: 'directed',
      text: '把副标题改成限定名额',
    });
    assert.equal(tabletAccepted.accepted, true);
  } finally {
    engine.close();
  }
});
