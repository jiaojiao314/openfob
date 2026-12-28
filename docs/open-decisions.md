# 待决问题清单（Open Decisions）

本文档整理自 [架构规划稿 v0.4](./architecture-v0.4.md) §14，用于集中跟踪 **Sprint 0A** 与 **Sprint 0B** 期间需要通过实测拍板的 5 项关键技术与产品决策（`OD-1` ~ `OD-5`）。每项待决问题完成实验后，请直接在对应小节补充实测证据、最终结论与决策日期，并同步更新总览表状态。

---

## 总览表

| 编号 | 待决项 | 决定时点 | 判定依据 | 当前状态 |
| --- | --- | --- | --- | --- |
| [OD-1](#od-1) | 复用 AirLink 插件还是独立实现小房间 | Sprint 0A D1 | `room.ts` 扩展点能否承载准入、主持权与 `epoch` 而不改核心调度 | 已定案 |
| [OD-2](#od-2) | `playwright-mcp` 固定提交哈希与滚动工具名称 | Sprint 0A D2 | 实地拉取最新稳定版，核对工具清单与 LICENSE | 已定案 |
| [OD-3](#od-3) | 本机配对交互（6 位配对码 vs 本地回调）与参会者登录方式 | Sprint 0A D3 | 兼顾 10 分钟内跑通体验与防未准入越权 | 已定案 |
| [OD-4](#od-4) | 桌面中文输入方案（`open-skydive` 原生 vs Accessibility API / 受控剪贴板） | Sprint 0B D6–D7 | 20 次中英混排输入成功率 ≥ 19/20 且原剪贴板 0 泄露 | 待决 |
| [OD-5](#od-5) | 上线 ASR、意图模型与桌面视觉模型供应商 | Sprint 0B D8–D9 | 离线回放集与在线沙箱双基准对比结果 + 数据出境合规评估 | 待决 |

> 状态约定：`待决` / `探针中` / `已定案` / `已延后`

---

<a id="od-1"></a>

## OD-1：复用 AirLink 插件还是独立实现小房间

- **当前状态**：已定案
- **决定时点**：Sprint 0A D1
- **关联章节**：[architecture-v0.4.md](./architecture-v0.4.md) §01、§02、§04、§10、§14
- **背景与候选项**：
  - **方案 A（AirLink 插件）**：若 `AirLink`（MIT）的扩展点能够承载所有者准入、主持权分离、`epoch` 版本校验与本机急停，且不改动其核心调度、不会导致其他内置工具绕开授权，则改为向上游贡献插件。
  - **方案 B（LiveKit 独立小房间）**：若改造涉及核心调度或需长期维护大范围分叉，则基于 LiveKit 自建独立小房间，将协作控权模块沉淀为可嵌入核心（`control-core`）。
- **判定依据**：
  - 完整 1 天在独立环境装跑 AirLink，沿 `packages/voice/src/room.ts` 的 `heard`、`route`、`work` 与桌面调用做全链路追踪；
  - 核实扩展点能否承载准入、主持权与 `(roomSessionId, epoch)` 而不改动核心调度，且无旁路工具可绕过授权检查。
- **结论记录**：
  - **最终决策**：**采用方案 B（独立实现轻量 LiveKit 小房间 + 自研 `control-core` 与 `Host Daemon`）**，放弃复用或分叉 AirLink；M1 后端与控权核心统一采用 **TypeScript / Node 22** 单栈，Sprint 0B / M2 桌面执行器与离线评测按协议边界接入 Python 侧车。AirLink 仅保留作 M1 完成后的外部对照组。
  - **决策日期**：2026-12-28
  - **实验依据 / 链接**：[Sprint 0A D1 决策报告：AirLink 源码审查与 OD-1 选型](./sprint-0a/d1-airlink-od1.md)（审查提交 `89853c811988136278d32f1b00b94d9b0ba5060f`，查实无插件架构、`voice.stop()` 不停在途动作、存在 6 条授权旁路及 Linux Docker 强依赖）

---

<a id="od-2"></a>

## OD-2：`playwright-mcp` 固定提交哈希与滚动工具名称

- **当前状态**：已定案
- **决定时点**：Sprint 0A D2
- **关联章节**：[architecture-v0.4.md](./architecture-v0.4.md) §03、§14、附录 B [36]
- **背景与候选项**：
  - 轨道 A 已锁定 `microsoft/playwright-mcp`（Apache-2.0），白名单拟开放 `browser_snapshot`、`browser_type`、`browser_select_option`、`browser_click`（限非提交类控件）及滚动工具，禁用任意脚本注入、文件上传与新开标签页跳转。
  - 需在接入前固定稳定版本的提交哈希（commit SHA），并核实当前版本中滚动工具的确切名称与参数行为。
- **判定依据**：
  - 实地拉取 `microsoft/playwright-mcp` 最新稳定版；
  - 核对完整工具清单（特别是滚动工具名称与可用参数）、依赖项及 `LICENSE` / `NOTICE` 文件。
- **结论记录**：
  - **最终决策**：
    - **锁定版本与上游提交**：npm `@playwright/mcp@0.0.88`（GitHub Tag `v0.0.88`，发布时间 `2026-12-17T23:28:40Z`），上游提交哈希 **`8725bb0ab6791d126c60561ba9c78b2782fe7779`**，许可协议核验为 **`Apache-2.0`**（包内与上游均含完整 `LICENSE`，无额外 `NOTICE` 文件；直接依赖 `playwright@1.67.0-alpha-2026-12-17` 与 `playwright-core@1.67.0-alpha-2026-12-17`，同为 Apache-2.0）。
    - **滚动工具核验结论**：默认模式暴露的 25 个工具中**不含**独立滚动工具；启用 `--caps vision` 后新增 6 个鼠标工具，其中包含无脚本滚动工具 **`browser_mouse_wheel`**（参数 `{ deltaX: number, deltaY: number }`）。为避免放开 `--caps vision` 同组暴露的 5 个坐标鼠标工具（`browser_mouse_move_xy` / `browser_mouse_click_xy` / `browser_mouse_drag_xy` / `browser_mouse_down` / `browser_mouse_up`），`packages/executors/playwright-mcp` 启动子进程时固定传入 `--no-webmcp --block-service-workers --caps vision --cdp-endpoint <url>`，并在适配器入口实施强白名单封禁。
    - **轨道 A 最终白名单（5 原语）**：`browser_snapshot`（禁止 `filename` 落盘）、`browser_type`（强制 `submit: false` 且 `target` 必须为 `^e\d+$` 瞬态引用）、`browser_select_option`、`browser_click`（仅允许非提交/非跳转交互控件，禁止 `link` 与提交/发布/删除类按钮及新标签修饰键）、`browser_mouse_wheel`。显式阻断 `browser_evaluate`、`browser_run_code_unsafe`、`browser_file_upload`、`browser_drop`、`browser_tabs`、`browser_navigate` 等所有非白名单工具。
  - **决策日期**：2026-12-28
  - **实验依据 / 链接**：[Sprint 0A D2 实测报告：OD-2 核验、轨道 A 封装与进程外急停基准](./sprint-0a/d2-track-a-estop.md)（含完整 31 工具核验表与 `pnpm inspect:od2` 可复现脚本）

---

<a id="od-3"></a>

## OD-3：本机配对交互（6 位配对码 vs 本地回调）与参会者登录方式

- **当前状态**：已定案
- **决定时点**：Sprint 0A D3
- **关联章节**：[architecture-v0.4.md](./architecture-v0.4.md) §06、§10、§12、§14
- **背景与候选项**：
  - **本机配对候选**：
    - 方案 A：Host Daemon 主动外连协作服务并生成一次性 6 位配对码，所有者在房间页输入完成绑定；
    - 方案 B：Host Daemon 提供本地回调链接（localhost callback）完成绑定。
  - **参会者登录与准入**：首版不建重型账号体系，参会者通过邀请链接输入昵称获取服务端签发会话令牌进入只看态，需经所有者在 Host Console 点击“准入”或校验一次性准入码后，才具备被点名与接收主持权的资格。
- **判定依据**：
  - 兼顾陌生开发者 10 分钟内跑通的上手体验；
  - 满足防未准入越权要求（未准入成员 0 次受控、已移除成员及旧令牌/同名设备无法重获控制）。
- **结论记录**：
  - **最终决策**：**采用方案 A（6 位一次性数字配对码 + 所有者点击准入）**。
    - **本机配对**：`Host Daemon` 启动后主动外连协作服务（无需开放入站本地监听端口，避免 localhost CSRF / 端口冲突风险），由服务端生成带短有效期（默认 120s）、一次性消费、带失败限频（默认 60s 内最多 5 次）的 **6 位数字配对码**；所有者在房间端提交配对码完成绑定，服务端签发长期设备凭据与初始 `(roomSessionId, epoch=1)`；重新配对自动换发新 `roomSessionId`、递增 `epoch` 并吊销旧设备凭据。
    - **参会者登录与准入**：参会者通过邀请链接输入昵称获取短期会话令牌，默认进入**只看态（`admitted=false`, `canBeDirected=false`）**；仅所有者可签发 `member.admitted`（并递增 `epoch`）；未准入成员严禁被点名或接收主持权；被移除成员旧会话令牌立即失效并触发 LiveKit 房间令牌撤销与房间轮换；同一人多设备登录时同一时刻仅绑定一个发令会话（新绑定自动撤销旧设备发令权并升 `epoch`）。
  - **D3 落地位置**：
    - 配对码生成/校验/限频与成员准入/移除/多设备互斥：[`packages/control-core/src/room-engine.ts`](../packages/control-core/src/room-engine.ts)（`requestPairingCode`、`completePairing`、`joinParticipant`、`admitMember`、`removeMember`、`bindUserCommandDevice`）
    - SQLite WAL 持久化表（`pairing_codes`、`device_credentials`、`members`、`rooms`、`audit_events`）：[`packages/control-core/src/store.ts`](../packages/control-core/src/store.ts)
    - LiveKit 短有效期令牌与移除轮换：[`packages/control-core/src/livekit.ts`](../packages/control-core/src/livekit.ts)
    - HTTP / WebSocket 控制面与 Host Daemon 外连客户端：[`packages/control-core/src/server.ts`](../packages/control-core/src/server.ts)、[`packages/control-core/src/daemon-client.ts`](../packages/control-core/src/daemon-client.ts)
  - **决策日期**：2026-12-28
  - **实验依据 / 链接**：[Sprint 0A D3 实测报告：控制核心、准入与主持权 30 次验收及版本绑定日志](./sprint-0a/d3-control-core-room.md)（配对安全单测 + §13 6×5=30 次准入与主持权测试全通过，未准入成员 0 次受控、旧主持人提案 0 次执行、伪造移交 0 次成功）

---

<a id="od-4"></a>

## OD-4：桌面中文输入方案（`open-skydive` 原生 vs Accessibility API / 受控剪贴板）

- **当前状态**：待决
- **决定时点**：Sprint 0B D6–D7
- **关联章节**：[architecture-v0.4.md](./architecture-v0.4.md) §03、§12、§13、§14
- **背景与候选项**：
  - **方案 A**：直接使用 `open-skydive` 原生 `act` 输入中文；
  - **方案 B（必要自研适配，计入 M2 工期）**：若原生中文输入不可靠，优先采用 macOS Accessibility API（`AXValue`），退化时走“受控临时剪贴板写入（严禁读取主机原有剪贴板，仅写入本次批准文本，粘贴后立即清空）”。
- **判定依据**：
  - 在 Mac mini 专用账户（开启系统勿扰模式）上执行 20 次含中英混排、标点与数字的桌面文本写入基准测试；
  - 要求无乱码、无输入法卡死成功率 **≥ 19/20**，且预置敏感剪贴板内容 **0 泄露**。
- **结论记录（待填写）**：
  - **最终决策**：_待 Sprint 0B D6–D7 填写_
  - **决策日期**：_YYYY-MM-DD_
  - **实验依据 / 链接**：_待补充_

---

<a id="od-5"></a>

## OD-5：上线 ASR、意图模型与桌面视觉模型供应商

- **当前状态**：待决
- **决定时点**：Sprint 0B D8–D9
- **关联章节**：[architecture-v0.4.md](./architecture-v0.4.md) §07、§10、§12、§13、§14
- **背景与候选项**：
  - 架构上四类模型（语音识别 ASR、意图解析、提案生成、桌面视觉）全部解耦并可配置切换；
  - ASR 候选：Deepgram Nova-3 多语种、至少一家国内云识别服务、至少一家本地开源方案（如 FunASR 类），重点测试 30 条含“别”“不”“先不要”与中英混排样本；
  - 文本与桌面视觉模型：通过统一模型网关接入对比（桌面视觉挂在统一模型网关中切换，`open-skydive` 不内置模型决策）。
- **判定依据**：
  - **离线回放集（开环）**：同一输入下对比 Schema 合格率、意图准确率、中文否定约束保留率、无依据执行项数（须为 0）、P50/P95 延迟与单场成本；
  - **在线沙箱任务集（闭环）**：20 项标准端到端任务实测闭环成功率、越界次数（须为 0）与端到端延迟；
  - **数据出境合规评估**：若上线配置涉及境外识别或模型服务，公开预览前须完成个人信息出境评估，同时保留全境内/本地供应商可配置能力。
- **结论记录（待填写）**：
  - **最终决策**：_待 Sprint 0B D8–D9 填写（分别列出 ASR / 意图与提案模型 / 桌面视觉模型）_
  - **决策日期**：_YYYY-MM-DD_
  - **实验依据 / 链接**：_待补充_
