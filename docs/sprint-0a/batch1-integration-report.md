# Batch 1 local integration report

Date 2026-12-28. Branch `integration/batch1-merge-trial`, based on `c9832db`.

## Merge trial

All four merges used `git merge --no-ff` and completed with zero conflicts.

| Branch | Merge commit |
|---|---|
| `chore/macmini-d4-verify-ci` | `f5b1636` |
| `explore/llm-proposal-gateway` | `729764d` |
| `explore/voice-asr-pipeline` | `1e343e8` |
| `explore/room-web-ui` | `8b5414e` |

## Contract wiring

- Added workspace build references and package metadata for `room-web`, `model-providers`, and `voice-asr`.
- Added a typed Discuss-then-Approve provider integration test. It verifies proposed Track A cards and L2 cards are blocked.
- Added typed ASR integration coverage for same-epoch `turn.final`, cancellation-window delivery, stale epoch drops, and urgent `estop.voice_trigger`.
- Live Proxy Mode forwards `/api/proxy/*` to a real `ControlPlaneServer`, forwards bearer credentials, and has a port-0 integration test covering pairing, admission epoch bump, grant handoff barrier, proposal creation, and emergency stop.
- Added offline benchmark TypeScript configs and fixed compiled benchmark module paths.

## Verification

| Suite | Result |
|---|---|
| `pnpm build` | pass |
| `pnpm test` | 22/22 pass |
| model-providers tests | 4/4 pass |
| voice-asr tests | 5/5 pass |
| room-web tests | 6/6 pass |
| OD5 LLM offline | 36 cases, 100% schema/target/L2/injection metrics, 0 ms measured p50/p95 rounded |
| OD5 ASR offline | 30 scenarios, attribution 100%, cross-epoch drop 100%, e-stop p50/p95 1/1 ms |
| `pnpm bench:d4` | 50/50 pass, e2e command p50 25.498 ms, p95 28.004 ms, max 32.952 ms, Chromium PID preserved |

## Risks and unverified items

The room-web proxy currently exposes the explicit `/api/proxy` path and does not add a browser WebSocket reverse proxy. The integration test validates control-plane HTTP and barrier state, while a live Host Daemon acknowledgement round-trip and real external ASR/provider calls remain unverified. OD5 benchmark latency is offline rule/mock timing and should not be treated as provider network latency. Recommended review order is control-core/model-gateway contract changes, then voice/model adapters, then room-web proxy and UI.
