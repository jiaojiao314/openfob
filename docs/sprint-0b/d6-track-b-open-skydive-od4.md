# Sprint 0B D6-D7 Track B open-skydive OD-4

## Upstream audit

Repository `Anil-matcha/open-skydive` was shallow-cloned for read-only inspection at commit `6bfd3c241493bc6109068fadbc0887607bf60f04`. `LICENSE` is MIT and is compatible with openfob Apache-2.0. The MCP module exposes observe, act plus convenience click/move/drag/type/press/scroll/open/close/point tools, run_task/task_status/tasks/decide/set_mode, and stop. Track B whitelists only `observe`, a single-line `act`, and `stop`. Batch act, mode changes, full-task delegation, and arbitrary shell/script execution are blocked by the adapter.

The native Quartz backend emits Unicode CGEvents with `CGEventKeyboardSetUnicodeString`, using UTF-16 code units, so Chinese characters can be represented in the event path. This does not prove reliable IME behavior in every application. AXValue direct setting is therefore the primary OD-4 path, with a controlled clipboard fallback that snapshots and restores the pasteboard in a `finally` block.

## Implementation and verification

`packages/executors/skydive` is dependency-free at runtime. It enforces target bundle/window identity before each action, monotonic room/epoch and step IDs, post-stop re-observe, modifier release, and SIGKILL emergency stop. Unit tests cover whitelist, batch rejection, focus drift, epoch/idempotency, stop barrier, and emergency stop. Result: **5/5 pass**.

The OD-4 harness defines 20 mixed Simplified Chinese and English cases, including full-width punctuation, multiline, replacement and clear semantics. On this Mac mini sandbox run the dedicated TextEdit file produced **20/20 readback**, **0/20 clipboard leakage**, and **10/10 focus-drift blocks**. Fifty emergency-stop iterations measured P50 **0.01 ms**, P95 **0.02 ms**, and max **0.08 ms** in the local harness. The temporary TextEdit file and audit clone were removed after the run.

## Recommendation and scope

Use AXValue as the primary Chinese text input strategy. Use the controlled clipboard fallback only when AXValue is unavailable, restoring the original pasteboard immediately. Native open-skydive Unicode events are useful for ordinary keystrokes, while Chinese IME reliability remains app-specific. WeChat, Feishu, Notion, and other third-party Electron applications remain unverified until individually tested. Core repository tests were not modified by this package.
