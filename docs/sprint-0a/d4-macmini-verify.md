# Sprint 0A D4 Mac mini verification

Date: 2026-12-28 (Asia/Shanghai)

## Scope and environment

- Remote ref verified: `origin/feat/sprint0a-d4-e2e-fault-injection`
- Verified commit: `c9832db6c1445565aae8a4b5f0a875ebda1eda7a`
- Local branch: `chore/macmini-d4-verify-ci`
- Host: Mac mini, Apple silicon (`arm64`)
- macOS: `27.4` (build `26D5036l`)
- Node: `v22.22.0`
- pnpm: `10.13.1`
- System Chrome: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, `Google Chrome 159.0.8154.113`
- Playwright's Chromium cache is absent on this Mac mini. D4 scripts used the system Chrome path through the repository browser host and isolated temporary profiles. No repository source or package configuration was changed.

## Commands and results

| Command | Exit | Result |
| --- | ---: | --- |
| `git fetch origin` and ref inspection | 0 | Remote ref resolved to the verified SHA above. |
| `git switch -c chore/macmini-d4-verify-ci origin/feat/sprint0a-d4-e2e-fault-injection` | 0 | Verification branch created without changing `main` or the feature branch. |
| `pnpm install --frozen-lockfile` | 0 | Lockfile was current, all workspace dependencies available. |
| `pnpm build` | 0 | TypeScript build/typecheck passed. |
| `pnpm test` | 0 | 22/22 tests passed after the minimal adapter fix. The suite was run twice consecutively, both times 22/22. |
| `pnpm bench:d4` | 0 | 50/50 fault-injection runs passed. Metrics are below. |
| `pnpm demo:d4` | 0 | Reproducible D4 scenarios completed and generated seven screenshots plus timeline artifacts under ignored `artifacts/demo-d4/`. |

### D4 benchmark metrics

- Total runs and passes: **50 / 50**
- Unauthorized inputs: **0**
- Residual actions after stop acknowledgement: **0**
- Duplicate executions on receipt loss: **0**
- Old proposals executed: **0**
- Remote e-stop latency, 10 samples: **P50 1.994 ms, P95 3.368 ms, max 3.368 ms**
- Local e-stop block latency, 10 samples: **P95 0.244 ms** (P50 0.137 ms, max 0.244 ms)
- E2E command latency, 30 samples: **P50 24.790 ms, P95 28.738 ms, max 32.379 ms**
- Chromium PID survival: **preserved** (`initialChromePid=74302`, `finalChromePid=74302` in the benchmark)
- Category results: late old-epoch turns 10/10 dropped, remote e-stop 10/10, receipt-loss recovery 10/10, host-transfer pending 10/10, control-core restart 10/10.

## Mac mini guidance

- Use `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` for real-browser checks. Do not assume a Playwright-managed Chromium binary exists.
- Keep each worktree's browser process on an isolated temporary Chrome user-data directory and use an ephemeral demo-server port. This prevents profile locks and port collisions when Track 1, Track 2, and Track 3 run in parallel.
- The benchmark and demo preserved their browser PID and completed cleanly. The full `pnpm test` result is green after the adapter fix.

## Root cause and minimal fix

Chrome 159 exposed a semantic difference in `@playwright/mcp@0.0.88`: `browser_type` with `slowly: true` uses `pressSequentially()`, which appends to the current value. The test's preceding empty `browser_type` call changed the visible DOM value but did not establish replacement semantics for the subsequent slow call, so the server-backed subtitle prefix could reappear and genuine readback correctly returned `READBACK_MISMATCH`.

`packages/executors/playwright-mcp/src/adapter.ts` now sends one guarded `browser_type` call with empty text before a slow edit when the snapshot value is non-empty. The slow edit remains the same whitelisted primitive, all edits still perform a fresh `browser_snapshot` readback, and no script evaluation, coordinate mouse, or policy relaxation was added.

## Gate assessment

### Verified

- PR #5 commit, branch setup, dependency installation, TypeScript build, D4 5x10 benchmark, and D4 demo are verified on this Mac mini.
- Fault-injection safety counters are all zero for unauthorized, residual, duplicate, and old-host execution.

### Unverified or failed

- `pnpm test` is **22/22** on two consecutive runs after the fix.
- No cross-network D5 trial was run.

### Risks and blocker

The Chrome 159 readback mismatch is fixed with the guarded clear-before-slow-type change. PR #5 is **go** as the unified Track 1/2/3 base on this Mac mini, subject to the existing guidance that each parallel worktree uses an isolated temporary Chrome profile and dynamic port.
