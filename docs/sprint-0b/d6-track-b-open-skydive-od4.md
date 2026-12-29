# Sprint 0B D6-D7 Track B open-skydive OD-4

## Upstream audit

`Anil-matcha/open-skydive` was audited at exact commit `6bfd3c241493bc6109068fadbc0887607bf60f04`. Its `LICENSE` is MIT, compatible with openfob Apache-2.0. The MCP surface includes observe, act and convenience actions, task delegation, mode switching and stop. Track B permits only `observe`, single-step `act`, and `stop`. Multi-line or batch act, full-task delegation, mode switches, and arbitrary shell/script execution are blocked. Quartz native typing uses `CGEventKeyboardSetUnicodeString` with UTF-16 code units. Chinese input behavior remains app-specific, so AXValue is preferred.

## Real Mac mini OD-4 evidence

A dedicated background TextEdit window (`com.apple.TextEdit`, window id `8491`) was used via `orca computer set-value` / AXValue. Independent AppleScript document readback and a clipboard canary verified **20/20** mixed Chinese/English cases, including Simplified Chinese, full- and half-width punctuation, mixed technical terms, multiline, empty clear and rewrite, quotes, and emoji. Clipboard leakage was **0/20**, clipboard mutations were **0/20**, and the original clipboard was restored. Delivery remained in the bound background window without stealing focus. Latency was Min **68.21 ms**, P50 **92.44 ms**, P95 **119.31 ms**, Max **200.49 ms**, meeting the v0.4 §567 target of at least 19/20 and zero leakage.

The harness now performs 50 real child-process terminations. Each iteration spawns a Node child with `setInterval`, sends OS `SIGKILL`, waits for the child exit event, and measures wall-clock latency. On this Mac mini run: P50 **0.041583 ms**, P95 **0.141541 ms**, Max **0.252458 ms**, under the 150 ms target. Unit tests pass **5/5**.

## Recommendation and scope

Use AXValue as the primary Chinese text strategy. Use controlled clipboard paste only as a fallback with snapshot and `finally` restoration. Native open-skydive Unicode events are suitable for ordinary keystrokes, while Chinese IME reliability remains application-specific. WeCom, Feishu, Notion, and other Electron applications remain unverified. Live execution of the upstream Python runtime remains unverified.
