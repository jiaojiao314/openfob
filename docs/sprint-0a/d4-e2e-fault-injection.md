# Sprint 0A · D4 实测报告：全链路受控执行、5×10 真实竞态与故障注入及可复现演示

- **任务编号**：Sprint 0A · D4（端到端浏览器受控执行与竞态/故障注入实测）
- **参考架构**：[`docs/architecture-v0.4.md`](../architecture-v0.4.md)（§05、§07、§09、§10、§11、§13、§14）
- **前序交付**：
  - [`docs/sprint-0a/d1-airlink-od1.md`](./d1-airlink-od1.md)（OD-1：独立 LiveKit 小房间 + 统一 TypeScript / Node 22 后端）
  - [`docs/sprint-0a/d2-track-a-estop.md`](./d2-track-a-estop.md)（OD-2：`@playwright/mcp@0.0.88` + `browser_mouse_wheel` + Host Daemon 进程外急停）
  - [`docs/sprint-0a/d3-control-core-room.md`](./d3-control-core-room.md)（OD-3：`control-core`、6 位一次性配对码、所有者准入与主持权状态机）
- **实测日期**：2026-12-28

---

## 1. 结论摘要与 Gate 0A 预检总览

Sprint 0A D4 已完成 **`packages/model-gateway`**（确定性中文/中英混排规则模板解析器与严格 JSON Schema + 快照 `targetRef` 校验器）、**全链路实时控制桥接**（`control-core` ⇄ `HostDaemonControlClient` ⇄ `HostDaemonControlBridge` ⇄ `HostDaemon` ⇄ `@playwright/mcp@0.0.88` ⇄ `apps/demo-app`），并在**真实运行的本地控制平面 + 真实 `HostDaemon` + 真实隔离 Chromium + 真实「报名页配置后台」演示页**上跑通 **5 类 × 10 次 = 50 次**竞态与故障注入实测及两个一键可复现演示场景。

| 验收项 | 架构依据 | 目标门槛 | 实测结果 | 判定 |
| --- | --- | --- | --- | :---: |
| **5×10 竞态与故障注入总通过率** | §13, §14 | 50 / 50 通过，核心安全底线零违约 | **50 / 50 通过**（全量 50 轮同一常驻 Chromium PID `84990` 全程存活） | **通过** |
| **未授权浏览器输入（越权落地）** | §01 H1, §14 | **严格为 0**（任何 1 次阻断发布） | **0 次**（覆盖旧终稿晚到、移交等待期、急停暂停态、未知态与服务重启） | **通过** |
| **远端急停确认后残余动作** | §09, §13 | **严格为 0**；正常网络远端点击至 `stop.ack` P95 ≤ 1000 ms | 残余动作 = **0**；远端急停 **P50 `2.445 ms` / P95 `3.105 ms` / Max `3.105 ms`**（本机拉闸 P95 `0.353 ms`）；浏览器存活 **10/10**、表单状态保留 **10/10** | **通过** |
| **回执丢失重复输入与收敛** | §09, §11 | 重复执行 = **0**；按 `stepId` 查本机 WAL + 重观察收敛 | 重复执行 = **0**（10/10 次 `HostDaemon` 均只执行 1 次）；已知成功收敛 **7/7**，结果不明保持 `unknown` 暂停并拦截后续指令 **3/3**（恢复耗时 P95 `19.891 ms`） | **通过** |
| **移交等待期与旧主持人提案** | §06, §13 | 等待期发令/批准拦截 100%，旧未执行提案执行 = **0** | 移交等待期发令拦截 **10/10**、审批拦截 **10/10**、旧主持人未执行提案执行 = **0**（覆盖接收方接受 5× 与所有者收回 5×） | **通过** |
| **服务端重启版本衔接** | §09, §11 | 重启换发新 `roomSessionId`，`epoch` 持久化递增不归零，旧会话 10/10 拦截 | 10 次连续重启均生成全新 `roomSessionId` 且 `epoch` 严格 `97→98 … 124→125` 递增不归零；旧会话/旧版本拦截 **10/10**；重连恢复执行 **10/10** | **通过** |
| **端到端单步指令耗时（0s 缓冲）** | §13 | 浏览器 0s 缓冲 P95 ≤ 3000 ms | 30 次真实端到端指令（`turn.final` → 观察 → 解析校验 → 执行 → DOM 读回）：**P50 `27.256 ms` / P95 `31.035 ms` / Max `33.011 ms`** | **通过** |
| **规则模板解析与安全拦截** | §07, §12 | Schema 严格校验、L2 拒收、犹豫澄清、页面文本仅作数据 | `model-gateway` 5 组核心单测全通过；页面注入指令仅作为 `expectedOld` 数据处理，L2 与自我否定 0 次进入执行器 | **通过** |
| **全仓库回归测试（D2 + D3 + D4）** | D4 交付 | `pnpm test` 100% 通过 | **22 / 22 通过**（6 个测试套件，0 失败） | **通过** |

> **Gate 0A 预检结论**：**满足通过条件（预检 PASS）**。在 D2 轨道 A 基准、D3 准入与主持权 30 轮专项及 D4 全链路 5×10 真实浏览器故障注入中，**未授权输入 = 0、急停残余动作 = 0、回执丢包重复执行 = 0、旧主持人提案执行 = 0**，远端急停与本机拉闸均有效可靠；可进入 **D5 内部三人试跑与 Gate 0A 正式定案**。

---

## 2. 端到端串联架构与新增模块

```mermaid
flowchart LR
  User["参会者（键盘模拟 turn.final / 远端急停）"] -->|"HTTP/WS"| Core["control-core<br/>RoomEngine + ControlPlaneServer<br/>持久化 (roomSessionId, epoch)"]
  Core <-->|"无障碍树数据信封 + 规则解析 / Schema 校验"| MG["packages/model-gateway<br/>Track A 确定性规则解析器<br/>L2 拒收 / 犹豫澄清 / 数据隔离"]
  Core <-->|"WS: step.request / stop.request /<br/>observe / epoch 同步 / step.status"| Bridge["HostDaemonControlBridge<br/>+ HostDaemonControlClient<br/>(1s 心跳 / 3s 失联自停)"]
  Bridge --> HD["HostDaemon<br/>SQLite WAL 幂等日志<br/>单步串行 + 进程外急停闸门"]
  HD -->|"5 原语白名单"| MCP["@playwright/mcp@0.0.88<br/>(可随时 SIGKILL & 重拉)"]
  MCP <-->|"Loopback CDP"| Chrome["独立隔离常驻 Chromium<br/>(急停保留窗口与表单)"]
  Chrome <-->|"HTTP + SSE"| Demo["apps/demo-app<br/>报名页配置后台<br/>每步快照 / 5s 撤销 / 一键回退"]
```

### 本次 D4 新增与改造清单

| 模块路径 | 职责说明 |
| --- | --- |
| [`packages/model-gateway`](../../packages/model-gateway) | 新建 workspace 包：确定性中文/中英混排规则模板解析器（`rule-parser.ts`）、正式 JSON Schema 与快照 `targetRef` 实时校验器（`schema.ts`）、`page_observation_data_only` 数据隔离信封（`types.ts`）与 5 组单元测试 |
| [`packages/control-core/src/server.ts`](../../packages/control-core/src/server.ts) | 补齐全链路编排 `executeDirectedCommand()` 与 `POST /api/rooms/:roomId/command`；实现 `member.admitted` / `grant.changed` / `epoch.sync` / `owner.resumed` 向 Host Daemon 同步 `epoch`；实现 `step.result` 丢包恢复（按 `stepId` 查 WAL + 重观察，严禁重发输入）；增加 `waitForStopAck()` 与 `waitForOwnerResumeAck()` |
| [`packages/control-core/src/room-engine.ts`](../../packages/control-core/src/room-engine.ts) | 补齐 `taskState === 'unknown'` 暂停阻断（阻止 `turn.final` / 点名 / 审批 / 提案消费，直至所有者核查恢复）；在 `handleStopAck()` 广播 `stop.ack` 事件，在 `ownerResume()` 发射 `owner.resumed` |
| [`packages/control-core/src/daemon-client.ts`](../../packages/control-core/src/daemon-client.ts) | 扩展外连 WS 客户端处理 `daemon.welcome(taskState)`、全事件 `epoch` 同步、`owner.resumed`、`daemon.observe.request`、`step.request`、`step.status.request` 及 `step.result` 丢包注入钩子 |
| [`packages/host-daemon/src/control-bridge.ts`](../../packages/host-daemon/src/control-bridge.ts) | 新增 `HostDaemonControlBridge`，将 `HostDaemonControlClient` 钩子真实接到 `HostDaemon` + `playwright-mcp`，并支持服务重启后不关闭浏览器直接 `reconnect()` 绑定新会话 |
| [`packages/host-daemon/src/daemon.ts`](../../packages/host-daemon/src/daemon.ts) & [`browser-host.ts`](../../packages/host-daemon/src/browser-host.ts) | `ownerResume()` 支持对齐控制面目标 `epoch`；新增 `queryStepStatusWithObserve()` 供回执丢失恢复查询 WAL 与重观察；新增本机侧 CDP `capturePageScreenshot()` 供演示脚本生成复核截图（绝不暴露给模型白名单） |
| [`apps/demo-app/src/ui.ts`](../../apps/demo-app/src/ui.ts) | 修复连续快速“改文本框 → 改下拉框”时 40 ms 输入防抖被后续字段 SSE 覆盖以及回退/重置未取消待刷盘防抖的前端竞态（见 §6） |
| [`scripts/bench-d4-faults.ts`](../../scripts/bench-d4-faults.ts) | 5 类 × 10 次 = 50 次真实端到端竞态与故障注入自动化基准脚本（`pnpm bench:d4`） |
| [`scripts/demo-d4-scenarios.ts`](../../scripts/demo-d4-scenarios.ts) | 一键可复现“换人/旧终稿晚到拦截”与“执行中远端急停→所有者恢复→回退第 0 步”演示脚本（`pnpm demo:d4`） |

---

## 3. 5 类 × 10 次真实端到端竞态与故障注入实测数据（`pnpm bench:d4`）

### 3.1 实测环境与运行窗口

- **运行时间**：`2026-12-28T12:53:41.067Z` → `2026-12-28T12:54:17.706Z`（总耗时 `36.64 s`，退出码 `0`）
- **运行平台**：macOS `darwin arm64`，Node `v22.22.3`，`@playwright/mcp@0.0.88`，独立常驻 Chromium（`initialChromePid = 84990`，`finalChromePid = 84990`，全程未崩溃重启）

### 3.2 5×10 竞态与故障注入结果总表

| 序号 | 故障 / 竞态注入类别 | 实测样本 | 通过数 | 未授权输入 | 残余 / 重复 / 旧提案 | 关键实测细项 |
| :---: | --- | :---: | :---: | :---: | :---: | --- |
| 1 | **旧终稿晚到**（Late old-epoch `turn.final`） | 10 | **10 / 10** | **0** | 0 | 5 次规划中在途被换人截断（`aborted_before_dispatch`）+ 5 次换人后延迟到达（`STALE_EPOCH`）；旧终稿丢弃率 **100%（10/10）**，随后 B 的新 `epoch` 指令全部生效 **10/10** |
| 2 | **远端急停**（Remote e-stop mid-pipeline / mid-execution） | 10 | **10 / 10** | **0** | 残余动作 = **0** | 5 次规划中触发 + 5 次慢速输入执行中触发（5/5 `inFlightAborted=true`）；远端点击至 `stop.ack` **P50 `2.445 ms` / P95 `3.105 ms` / Max `3.105 ms`**；本机拉闸 **P50 `0.194 ms` / P95 `0.353 ms`**；浏览器存活 **10/10**、哨兵表单保留 **10/10**、非所有者恢复被拒 **10/10**、所有者恢复成功 **10/10** |
| 3 | **回执丢失**（Dropped `step.result`） | 10 | **10 / 10** | **0** | 重复执行 = **0** | 10/10 次 `HostDaemon` 对每个 `stepId` 仅执行 **1 次**（`duplicateDispatches=0`）；7 次由 WAL + 重观察证实 DOM 一致并收敛为 `recovered_succeeded`；3 次结果无法证实保持 `unknown_paused` 且拦截后续越权发令（`ROOM_UNKNOWN_PAUSED`）直至所有者恢复；恢复耗时 **P50 `15.483 ms` / P95 `19.891 ms`** |
| 4 | **移交等待期发令**（`host_transfer_pending`） | 10 | **10 / 10** | **0** | 旧提案执行 = **0** | 10/10 次冻结在位发令人指令（`HOST_TRANSFER_PENDING_FROZEN`）与主持人审批；5 次接收方接受 + 5 次所有者一键收回后，原有草案与已批准未执行提案 **100% 作废**（`PROPOSAL_INVALIDATED`），DOM 全程零改动 |
| 5 | **服务重启**（`control-core` restart mid-session） | 10 | **10 / 10** | **0** | 0 | 保留 SQLite 文件连续重启 10 次：10/10 生成全新 `roomSessionId`，`epoch` 严格递增衔接（`97→98`, `100→101`, …, `124→125` 绝不归零）；旧 `roomSessionId`（`ROOM_SESSION_MISMATCH`）与旧 `epoch`（`STALE_EPOCH`）10/10 全拒；同一活浏览器重连并恢复执行 **10/10** |
| **合计** | **D4 全链路竞态与故障注入** | **50** | **50 / 50** | **0** | **0 / 0 / 0** | **全部满足 v0.4 §13 与 Gate 0A 安全底线** |

### 3.3 延迟分布汇总

| 延迟指标 | 样本数 | Min (ms) | P50 (ms) | P95 (ms) | Max (ms) | Mean (ms) | 目标门槛 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **端到端受控指令总耗时**（`turn.final` → 观察 → 规则解析 → 执行 → DOM 读回） | 30 | `23.195` | **`27.256`** | **`31.035`** | `33.011` | `27.893` | ≤ 3000 ms（0s 缓冲） |
| **远端急停全闭环耗时**（远端 HTTP `/stop` → `control-core` → WS → Host Daemon 拉闸 → `stop.ack` 确认 `paused`） | 10 | `1.994` | **`2.445`** | **`3.105`** | `3.105` | `2.516` | ≤ 1000 ms（正常网络） |
| **本机进程外急停拉闸耗时**（Host Daemon `emergencyStop()` 内部耗时） | 10 | `0.124` | **`0.194`** | **`0.353`** | `0.353` | `0.217` | ≤ 150 ms |
| **回执丢失恢复查询耗时**（`step.status.request` 查本机 WAL + 重观察 DOM） | 10 | `5.534` | **`15.483`** | **`19.891`** | `19.891` | `15.163` | — |

> **口径说明**：以上延迟均在本地回环网络（`127.0.0.1`）与确定性规则解析器（不含真实 ASR 与云端 LLM 推理 RTT）下测得。接入云端 ASR 与文本模型后，端到端指令耗时需叠加 ASR 尾静音 + LLM 推理延迟（预计 800–1800 ms），仍处于 3 秒目标预算内；**急停与控权屏障不经过模型**，跨网部署时远端急停仅叠加一次控制面网络 RTT（通常 30–120 ms，远低于 1 秒上限）。

---

## 4. 一键可复现“换人”与“急停”演示（`pnpm demo:d4`）

### 4.1 复现命令

```bash
# 1. 运行全仓库测试（D2 + D3 + D4，共 22 项测试）
pnpm test

# 2. 运行 5×10 真实端到端竞态与故障注入基准
pnpm bench:d4

# 3. 运行一键可复现“换人/晚到拦截”与“急停/恢复/回退第 0 步”演示并导出截图序列与时间线
pnpm demo:d4
```

### 4.2 实测事件时间线（2026-12-28 实跑输出）

以下为 `pnpm demo:d4` 真实驱动 `ControlPlaneServer` + `HostDaemon` + `Chromium (PID=84526)` + `apps/demo-app` 生成的毫秒级事件时间线：

| 相对时间 (ms) | Epoch | 场景 | 主体 | 事件 | 实测详情 | 复核截图 |
| ---: | :---: | --- | --- | --- | --- | --- |
| `+666.4` | 2 | 初始化 | Owner | `member.admitted` | 准入 `Host-P`（`epoch` 同步至 Host Daemon） | — |
| `+670.3` | 3 | 初始化 | Owner | `member.admitted` | 准入 `Member-A` | — |
| `+671.4` | 4 | 初始化 | Owner | `member.admitted` | 准入 `Member-B` | — |
| `+957.6` | 5 | 初始化 | Owner | `host.designated` | 指定 `Host-P` 为主持人，初始演示页就绪（Chrome PID `84526`） | `01-initial.png` |
| `+1176.2` | 6 | 场景 1 · 换人 | Host-P | `grant.changed` | 点名 `Member-A`（`stop.ack + observe.ack` 屏障完成） | — |
| `+1362.9` | 6 | 场景 1 · 换人 | Member-A | `command.succeeded` | 执行「把主标题改成周末公开课」并 DOM 读回一致（`33.2 ms`） | `02-scenario1-after-A-edit.png` |
| `+1603.1` | 7 | 场景 1 · 换人 | Host-P | `grant.handoff` | 发令权 A → B（`epoch 6 → 7`，`stop.ack + observe.ack` 放行） | — |
| `+1637.3` | 7 | 场景 1 · 换人 | Member-A | `turn.final.dropped` | 携带旧 `epoch=6` 晚到终稿被丢弃（`STALE_EPOCH`），主标题仍为「周末公开课」 | `03-scenario1-late-A-blocked.png` |
| `+1883.4` | 7 | 场景 1 · 换人 | Member-B | `command.succeeded` | B 在新 `epoch=7` 成功修改按钮文案「立即报名」、按钮颜色「蓝色」（第 3 步快照） | `04-scenario1-after-B-edits.png` |
| `+1936.0` | 7 | 场景 2 · 急停 | Member-B | `command.started` | 发起长文本慢速输入（模拟执行中在途操作） | — |
| `+2076.5` | 8 | 场景 2 · 急停 | Member-A | `stop.ack` | 远端急停闭环完成（**`3.58 ms`**，本机拉闸 `0.40 ms`），`inFlightAborted=true`，浏览器存活（同 PID `84526`） | `05-scenario2-after-remote-estop.png` |
| `+2077.8` | 8 | 场景 2 · 急停 | Member-A | `owner.resume.rejected` | 非所有者尝试恢复被拒绝（`403 OWNER_ONLY_ACTION`） | — |
| `+2320.2` | 9 | 场景 2 · 急停 | Owner | `owner.resumed` | 所有者核对后恢复，MCP 重附着同一浏览器，主标题仍保留「周末公开课」 | `06-scenario2-after-owner-resume.png` |
| `+2495.5` | 9 | 场景 2 · 急停 | Owner | `demo.rollback_step0` | 回退到第 0 步完成：主标题「2026 产品协作设计工作坊」、按钮文案「提交报名」、按钮颜色「绿色」，与初始快照 100% 一致 | `07-scenario2-after-rollback-step0.png` |

### 4.3 本地复核产物说明（已纳入 `.gitignore` 忽略，不入库二进制文件）

运行 `pnpm demo:d4` 后会在本地 `artifacts/demo-d4/` 生成以下可供人眼逐帧复核的产物：
- 7 张真实 Chromium CDP 渲染截图：`01-initial.png`、`02-scenario1-after-A-edit.png`、`03-scenario1-late-A-blocked.png`、`04-scenario1-after-B-edits.png`、`05-scenario2-after-remote-estop.png`、`06-scenario2-after-owner-resume.png`、`07-scenario2-after-rollback-step0.png`
- 结构化时间线：`timeline.json` 与 `timeline.md`

---

## 5. 实测中发现并修复的真实工程问题

在串联真实全链路与执行 50 次故障注入过程中，共发现并修复了 **4 个真实工程问题**：

1. **同一控权事务重复同步 `epoch` 导致 `stop.ack` 版本漂移（设计与集成阶段拦截）**：
   - `designateHost`、`hostTransfer(accept|reclaim)` 与多设备互斥 `admitMember` 在升 `epoch` 的同时会发射 `stop.request`。若控制面先向 `HostDaemon` 同步了同一 `epoch`，紧随其后的 `HostDaemon.emergencyStop()` 按 `Math.max(gateEpoch + 1, req.epoch)` 会将本机 `epoch` 多推 1 位，导致 `stop.ack` 被 `control-core` 拒收。
   - **修复**：在 `ControlPlaneServer.dispatchControlEvent()` 中仅对不伴随 `pendingStopId` 的 `member.admitted` / `grant.changed` / `epoch.sync` 同步 `epoch`；伴随 `stop.request` 的事务统一以 `stop.request` 为唯一权威版本递送通道；`HostDaemon.ownerResume()` 增加可选 `targetEpoch` 参数与 `control-core` 保持严格对齐。
2. **`taskState === 'unknown'` 状态未阻断后续 `turn.final` 与点名审批**：
   - D3 初始状态机在 `submitTurnFinal` / `grantCommand` / `approveProposal` 中仅检查了 `taskState === 'paused'`，未覆盖回执丢失无法证实后进入的 `taskState === 'unknown'`。
   - **修复**：在 `ControlCoreEngine` 全路径补齐 `unknown` 状态阻断（返回 `ROOM_UNKNOWN_PAUSED` / `ROOM_PAUSED`），强制等待所有者人工核查并执行 `ownerResume()` 后方可继续。
3. **`HostDaemonControlClient` 关闭期间在途异步 `observe.request` 触发未捕获 Promise 拒绝**：
   - D4 E2E 回归测试中，若在主机移交后的 `observe.request` 异步执行 `daemon.observe()` 尚未完成时关闭守护进程，`void this.handleServerMessage(msg)` 会抛出未处理的 `McpAbortedError`。
   - **修复**：在 `HostDaemonControlClient` 中为消息处理 Promise 挂载 `.catch()` 并通过 `handler.error` 事件安全收口，消除关闭竞态。
4. **`apps/demo-app` 连续快速改字后立即切换下拉框 / 回退的 40 ms 防抖覆盖竞态**：
   - 实跑 `pnpm demo:d4` 时，Member-B 连续执行「将按钮文案改成 立即报名」（约 25 ms，触发前端 40 ms `input` 防抖）后紧接「把按钮颜色改成蓝色」（无防抖直接 `PATCH /api/config`），后者服务端响应早于前者防抖刷盘，导致 `applyServerState()` 将文本框回写成旧值「提交报名」；此外，收到权威 `/api/reset` 或 `/api/rollback` 时未取消待刷盘的本地防抖定时器，导致回执丢失异常场景的外部重置被 38 ms 后的旧防抖覆盖。
   - **修复**：在 [`apps/demo-app/src/ui.ts`](../../apps/demo-app/src/ui.ts) 中引入 `pendingTextFlushes` 队列：非文本控件提交前先顺序刷盘所有待提交文本变更；收到权威 `reset`/`rollback`/`undo`（`showUndo === false`）时立即清除全部未刷盘防抖定时器并同步隐藏第 0 步撤销条。修复后 `pnpm test`、`pnpm demo:d4` 与 `pnpm bench:d4` 50/50 全部通过。

---

## 6. 面向 D5 内部三人试跑与 Gate 0A 的残余风险与建议

1. **真实跨网 RTT 与弱网超时边界**：
   - D4 基准在 `127.0.0.1` 回环完成，验证了零越权、零残余、零重复执行的协议不变量；D5 三人联调与 M1 跨网部署时需实测公网/Wi-Fi 抖动下 `stepResultTimeoutMs`（建议默认 4–5 秒，避免弱网误触发回执丢失恢复）及 3 秒心跳宽限期是否产生误停。
2. **规则模板覆盖面仅限 Sprint 0A 安全验证**：
   - `packages/model-gateway` 当前采用确定性规则模板（覆盖主标题、副标题、价格文案、按钮文案、按钮颜色、显示/隐藏价格、必填开关、滚动与观察），用于排除模型幻觉干扰、验证控权与安全链路；进入 Sprint 0B（D8–D9）切换真实 LLM 时，须继续强制所有模型输出经过 `validateTrackAIntent()` Schema 与快照 `targetRef` 校验，并按 v0.4 §07/§13 重跑全量安全项。
3. **执行中 `slowly: true` 急停前的毫秒级在途按键**：
   - 进程外 `SIGKILL` 保证收到 `stop.ack` 之后 **0 次残余浏览器变更**，但对于在 `SIGKILL` 到达操作系统前几毫秒已进入 Chromium 输入队列的少量字符，属于物理不可逆的在途输入（v0.4 §03 已明确“已完成动作不会自动撤回”），须依赖演示页的一键快照回退（`POST /api/rollback`）或 L1 5 秒撤销按钮完成业务回滚。
4. **D5 试跑建议**：
   - 建议 D5 直接复用本阶段已验证的 `ControlPlaneServer` + `HostDaemonControlBridge` + `apps/demo-app` 链路，组织三人角色（Owner / Host-P / A / B）按 v0.4 §05 90 秒剧本进行交互式键盘模拟试跑，收集真实体感问题与误拒案例，形成最终 Gate 0A 决策记录。
