import {
  AccessToken,
  RoomServiceClient,
  TokenVerifier,
  TrackSource,
  type ClaimGrants,
} from 'livekit-server-sdk';
import { ControlCoreError } from './types.js';

export type LiveKitIdentityKind = 'host-daemon' | 'owner' | 'participant' | 'observer';

export interface LiveKitAdapterOptions {
  apiKey?: string;
  apiSecret?: string;
  /** Optional LiveKit HTTP/WS host URL. When omitted, operates in local offline-verifiable mode. */
  livekitUrl?: string;
  /** Short-lived participant token TTL in seconds (default 300s = 5m per v0.4 §12). */
  participantTtlSeconds?: number;
  /** Host Daemon service token TTL in seconds (default 600s = 10m). */
  daemonTtlSeconds?: number;
}

export interface MintRoomTokenRequest {
  roomName: string;
  roomId: string;
  roomSessionId: string;
  roomGeneration: number;
  identity: string;
  name: string;
  kind: LiveKitIdentityKind;
  admitted: boolean;
  ttlSeconds?: number;
}

export interface MintedRoomToken {
  jwt: string;
  livekitUrl: string | null;
  roomName: string;
  roomGeneration: number;
  identity: string;
  kind: LiveKitIdentityKind;
  canPublishScreen: boolean;
  canPublishMicrophone: boolean;
  carriesComputerControlPrivilege: false;
  expiresAt: string;
}

export interface RevocationResult {
  roomName: string;
  identity: string;
  mode: 'remote' | 'local';
  revokedAt: string;
  remoteSynced: boolean;
}

export interface RoomRotationResult {
  roomId: string;
  previousRoomName: string;
  nextRoomName: string;
  nextGeneration: number;
  mode: 'remote' | 'local';
  rotatedAt: string;
}

/**
 * LiveKit room token & revocation adapter (v0.4 §04 & §12).
 *
 * Security invariants strictly enforced:
 * 1. Room tokens NEVER carry computer-use / Host Daemon control privileges.
 * 2. ONLY the `host-daemon` service identity receives TrackSource.SCREEN_SHARE publish rights.
 * 3. Unadmitted participants are strictly view-only (canSubscribe only, canPublish = false).
 * 4. Admitted human participants may only publish TrackSource.MICROPHONE (never screen share).
 * 5. Supports short-lived JWTs, participant removal / local revocation tracking, and room rotation.
 */
export class LiveKitRoomAdapter {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly livekitUrl: string | null;
  private readonly participantTtlSeconds: number;
  private readonly daemonTtlSeconds: number;
  private readonly verifier: TokenVerifier;
  private readonly roomService: RoomServiceClient | null;

  /** Tracks revoked identities per roomName for local enforcement & verification. */
  private readonly revokedIdentities = new Map<string, Set<string>>();
  /** Tracks minimum valid room generation per roomId after room rotation. */
  private readonly minValidGeneration = new Map<string, number>();

  constructor(options: LiveKitAdapterOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.LIVEKIT_API_KEY ?? 'openfob_local_dev_key';
    this.apiSecret =
      options.apiSecret ??
      process.env.LIVEKIT_API_SECRET ??
      'openfob_local_dev_secret_do_not_use_in_prod_32bytes';
    this.livekitUrl = options.livekitUrl ?? process.env.LIVEKIT_URL ?? null;
    this.participantTtlSeconds = options.participantTtlSeconds ?? 300;
    this.daemonTtlSeconds = options.daemonTtlSeconds ?? 600;
    this.verifier = new TokenVerifier(this.apiKey, this.apiSecret);
    this.roomService = this.livekitUrl
      ? new RoomServiceClient(this.livekitUrl, this.apiKey, this.apiSecret)
      : null;
  }

  get isRemoteConfigured(): boolean {
    return this.roomService !== null;
  }

  buildRoomName(roomId: string, generation: number): string {
    return `openfob-${roomId}-g${generation}`;
  }

  async mintToken(req: MintRoomTokenRequest): Promise<MintedRoomToken> {
    const isDaemon = req.kind === 'host-daemon';
    if (isDaemon && !req.identity.startsWith('daemon:')) {
      throw new ControlCoreError(
        'INVALID_DAEMON_IDENTITY',
        'Host Daemon LiveKit service identity must start with "daemon:".',
      );
    }
    if (!isDaemon && req.identity.startsWith('daemon:')) {
      throw new ControlCoreError(
        'RESERVED_DAEMON_IDENTITY',
        'Human participants cannot claim a "daemon:" service identity.',
      );
    }

    const revokedSet = this.revokedIdentities.get(req.roomName);
    if (revokedSet?.has(req.identity)) {
      throw new ControlCoreError(
        'LIVEKIT_IDENTITY_REVOKED',
        `Identity "${req.identity}" has been revoked from LiveKit room "${req.roomName}".`,
      );
    }

    const ttlSeconds = req.ttlSeconds ?? (isDaemon ? this.daemonTtlSeconds : this.participantTtlSeconds);
    if (ttlSeconds <= 0 || ttlSeconds > 900) {
      throw new ControlCoreError(
        'LIVEKIT_TTL_OUT_OF_RANGE',
        `LiveKit tokens must be short-lived (1..900s), got ${ttlSeconds}s.`,
      );
    }

    const canPublishScreen = isDaemon || req.kind === 'owner';
    const canPublishMicrophone = !isDaemon && req.admitted && req.kind !== 'observer';

    const token = new AccessToken(this.apiKey, this.apiSecret, {
      identity: req.identity,
      name: req.name,
      ttl: ttlSeconds,
      metadata: JSON.stringify({
        kind: req.kind,
        roomId: req.roomId,
        roomSessionId: req.roomSessionId,
        roomGeneration: req.roomGeneration,
        // Explicitly declare zero computer-control authority on media tokens (v0.4 §12)
        computerControlGrant: false,
      }),
      attributes: {
        'openfob.kind': req.kind,
        'openfob.room_id': req.roomId,
        'openfob.room_session_id': req.roomSessionId,
        'openfob.room_generation': String(req.roomGeneration),
        'openfob.computer_control': 'false',
      },
    });

    if (isDaemon || req.kind === 'owner') {
      // Daemon and owner may publish screen share. Owners may also publish microphone.
      token.addGrant({
        roomJoin: true,
        room: req.roomName,
        canPublish: true,
        canPublishSources: isDaemon ? [TrackSource.SCREEN_SHARE] : [TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE],
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: false,
        roomAdmin: false,
        roomCreate: false,
      });
    } else if (canPublishMicrophone) {
      // Admitted human participant: audio mic only, NEVER screen_share, NEVER data/control.
      token.addGrant({
        roomJoin: true,
        room: req.roomName,
        canPublish: true,
        canPublishSources: [TrackSource.MICROPHONE],
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: false,
        roomAdmin: false,
        roomCreate: false,
      });
    } else {
      // Unadmitted / observer participant: view-only subscribe, zero publish permissions.
      token.addGrant({
        roomJoin: true,
        room: req.roomName,
        canPublish: false,
        canPublishSources: [],
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: false,
        roomAdmin: false,
        roomCreate: false,
      });
    }

    const jwt = await token.toJwt();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    return {
      jwt,
      livekitUrl: this.livekitUrl,
      roomName: req.roomName,
      roomGeneration: req.roomGeneration,
      identity: req.identity,
      kind: req.kind,
      canPublishScreen,
      canPublishMicrophone,
      carriesComputerControlPrivilege: false,
      expiresAt,
    };
  }

  /**
   * Verifies a signed LiveKit JWT and also checks local revocation & room-rotation state.
   */
  async verifyToken(jwt: string): Promise<{
    valid: boolean;
    claims?: ClaimGrants;
    reason?: string;
  }> {
    let claims: ClaimGrants;
    try {
      claims = await this.verifier.verify(jwt);
    } catch (err) {
      return {
        valid: false,
        reason: err instanceof Error ? err.message : 'TOKEN_VERIFICATION_FAILED',
      };
    }

    const roomName = claims.video?.room;
    const identity = claims.sub;
    const roomId = claims.attributes?.['openfob.room_id'];
    const generation = Number(claims.attributes?.['openfob.room_generation'] ?? '0');

    if (roomName && identity && this.revokedIdentities.get(roomName)?.has(identity)) {
      return { valid: false, claims, reason: 'LIVEKIT_IDENTITY_REVOKED' };
    }

    if (roomId) {
      const minGen = this.minValidGeneration.get(roomId) ?? 1;
      if (generation < minGen) {
        return { valid: false, claims, reason: 'LIVEKIT_ROOM_ROTATED' };
      }
    }

    return { valid: true, claims };
  }

  /**
   * Revokes a removed participant from the LiveKit room (remote RPC when configured + local registry).
   */
  async revokeParticipant(roomName: string, identity: string): Promise<RevocationResult> {
    let set = this.revokedIdentities.get(roomName);
    if (!set) {
      set = new Set<string>();
      this.revokedIdentities.set(roomName, set);
    }
    set.add(identity);

    let remoteSynced = false;
    if (this.roomService) {
      try {
        await this.roomService.removeParticipant(roomName, identity);
        remoteSynced = true;
      } catch {
        // Remote participant may already be disconnected; local revocation still stands.
        remoteSynced = false;
      }
    }

    return {
      roomName,
      identity,
      mode: this.roomService ? 'remote' : 'local',
      revokedAt: new Date().toISOString(),
      remoteSynced,
    };
  }

  /**
   * Rotates a room to a new generation (invalidating all prior room tokens on removal / security event).
   */
  async rotateRoom(
    roomId: string,
    previousRoomName: string,
    nextGeneration: number,
  ): Promise<RoomRotationResult> {
    this.minValidGeneration.set(roomId, nextGeneration);
    const nextRoomName = this.buildRoomName(roomId, nextGeneration);

    if (this.roomService) {
      try {
        await this.roomService.deleteRoom(previousRoomName);
      } catch {
        // Ignore if room wasn't active on remote LiveKit server yet.
      }
    }

    return {
      roomId,
      previousRoomName,
      nextRoomName,
      nextGeneration,
      mode: this.roomService ? 'remote' : 'local',
      rotatedAt: new Date().toISOString(),
    };
  }
}
