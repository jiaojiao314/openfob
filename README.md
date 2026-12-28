# openfob

> **Multi-user voice collaboration for controlled computer use** — let a team watch the same screen and safely drive AI edits on web apps and desktop windows via directed voice commands or approve-before-act proposals.

[English](#english) · [中文说明](#中文说明)

> **Status: In Development (Sprint 0A Technical Spike — Pre-release)**  
> Architecture v0.4 is finalized. No packages or public preview have been released yet. Current work is focused on the Sprint 0A spike validating the core safety hypothesis (H1: zero unauthorized actions across handoffs, host transfers, emergency stops, and restarts).

---

<a id="english"></a>

## Overview

`openfob` is an open-source multi-user voice collaboration and host-side control gate for 2–4 participants watching one shared workspace (an editable web application such as a form configuration console, CMS, or online doc, or a desktop editing window).

In typical live reviews, one person has to translate everyone's spoken feedback into mouse and keyboard operations and repeatedly verify the changes. With `openfob`, participants join a shared room via a link: the device owner defines the local workspace boundary and approves member admission, and designates any admitted participant as the host. Unlike autonomous unattended agents, `openfob` is designed to be **controllable, auditable, and interruptible at any time**.

### Core Modes

1. **Directed Push-to-Command**  
   The host grants command eligibility to one admitted participant. Only that granted speaker's Push-to-Talk (PTT, via keyboard shortcut or on-screen button) triggers whitelisted single-step edits. Other participants' speech is ignored for execution.
2. **Discuss-then-Approve**  
   The screen remains frozen while the AI silently records multi-user discussion and generates structured change proposals with source speaker turns, conflict markers, and retractions. Only items explicitly checked and approved by the host (within owner bounds) execute sequentially.

### Authority & Safety Boundaries

- **Device Owner ≠ Host**: Authority is explicitly split into two roles.
  - **Device Owner** controls local pairing, allowed workspace scope, member admission, action risk bounds, optional high-sensitivity dual approval, hard stop/recovery, and can reclaim host authority at any time.
  - **Host** (any admitted participant, defaulting to the owner; transferable via recipient-accepted `host_transfer_pending`) manages speaker grants, mode switches, and proposal approvals within owner bounds.
- **Persisted `(roomSessionId, epoch)`**: Every control handoff, host transfer/reclaim, or emergency stop increments a SQLite-persisted monotonic `epoch` (and server restart or re-pairing mints a new `roomSessionId`). Stale transcripts, old grants, and unexecuted proposals from prior epochs are rejected.
- **Local Host Daemon & Out-of-Band Emergency Stop**: All executors run locally behind the **Host Daemon**; LLMs never hold direct computer-use privileges. Any participant can trigger an emergency stop, which trips an out-of-band gate in the Host Daemon (without relying on MCP `stop` RPC). The UI only displays "Stopped" after Host Daemon returns `stop.ack`, and only the owner can resume execution.
- **Risk Tiers & Privacy Defaults**: Actions are tiered into `L0` (read-only), `L1` (reversible edits with per-step snapshot rollback on the demo page), `L1′` (external editable web apps / desktop edits with a 2-second server-driven `pending_commit` cancel window in directed mode), and `L2` (irreversible/external side-effect actions, excluded from the toolset). Raw audio, video, and full screenshots are not retained by default.

### Dual-Track Executor Roadmap

Both tracks share a common Host Daemon control and emergency-stop layer while keeping localization and post-action verification track-specific:

| Milestone | Track | Executor (License) | Scope & Verification |
| --- | --- | --- | --- |
| **M1** (Preview v0.1, planned) | Track A · Browser | [`microsoft/playwright-mcp`](https://github.com/microsoft/playwright-mcp) (Apache-2.0) | Editable web apps & built-in registration-page config demo; accessibility tree snapshots (`browser_snapshot`) with transient `ref`; DOM read-back verification; isolated browser profile & domain allowlist; per-step snapshot rollback on demo page |
| **M2** (Preview v0.2, planned) | Track B · Desktop | [`open-skydive`](https://github.com/Anil-matcha/open-skydive) (MIT, primary candidate) | Dedicated macOS account/device with Focus (Do Not Disturb) enabled; frame/window-scoped visual coordinates & single-step execution; window-focus verification & post-step frame capture; multi-ASR & multi-model benchmarks |

### Non-Goals (v1)

- No autonomous multi-step agents
- No AI voice replies (TTS) or voice-command stop triggers
- No forcing DOM mutations on non-editable static websites
- No direct control of a primary personal desktop (desktop track requires a dedicated macOS account or machine with Do Not Disturb enabled)

### Current Status

- **Stage**: Architecture v0.4 finalized; entering **Sprint 0A** (5-day technical spike: AirLink reuse vs. standalone room decision, `playwright-mcp` + Host Daemon out-of-band stop verification, and fault/race injection on `(roomSessionId, epoch)`).
- **Next**: Complete Gate 0A → **Sprint 0B** (3–4 days: `open-skydive` desktop track & multi-ASR/model evaluation) → staged previews **M1 (v0.1)** and **M2 (v0.2)**.
- No runnable release is published yet.

### Documentation

- [Architecture v0.4 (`docs/architecture-v0.4.md`)](docs/architecture-v0.4.md) — Full product & technical architecture specification (Chinese)
- [Open Decisions (`docs/open-decisions.md`)](docs/open-decisions.md) — Tracking OD-1 through OD-5 for Sprint 0A / Sprint 0B

### License

Licensed under the [Apache License, Version 2.0](LICENSE). Planned upstream executors (`microsoft/playwright-mcp`, `MiniSkydive` under Apache-2.0; `open-skydive` under MIT) are license-compatible; full third-party attribution and notices will be verified prior to packaging.

---

<a id="中文说明"></a>

## 中文说明

> **多人语音协作与受控电脑操作工具**：让团队看着同一块屏幕，通过语音点名指挥或讨论确认后，安全地驱动 AI 修改浏览器应用与桌面窗口。

> **当前状态：开发中（Sprint 0A 技术探针阶段，尚未发布）**  
> 架构规划稿 v0.4 已定稿，当前正在进入 Sprint 0A 技术探针，优先验证核心安全假设 H1（换人、移交主持权、急停、断线与重启后，旧授权下的动作 0 次落地）。现阶段尚未发布可安装版本或公开预览。

### 核心场景与双模式

面向 2–4 人围看同一工作区（具备编辑态的 Web 应用如表单配置后台、CMS、在线文档，或桌面编辑应用窗口）的协同评审场景，省去“一人把大家口头意见转译为键鼠操作并反复核对”的转述与返工。

1. **模式一 · 点名发令（Directed Push-to-Command）**  
   主持人点名某位已准入成员后，只有该成员按住发令键（键盘快捷键或屏幕按钮）说出的内容才会触发白名单内的单步修改；其他参会者的自由讨论不会触发任何操作。
2. **模式二 · 讨论定稿（Discuss-then-Approve）**  
   切入讨论模式后画面保持静止，AI 静默记录多人发言，整理出带有发言出处、冲突标记与撤回记录的结构化修改提案；只有经主持人逐项勾选批准（且在电脑所有者本机授权范围内）的改动才会按顺序执行。

### 身份与安全边界

- **电脑所有者 ≠ 主持人（Owner ≠ Host）**：
  - **电脑所有者**：掌控本机配对、允许操作的工作区边界、参会者准入审批、动作风险范围、高敏模式二次放行、急停恢复，并可随时一键收回主持权。
  - **主持人**：可由任意已准入参会者担任（默认所有者，移交需经 `host_transfer_pending` 等待接收方确认），在所有者划定的边界内负责点名、切换模式与批准提案。
- **持久化 `(roomSessionId, epoch)`**：复合单调版本键，`epoch` 持久化于 SQLite，每次控权交接、主持权变更或急停均递增；服务重启或重新配对换发新的 `roomSessionId`，杜绝旧转写、旧授权或未执行提案越权落地。
- **本机 Host Daemon 与进程外急停**：所有开源执行器均作为本机受控子进程托管于 `Host Daemon` 之后，模型本身永不持有直接电脑操控权限。任何参会者均可触发急停，由 `Host Daemon` 直接在进程外拉闸封锁输入（不依赖 MCP `stop` RPC），待本机返回 `stop.ack` 回执后界面才显示“已停止”，且仅所有者核对后可恢复。
- **风险分级与隐私边界**：动作划分为 `L0`（只读）、`L1`（可回退演示页修改，提供 5 秒一键撤销）、`L1′`（外部编辑态网站/桌面修改，点名模式下强制 2 秒服务端 `pending_commit` 取消缓冲）与 `L2`（提交、发布、删除、付款等不可逆操作，禁止入集）。默认不留存音视频原件与完整截图；桌面轨道要求使用专用 macOS 账户/设备并开启系统勿扰模式。

### 双轨执行器规划

公共层由 `Host Daemon` 统一负责控权、单步串行与进程外急停，定位与后置校验按轨道特化，分批发布：

- **M1（公开预览 v0.1，规划中）· 轨道 A 浏览器执行器**：基于 [`microsoft/playwright-mcp`](https://github.com/microsoft/playwright-mcp)（Apache-2.0），采用无障碍树快照（`browser_snapshot`）与瞬态 `ref` 定位、DOM 读回校验、独立浏览器配置与域名白名单，附带支持每步快照回退的“报名页配置后台”演示页。
- **M2（公开预览 v0.2，规划中）· 轨道 B 桌面执行器**：首选开源 Skydive 类项目 [`open-skydive`](https://github.com/Anil-matcha/open-skydive)（MIT），采用基于 `frameId` / `windowId` 的视觉坐标单步执行、窗口焦点防偏离核验与执行后截帧，并公开多 ASR / 多模型评测基准。

### 首版不做（Non-Goals）

- 不做无人值守的自主多步 Agent
- 不做 AI 语音播报（TTS）或语音“停止”口令
- 不对不可编辑的普通静态网页强行改 DOM
- 不直接接入日常主力个人电脑（桌面轨道必须使用专用账户或专用设备）

### 文档导航

- [架构规划稿 v0.4（`docs/architecture-v0.4.md`）](docs/architecture-v0.4.md) — 完整产品与技术架构设计
- [待决问题清单（`docs/open-decisions.md`）](docs/open-decisions.md) — 跟踪 Sprint 0A / 0B 的 5 项待决问题（OD-1 ~ OD-5）

### 开源许可

本项目代码采用 [Apache-2.0](LICENSE) 协议开源。
