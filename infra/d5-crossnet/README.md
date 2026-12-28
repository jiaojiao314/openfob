# D5 Cross-Network Deployment and Measurement Runbook

This directory provides self-hosting templates for LiveKit Server and coturn. Copy the examples into a deployment-specific secret/configuration directory, replace all placeholders, and run `docker compose -f docker-compose.yml config` before starting. `preflight-check.ts` validates the expected TURN REST shared-secret directives, generates an expiry-bounded HMAC credential for inspection, and runs an offline loopback HTTP/TCP probe on a dynamic port.

## Port matrix

| Port | Purpose | Transport |
|---|---|---|
| 3478 | TURN | UDP/TCP |
| 443 | TURN TLS fallback | TCP/UDP |
| 7880 | LiveKit signaling/API | TCP |
| 7881 | LiveKit RTC TCP fallback | TCP |
| 7882 | LiveKit RTC media | UDP |

Measure monotonic timestamps for `turn.final`, `executing`, `stepResult`, reconnect start/end, candidate-pair changes, and stop request/ack. Export JSONL and retain participant/network metadata without media. Do not change step-result or heartbeat defaults based on a single run.

LiveKit Server is Apache-2.0 and coturn is BSD-3-Clause. Preserve upstream notices and license texts in any distribution.

## Verified

Offline TypeScript compilation, unit tests, HMAC expiry math, configuration directive checks, and loopback probes are verified locally.

## Unverified until D5 authorization

Public-internet TURN/TLS traversal, restrictive-firewall behavior, and three-person cross-network latency and reconnect distributions have not been run. No live cross-network trial is implied by these templates.
