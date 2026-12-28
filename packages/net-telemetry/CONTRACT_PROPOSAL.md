# D5 Network Telemetry Contract Proposal

This proposal adds a read-only observability boundary for `(roomSessionId, epoch, stepId)` and monotonic-clock timestamps. `RtcStatsDiffer` accepts sequential cumulative WebRTC stats and emits interval metrics with deterministic candidate-pair classes. `CrossNetTimelineCorrelator` accepts network, LiveKit, and control events including `turn.final`, `executing`, `stepResult`, `stop.request`, `stop.ack`, and `observe.ack`, and emits JSONL plus percentile summaries.

Records should preserve source timestamps, room session, epoch, and step identity. Producers must never use telemetry to authorize, retry, or mutate control defaults. Safety summaries report old-epoch actions, duplicate step IDs, and residual work after stop acknowledgement. The diagnostic report measures observed RTT and heartbeat margins against the existing 4,000 ms step-result option default and 3,000 ms heartbeat watchdog without changing either value.
