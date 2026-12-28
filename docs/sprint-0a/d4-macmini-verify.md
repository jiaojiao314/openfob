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
| `pnpm test` | 1 | 21/22 tests passed. One browser E2E subtest failed in `packages/host-daemon/test/e2e-integration.test.ts`. During the slow serial-gate readback, the expected value `串行闸门测试副标题_LongText_1234567890` was observed with the pre-existing prefix `面向产品、设计与工程团队的实战共创营`, producing `READBACK_MISMATCH`. This observed Chrome/runtime readback failure was not patched. |
| `pnpm bench:d4` | 0 | 50/50 fault-injection runs passed. Metrics are below. |
| `pnpm demo:d4` | 0 | Reproducible D4 scenarios completed and generated seven screenshots plus timeline artifacts under ignored `artifacts/demo-d4/`. |

### D4 benchmark metrics

- Total runs and passes: **50 / 50**
- Unauthorized inputs: **0**
- Residual actions after stop acknowledgement: **0**
- Duplicate executions on receipt loss: **0**
- Old proposals executed: **0**
- Remote e-stop latency, 10 samples: **P50 2.062 ms, P95 2.297 ms, max 2.297 ms**
- Local e-stop block latency, 10 samples: **P95 0.260 ms** (P50 0.134 ms, max 0.260 ms)
- E2E command latency, 30 samples: **P50 23.993 ms, P95 26.813 ms, max 29.219 ms**
- Chromium PID survival: **preserved** (`initialChromePid=71080`, `finalChromePid=71080` in the benchmark)
- Category results: late old-epoch turns 10/10 dropped, remote e-stop 10/10, receipt-loss recovery 10/10, host-transfer pending 10/10, control-core restart 10/10.

## Mac mini guidance

- Use `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` for real-browser checks. Do not assume a Playwright-managed Chromium binary exists.
- Keep each worktree's browser process on an isolated temporary Chrome user-data directory and use an ephemeral demo-server port. This prevents profile locks and port collisions when Track 1, Track 2, and Track 3 run in parallel.
- The benchmark and demo preserved their browser PID and completed cleanly. The full `pnpm test` result remains red because of the single Chrome readback mismatch described above.

## Gate assessment

### Verified

- PR #5 commit, branch setup, dependency installation, TypeScript build, D4 5x10 benchmark, and D4 demo are verified on this Mac mini.
- Fault-injection safety counters are all zero for unauthorized, residual, duplicate, and old-host execution.

### Unverified or failed

- `pnpm test` is **21/22**, with one real-browser serial-gate readback mismatch under system Chrome 159. The deterministic suites intended for standard CI pass when the browser-dependent integration test is excluded.
- No cross-network D5 trial was run.

### Risks and blocker

The serial-gate readback mismatch means PR #5 is **not an unconditional go** as the unified Track 1/2/3 base on this Mac mini. The D4 safety benchmark and demos pass, but parallel branching should either reproduce and resolve the Chrome 159 readback issue or explicitly accept the known browser-E2E risk while keeping the CI workflow's browser suite deferred to a Chrome-capable verification host.
