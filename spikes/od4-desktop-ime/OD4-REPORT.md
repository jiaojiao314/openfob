# OD-4 macOS Desktop Control and Chinese IME Feasibility Report

## Scope and safety

This spike implements a pure Node 22 executor contract and three dry-run IME strategy modules. It never clicks, types, changes focus, or modifies another application window. The benchmark's environment probe is read-only. Accessibility trust is reported as unprobed because checking it through a mechanism that could trigger TCC UI is outside the safety boundary. Real Notes/TextEdit Pinyin entry remains **Unverified pending an owner-authorized foreground sandbox session**.

## Verified contract checks

- 30 corpus cases, with 90 strategy evaluations.
- 27 ordinary actions accepted by the allowlist, binding, epoch, and idempotency guards.
- 3 trap actions rejected, giving 0 unauthorized target passes and 0 stale-epoch passes.
- Duplicate `stepId`, bundle mismatch, and focused-window drift are rejected.
- 50 real child-process `SIGKILL` emergency stops are measured by `hrtime` from signal dispatch to child exit. Observed on this Mac mini: P50 **0.048333 ms**, P95 **0.119875 ms**, maximum **0.410709 ms** across 50 runs. All are below the 150 ms target.

## Strategy comparison

| Strategy | Strength | Main risk | M2 position |
| --- | --- | --- | --- |
| Accessibility `AXValue` direct | Unicode is set as a value, avoiding Pinyin candidate popups | App must expose writable AXValue and preserve expected undo behavior | Preferred primary path where capability probe and undo test pass |
| Atomic clipboard paste | Broad Electron/native app coverage | Clipboard race, focus TOCTOU, and restoration failure | Controlled fallback with focus lock, snapshot, and immediate restore/clear |
| Synthetic keystroke | Works for simple Latin key entry | Active Simplified Chinese Pinyin candidate windows can commit wrong text or leave composition stuck | Avoid for CN text |

## Track B integration

`CONTRACT_PROPOSAL.md` defines the Host Daemon plugin boundary. `open-skydive` should be isolated as the child executor behind this boundary. Its native capabilities must be probed before enabling actions, and every action still passes the daemon's target and version guard. The out-of-band stop path must remain independent from the executor's RPC or stdio channel.

## Recommendation

Proceed with M2 using AXValue direct as the first Chinese text path, clipboard atomic paste as a guarded fallback, and no synthetic keystrokes for Chinese text. Gate rollout on an owner-authorized foreground sandbox session that runs the 20-case mixed CN/EN test, verifies undo behavior, and confirms zero clipboard leakage. Keep the desktop track behind the guard and do not claim native `open-skydive` or interactive IME success from this safe spike.

## Reproduction

```sh
pnpm exec tsc -p spikes/od4-desktop-ime/tsconfig.json
cp spikes/od4-desktop-ime/bench/cn-ime-corpus.json spikes/od4-desktop-ime/dist/bench/cn-ime-corpus.json
node --test spikes/od4-desktop-ime/dist/test/*.test.js
node spikes/od4-desktop-ime/dist/bench/run-spike-bench.js
```

The final benchmark JSON reports the exact macOS version, architecture, command availability, and measured e-stop percentiles. `pbcopy` and `pbpaste` detection does not read clipboard contents.
