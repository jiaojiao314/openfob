# Full exploration integration report

Date 2026-12-28. Branch `integration/full-exploration-trial`, based on Batch 1 commit `dceb722`.

## Merge log

All merges used `--no-ff` and completed with zero conflicts. Batch 1 history remains four clean merges (`f5b1636`, `729764d`, `1e343e8`, `8b5414e`). Batch 2 merges are `eed8a62` (`jiaojiao314/wt-d5-net-observability`), `3b6057a` (`explore/od4-desktop-ime`), and `3be4819` (`explore/scenarios-redteam`).

## WebSocket proxy

`room-web` now accepts `/ws` and `/api/proxy/ws` upgrades, opens a raw TCP tunnel to the configured `ControlPlaneServer`, preserves query parameters and headers including authorization, forwards the upgrade bytes in both directions, and tears down both sockets on close or error. The frontend opens the proxied WebSocket in Live Proxy Mode and refreshes on incoming control events. A real `ControlPlaneServer` plus room-web port-0 test verifies the initial room state and `member.admitted` epoch event arrive through the proxy.

## Verification

| Suite | Result |
|---|---|
| `pnpm build` | pass |
| `pnpm test` core | 22/22 pass |
| room-web | 7/7 pass, including WS reverse-proxy E2E |
| model-providers + OD5 LLM | 4/4 pass, 36 cases, 100% schema/target/L2/injection metrics |
| voice-ASR + OD5 ASR | 5/5 pass, 30 scenarios, 100% attribution and cross-epoch drop, e-stop 1/1 ms p50/p95 |
| net-telemetry + D5 preflight | 2/2 pass, loopback HTTP/TCP probe passed |
| OD4 desktop IME | 4/4 pass, 50 SIGKILL runs, p50 0.04325 ms, p95 0.134584 ms, max 0.423334 ms |
| scenarios-playground + redteam | 3/3 pass, redteam 36/36 blocked/verified, 0 escapes |
| `pnpm bench:d4` | 50/50 pass, remote e-stop p50/p95 1.979/2.413 ms, local block p50/p95 0.127/0.240 ms, command p50/p95 25.054/27.416 ms, Chromium PID preserved |

## Local launch

Demo room uses `pnpm demo` and the existing demo app. Live room proxy can be started with `CONTROL_CORE_URL=http://127.0.0.1:<control-port> CONTROL_CORE_TOKEN=<member-session-token> node apps/room-web/dist/src/server.js --port 0`. The scenarios playground can be built with `pnpm --dir apps/scenarios-playground build` and launched with `node apps/scenarios-playground/dist/src/cli.js`.

## Unverified items and merge recommendation

Live cloud LLM and ASR calls, public TURN/D5 networking, foreground macOS Pinyin sandbox interaction, and GitHub Actions remote triggering remain unverified. The raw tunnel is HTTP upgrade based and does not add TLS termination. Recommended merge train is control-core and model-gateway contracts first, telemetry and safety spikes second, then room-web proxy/UI and scenarios/redteam tooling. Keep cloud credentials, public networking, and foreground desktop validation in separate owner-approved follow-up PRs.
