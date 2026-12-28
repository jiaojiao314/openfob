# Sprint 0A · D1 决策报告：AirLink 源码审查、扩展点评估与 OD-1 选型

- **任务编号**：Sprint 0A · D1 / Open Decision `OD-1`
- **参考架构**：`Multiplayer-AI-Computer-Architecture-v0.4.md`（§01、§02、§04、§06、§09、§10、§11、§14、附录 A）
- **审查对象**：[`MemoAir-labs/Airlink`](https://github.com/MemoAir-labs/Airlink)
- **审查提交**：`89853c811988136278d32f1b00b94d9b0ba5060f`（简称 `89853c81`，MIT 许可；注：内部依赖 `@livekit/local-inference@0.2.7` 存在 LiveKit Model License 例外）
- **审查日期**：2026-12-28

---

## 1. 结论摘要（OD-1 决策）

> **OD-1 推荐结论：选择「独立实现轻量 LiveKit 小房间 + 自研控权核心（`control-core` + `host-daemon`）」，明确拒绝「基于 AirLink 扩展点开发插件或分叉 AirLink」路线。**

### 核心裁决理由（5 条源码级关键依据）

1. **零官方插件架构，且说话人身份在语音路由前即被丢弃**：AirLink 在 `89853c81`（即当前最新 `main`）中无任何插件/拦截器机制。`packages/voice/src/room.ts` 的 `heard(person, text)`（`L263–L281`）在调用 `deps.route(text, agents)`（`L39, L273`）时完全不传 `person`、`roomSessionId` 或 `epoch`，且 `pending.set(agent.id, ...)`（`L277`）与 `answer()`（`L224`）会将多名不同说话人的转写直接用空格拼接，无法在不修改核心调度的前提下承载“仅被点名者可发令”。
2. **打断语音（`voice.stop()`）完全不会中止在途的电脑/浏览器动作**：`bargeIn()`（`packages/voice/src/room.ts:283–293`）仅调用 `voice.stop()` → `interruptQuietly(session)` → `session.interrupt()`（`packages/voice/src/livekit.ts:304–310, L692`），仅截断 LiveKit TTS 音频播报。`work(task)` 以 fire-and-forget 方式派发给 Agent Harness（`livekit.ts:592–595` → `bridge/index.ts:879–921`），全链路（`VoiceRoom`、`Bridge`、`Harness`、`browser.ts`、`desktop.ts`、`control.mjs`）无 `AbortSignal`、无中断 RPC、无 `stop.ack`，且单次 `browser-ops`/`desktop-ops` 可批处理最多 20 个动作（`protocol/index.ts:946, L1116`）。
3. **“人工占用检查”仅为 3 秒自动过期的内存协同锁，非授权或急停闸门**：`docs/desktop.md:76–78` 所述的占用检查实际由 `createInputMux`（`packages/browser/src/index.ts:108–149`）实现，`humanIdleMs = 3000`、`lapseMs = 10_000`。人类停止操作 3 秒后 Agent 即可自动抢回控制权（`L135`），且仅在批处理动作间隙检查、不中止正在执行的 `xdotool`（最长超时 10 秒，`docker/desktop/control.mjs:17`）或 Agent 循环。
4. **存在 6 条可绕过统一授权闸门的旁路通道**：包括浏览器直调 `POST /v1/docs/:doc/transcript` 触发 `onSpoken → bridge.onTurn`、聊天/编辑静默事件自主触发 `onTurn`、任意频道成员通过 WebSocket `onStateless` 直接 `drive` 浏览器/桌面、`run_code` / `schedule_runner` 定时脚本通过 `bridge.callTool` 自主调用 `act_live_browser` / `act_live_desktop`、**`access: "suggest"` 的 Agent 实际可直接执行 `browser-ops`/`desktop-ops`（无建议态拦截）**，以及 300 秒无 `epoch`/无撤销列表的静态 JWT。
5. **运行时依赖与目标形态存在根本错位**：AirLink 强制依赖 Node 24、PostgreSQL 16、LiveKit 及 5 个 Docker 容器（Linux X11 `neko` 浏览器与 XFCE 桌面、`bubblewrap` 特权沙箱），且 `@memo-air/voice` 强绑 AI TTS 播报（无 TTS/Talker 密钥即不可用，`packages/voice/src/index.ts:60–65`），不支持 macOS 本机无容器试跑，与 openfob v0.4 的“macOS 本机 Host Daemon + `ScreenCaptureKit` + `playwright-mcp`/`open-skydive` + SQLite + 无 AI TTS”目标完全背离。

---

## 2. 审查基准与提交差异核查（`89853c81` vs 最新 `main`）

在临时隔离目录克隆 `https://github.com/MemoAir-labs/Airlink` 后核验：

| 检查项 | 实测结果 |
| --- | --- |
| v0.4 附录 A 固定提交 | `89853c811988136278d32f1b00b94d9b0ba5060f` |
| `origin/main` 最新 `HEAD` | `89853c811988136278d32f1b00b94d9b0ba5060f`（提交时间 2026-10-28，`docs: README invites teams to the hosted waitlist`） |
| `git log 89853c81..HEAD` 差异 | **0 commits**（完全一致，无新增插件机制、无控权模型变更、无架构重构） |
| 上游最近一次功能迭代（`v0.2.0` 之前） | `e0c4c5b`、`888b01b`、`aa7d9e5`：新增了 `run_code`/`schedule_runner`（允许脚本反调房间工具）、频道摘要、记忆召回、更多 TTS 语音供应商——方向进一步偏向“自主多 Agent 协作工作台”，而非“受控单步电脑操作闸门” |
| 包成熟度与许可注意点 | `@memo-air/voice` README 明确标注 `Experimental: the voice layer's API may change in any 0.x minor release` 且 `Not yet published to npm`（`packages/voice/README.md:3–4, L29–L30`）；其依赖 `@livekit/local-inference@0.2.7` 使用 LiveKit Model License 模型权重例外（`L25–L27`） |

---

## 3. 核心链路源码深度追踪与证据表

> 所有路径与行号均锁定于 `MemoAir-labs/Airlink` 提交 `89853c811988136278d32f1b00b94d9b0ba5060f`。

### 3.1 语音调度链路：`heard` → `route` → `work` 与 `bargeIn` → `voice.stop()`

```mermaid
flowchart TD
  EAR["openEar · livekit.ts:427<br/>隐藏参与者 ear:&lt;identity&gt;<br/>仅订阅本人麦克风"] -->|onInterim| BI["bargeIn · room.ts:283<br/>仅英文正则 gate.ts:26"]
  BI -->|仅触发| VSTOP["voice.stop() · room.ts:292<br/>session.interrupt() · livekit.ts:306<br/>只停 TTS，不停在途动作"]
  EAR -->|onTurn| HEARD["heard(person, text) · room.ts:263<br/>写转写后丢弃 person 身份"]
  HEARD --> ROUTE["deps.route(text, agents) · room.ts:273<br/>无说话人/无 epoch"]
  ROUTE --> PEND["pending.set(agent.id, ...)<br/>room.ts:277 · 多人转写拼接"]
  PEND --> ANS["answer() · floor.request · room.ts:217"]
  ANS --> REPLY["voice.reply(turn) · Talker LLM + TTS"]
  ANS -->|Talker/TTS 失败兜底| WORK
  REPLY -->|LLM 调 work 工具<br/>fire-and-forget · livekit.ts:592| WORK["deps.work(agent, task) · room.ts:176<br/>→ bridge.work · bridge/index.ts:879"]
  WORK --> ENQ["enqueue(agent:chatDoc) · bridge/index.ts:854<br/>无 AbortSignal / 无取消入口"]
  ENQ --> HARN["harness.run() · pi.ts:67 / acp.ts:142<br/>多轮自主工具循环"]
  HARN -->|act_live_browser / act_live_desktop<br/>单次最多 20 ops| OPS["browser.ts:732 / desktop.ts:628<br/>无急停接口 / 无 stop.ack"]
```

**关键源码证据表（语音与打断链路）**：

| 模块与文件 | 函数 / 符号 | 行号 | 源码事实与对 openfob 的直接影响 |
| --- | --- | --- | --- |
| `packages/voice/src/room.ts` | `VoiceRoomDeps` | `L32–L54` | `route(text, agents)` 与 `work(agent, task)` 接口签名均**不包含 `person`、`roomSessionId`、`epoch` 或 `AbortSignal`** |
| `packages/voice/src/room.ts` | `heard` | `L263–L281` | 写入转写时有 `person.id`（`L269`），但进入 `routeOrGiveUp(text, agents)`（`L273`）后丢弃说话人；`pending` 按 `agent.id` 聚合，不同人的发言被 `join(" ")` 合并（`L224, L277`） |
| `packages/voice/src/room.ts` | `voiceOf` (`work` hook) | `L172–L205` | 注释明确写明 `Runs detached from the talker`；即便房间 `close()`（`L407–L430`），在途 `deps.work` 仍继续运行并写入聊天（`L174–L179`） |
| `packages/voice/src/room.ts` | `answer` | `L213–L244` | 当语音/TTS 报错时（`L233–L240`），直接 `void deps.work(agent, turn)` 绕过 Talker 派发执行 |
| `packages/voice/src/room.ts` | `bargeIn` | `L283–L293` | 仅在 `floor.speakingAgent()` 非空时调用 `voice.stop()`（`L292`）；**不触碰 `deps.work`、Bridge 队列或任何在途执行器** |
| `packages/voice/src/gate.ts` | `wordsOf` / `isBargeIn` | `L1, L26–L42` | `wordsOf` 使用正则 `/[a-z0-9'-]+/g`（`L27`），**纯中文语音打断返回空数组，永远无法触发 barge-in** |
| `packages/voice/src/livekit.ts` | `interruptQuietly` / `openVoice` | `L304–L310, L584–L597, L692` | `stop()` 仅调用 `session.interrupt()` 截断 TTS 播报；`work` 工具执行 `options.work(task)` 不 `await`（fire-and-forget）并立刻返回 `"Started..."` |
| `packages/bridge/src/index.ts` | `Harness` / `enqueue` / `work` | `L58–L67, L854–L862, L879–L921` | `Harness.run` 无取消参数；`enqueue` 为不可取消的 Promise 链；`work()` 直接将自然语言 `task` 交给自主多步 Harness 执行 |
| `packages/bridge/src/pi.ts` | `piHarness` | `L57–L99` | 直接 `await session.prompt(prompt)`（`L86`），未向外部暴露中止句柄 |
| `packages/bridge/src/acp.ts` | `answerPermission` / `startSession` / `acpHarness` | `L26–L40, L44–L129, L131–L180` | `answerPermission` 通过 `JSON.stringify(params.toolCall).includes(name)` 子串匹配自动放行所有房间工具（`L30–L35`）；仅有整进程 `child.kill()` 的 `close()`，且未与任何停止/打断信号相连 |

**直接回答核心问题**：**打断语音（`voice.stop()`）绝对不会中止在途的电脑或浏览器动作。** 它只对应 v0.4 §02 所区分三件事中的第一件（“让 AI 闭嘴”），完全无法做到“禁止 AI 再点下一步”和“确认上一次点击是否生效”。

---

### 3.2 桌面与浏览器执行路径及“人工占用检查”

| 链路 | 文档声称 | 真实实现路径（文件与行号） | 架构实质与差距 |
| --- | --- | --- | --- |
| **桌面执行** | `docs/desktop.md:1–78` | `packages/tools/src/index.ts:817–831`（`act_live_desktop`，1–20 ops）→ `packages/bridge/src/index.ts:692–696` → `POST /v1/docs/:doc/desktop-ops`（`packages/server/src/agent_ops.ts:1159, L1403–L1413`）→ `desktopRooms.runOps()`（`packages/server/src/desktop.ts:628–709`）→ `selfHostedDesktopProvider`（`packages/desktop/src/session.ts:146–246`）→ `docker/desktop/control.mjs:207–245`（`xdotool` / `scrot`）或 `e2bDesktopProvider`（`session.ts:62–126`） | 目标机是 **Linux X11 Docker 容器（neko XFCE）或 E2B 云沙箱**，非 macOS 本机；单次可连续跑 20 步（每步后 `sleep(500)`，`desktop.ts:51, L493`）；`control.mjs` 允许 `launch("terminal")` 启动 `xfce4-terminal`（`L34–L35`），无窗口焦点校验、无 `frameId` 校验、无本机 Host Daemon |
| **浏览器执行** | `docs/architecture.md:194–201` | `packages/tools/src/index.ts:763–777`（`act_live_browser`，1–20 ops）→ `POST /v1/docs/:doc/browser-ops`（`agent_ops.ts:1158`）→ `browserRooms.runOps()`（`packages/server/src/browser.ts:732–806`）→ 原生 CDP WebSocket（`packages/browser/src/cdp.ts:41–82`）→ Docker `neko` Chromium + Pinning Proxy（`packages/browser/src/proxy.ts`） | 基于自研 CDP + 无障碍树大纲（`packages/browser/src/index.ts:153–375`），**不是 `microsoft/playwright-mcp`**；Pinning Proxy 强拒 `localhost`/`127.0.0.1` 与私网地址（`browser/index.ts:383–489`），与本地演示页冲突；同样支持单次 20 步批处理（每步后 `sleep(400)`，`browser.ts:58, L537`） |
| **浏览器扩展共享页** | `packages/server/src/browser.ts:580–624` | `createExtensionSession`（`packages/server/src/extension_session.ts:34–208`） | 通过 Hocuspocus `onStateless` 将点击/输入发给扩展侧栏等待单人审批（超时 90 秒，`L15`），但仍强耦合 Yjs/Hocuspocus，无 Owner≠Host 角色隔离、无 `epoch`、无 150ms 进程外急停 |
| **“人工占用检查”** | `docs/desktop.md:76–78` | `createInputMux`（`packages/browser/src/index.ts:108–149`），被 `desktop.ts:164, L382–L393, L674–L682` 与 `browser.ts:168, L478–L489, L772–L780` 共用 | 1) 纯内存时间戳锁，`humanIdleMs = 3000`、`lapseMs = 10_000`（`L109–L110`）；人类停手 **3 秒**后 Agent 即可合法抢占（`L135`）；<br>2) 仅在 `for (const op of parsed.data.ops)` 每步开始前检查，**无法打断正在执行的 `xdotool`（超时 10s）或 CDP 调用**；<br>3) `desktop.ts:664` 与 `browser.ts:761` 在 `claim()` 成功前就先覆盖了 `room.driver = claims.actor`；<br>4) 失败仅返回错误文本给 LLM，不会中止 Agent 会话 |

---

### 3.3 参与者身份、独立音轨路由与权限模型

| 维度 | 真实实现位置 | 实现机制与评估 |
| --- | --- | --- |
| **身份认证** | `apps/airlink/server/identity.ts:16–53`、`apps/airlink/server/api.ts:420–432` | 无账号、无角色体系。任何人访问 `POST /api/me` 提交任意昵称即可获得 HMAC 签名的 `airlink_person` Cookie。`main.ts:528–533` 与 `docs/security.md:36–38` 明确声明“任何能连上服务的人都可用任意名字加入” |
| **准入与成员管理** | `apps/airlink/server/store.ts:156–169, L231`、`apps/airlink/server/api.ts:233–249, L574–L630` | `#general` 默认 `is_open = true` 对所有人开放；私有频道中**任意已有成员**（`memberChannel()`，`api.ts:578`）均可任意增删人类或 Agent 成员，且所有成员获签 `access: "write"`（`api.ts:243`）。不存在 Owner ≠ Host 分离，也不存在“仅所有者准入” |
| **全局配置权限** | `apps/airlink/server/api.ts:953–974` | `PUT /api/settings` 与 `PUT /api/agents` 仅校验 `readPerson` Cookie（`L467`），**不校验是否所有者或频道成员**——任意已连入浏览器都可修改 API Keys、默认模型、Harness 与 Agent 列表 |
| **独立音轨路由** | `packages/voice/src/livekit.ts:427–567`、`packages/voice/src/index.ts:93–109`、`apps/airlink/server/api.ts:290–311` | **工程亮点（可借鉴）**：`openEar()` 为每人开启独立隐藏 LiveKit 参与者 `ear:<identity>`，`autoSubscribe: false`（`L441`），仅订阅 `participant.identity === options.person.identity && publication.source === SOURCE_MICROPHONE`（`L448–L451`），并配合 `RoomIO` `participantIdentity` 绑定（`L543`）与 `createDepartureWatch` 15 秒重连防抖（`L397–L425`）。<br>**核心缺陷**：只要前端请求 `media-token`，`api.ts:301–309` 就自动为该人打开 `Ear`，无按键发令（PTT）闸门，且如 §3.1 所述，转写完成进入路由时即丢失说话人身份 |
| **权限校验函数** | `packages/protocol/src/index.ts:1219–1255`、`packages/protocol/src/tokens.ts:17–26` | 仅校验 `claims.docName === docName` 和静态三档 `access`（`read / suggest / write`）；Token 为 300 秒 HS256 JWT，无 `roomSessionId`、无 `epoch`、无撤销机制 |

---

## 4. 旁路与快捷通道风险审计（Bypass Analysis）

即便尝试在 `packages/voice/src/room.ts` 外围加装授权包装层，AirLink 当前架构仍存在 **6 条实证旁路**，可直接触发 Agent 或操控共享浏览器/桌面，严重违反 v0.4 §12「防止旁路」硬要求：

| 编号 | 旁路通道 | 源码定位（`89853c81`） | 风险说明 |
| --- | --- | --- | --- |
| **B1** | **前端直调 `POST /transcript` 绕过 `VoiceRoom`** | `apps/airlink/server/api.ts:82–83, L930–L946` → `packages/server/src/media.ts:139–145` → `packages/server/src/index.ts:570–584` → `apps/airlink/server/main.ts:125` | 任意频道成员向 `/api/live/:doc/transcript` 发送 `{ final: true, text: "..." }`（不带 `turn: false`），即直接触发 `onSpoken → bridge.onTurn`，完全绕过 `@memo-air/voice` 调度与说话人检查 |
| **B2** | **聊天消息与 Yjs 编辑静默事件自主触发 `onTurn`** | `packages/server/src/index.ts:362–366, L392, L538` → `packages/server/src/turns.ts:44–50, L166–L195, L206–L251` → `main.ts:124` | 聊天消息直接触发 `noteMessage`；文档/浏览器导航/评论/编辑停顿 8 秒（`edit_settled`）均会经决策节点自主唤醒 `bridge.onTurn`，在无主持人批准、无按键发令时自行操作工作区 |
| **B3** | **WebSocket `onStateless` 任意成员直接 `drive`** | `packages/server/src/index.ts:441–467` → `browser.ts:655–730` / `desktop.ts:578–626` | 所有频道成员均持有 `access: "write"` 的文档令牌（`api.ts:243`），任何参会者均可通过 WebSocket 无状态消息直接抢占 `InputMux` 并向浏览器/桌面注入鼠标键盘，不受 Owner/Host 控权约束 |
| **B4** | **`run_code` / `schedule_runner` 定时脚本自主反调桌面/浏览器** | `packages/bridge/src/index.ts:230, L529–L594, L925–L955`；`apps/airlink/server/runner.ts:59, L376–L386, L438–L447` | Agent 编写并定时调度的 Python/Node 脚本可在容器内通过 `room.<tool>()` 反调最多 50 次房间工具。`notInScripts`（`bridge/index.ts:230`）**仅排除了 `run_code` 和 `schedule_runner`**，未排除 `act_live_browser`、`act_live_desktop`、`open_live_desktop`！后台定时任务可以 `systemActor` 触发并借 Agent 身份自主操控桌面/浏览器 |
| **B5** | **`access: "suggest"` 权限在浏览器/桌面路径形同虚设** | `packages/protocol/src/index.ts:1242–1245`；`packages/server/src/agent_ops.ts:1158–1159, L1407–L1410`；`browser.ts:732–806`；`desktop.ts:628–709` | `authorize()` 对 `agent_ops` 仅判断 `actor.kind === "agent" && access !== "read"`，对 `suggest` 返回 `ok: true`；而 `browserRooms.runOps` 与 `desktopRooms.runOps` **从未检查 `claims.access === "suggest"`**，直接执行动作并硬编码记为 `mode: "edit", suggestionId: null`（`browser.ts:796`, `desktop.ts:696`） |
| **B6** | **无 `epoch` 静态 JWT（300s 窗口）与静态桌面控制令牌** | `packages/protocol/src/tokens.ts:17–26`；`docker/desktop/control.mjs:208–215` | 移出频道成员或切换控制权后，已签发的 5 分钟 JWT 与已建立的 WebSocket/LiveKit 连接不会失效；桌面控制服务仅校验单个静态环境变量 `DESKTOP_CONTROL_TOKEN`（默认 `airlink-desktop`），无会话版本与步骤幂等校验 |

---

## 5. 对照 v0.4 核心硬约束逐项适配评估

评分定义：**5** = 原生满足；**4** = 仅靠扩展点可满足；**2** = 需侵入式修改核心调度；**1** = 需大范围重写或分叉；**0** = 架构级冲突。

| v0.4 硬约束 | 仅靠扩展点可行？ | 适配得分 | 源码级评估结论 |
| --- | :---: | :---: | --- |
| **所有者准入（Owner ≠ Host）**（§01, §06, §11） | 否 | **0 / 5** | 无账号/角色概念，无 Owner/Host 分离，`api.ts` 全员可改 `settings`/`agents`/成员列表；须重写身份、存储、API 与前端 |
| **主持权移交（`host_transfer_pending`）与收回**（§06, §09） | 否 | **0 / 5** | 无房间模式状态机、无移交 15 秒冻结态、无未执行提案作废、无主持人 30 秒断线归还逻辑；须新建完整状态机并贯穿全栈 |
| **持久化 `(roomSessionId, epoch)` 与防重启归零**（§09, §11） | 否 | **1 / 5** | `LiveTokenClaims`、`VoiceRoomDeps`、`BridgeTurn`、`browser-ops`/`desktop-ops` 均无版本字段；需修改协议、令牌、语音、Bridge、Server 与执行器全部 6 层 |
| **本机 Host Daemon 进程外 150ms 急停与 `stop.ack`**（§03, §09, §10） | 否 | **0 / 5** | `voice.stop()` 只停 TTS；`work()` 不可取消；执行器跑在服务端 Docker/E2B 而非所有者本机；无进程外拉闸、无修饰键释放、无 `stop.ack(lastStep, inFlight)` |
| **单步可控执行 + 双轨抽象（`playwright-mcp` + `open-skydive`）**（§03, §07） | 否 | **1 / 5** | AirLink 强绑多步自主 Harness + 20 步批处理 + 自研 CDP/neko Linux 容器；与单步 `actOne`、DOM 读回核验、macOS `ScreenCaptureKit` 均不兼容 |
| **关闭 AI TTS，仅文字反馈 + 讨论提案冻结**（§01, §05, §08） | 否 | **1 / 5** | `@memo-air/voice` 在无 TTS/Talker 密钥时 `isAvailable() === false`（`packages/voice/src/index.ts:60–65`），整套 `Floor`/Talker/TTS 管线对 openfob 属于冗余重负 |
| **防止旁路（唯一授权闸门）**（§12） | 否 | **0 / 5** | 需同时封堵或拆除 §4 所列 6 条旁路（`transcript` 转发、Yjs `turns`、`onStateless`、代码 `runner`、`suggest` 漏洞、静态 JWT），工作量远超新建最小房间 |
| **依赖门槛与 macOS 本机无容器试跑**（§10, §14, §15） | 否 | **1 / 5** | 详见下表，AirLink 重度依赖 Docker + Postgres + Node 24，无法满足 openfob “10 分钟本机跑通”与 macOS 专用账户直跑目标 |

### 依赖与运行门槛对比

| 维度 | AirLink（实测 `docker-compose.yml` & `config.ts`） | openfob v0.4 目标形态（§10, §14） |
| --- | --- | --- |
| **必选运行时** | Node `>=24.0.0`（强制类型剥离，`package.json:7`）+ Docker Compose | 本机单运行时（见 §6）+ 轻量 LiveKit Server（Homebrew `livekit-server --dev` 或单容器） |
| **必选外部基础设施** | PostgreSQL 16（强制，无 SQLite）、LiveKit v1.9、自构建 `neko` Chromium 镜像、自构建 `neko` XFCE 桌面镜像、`bubblewrap` runner 容器（需 `seccomp=unconfined`、`apparmor=unconfined`、`NET_ADMIN`） | SQLite（零外部数据库进程）；M1 仅需本机 `playwright-mcp` 子进程 + LiveKit；Sprint 0A D3–D4 甚至无需真实 ASR |
| **是否支持 macOS 本机无容器试跑** | **不支持**（Postgres 必选；桌面/浏览器依赖 Linux X11 Docker 或云端 E2B；`runner` 依赖 Linux `bwrap` 命名空间） | **原生支持**（Mac mini 本机直跑 Host Daemon + `ScreenCaptureKit` + `playwright-mcp`/`open-skydive`） |
| **首跑外部密钥门槛** | 必选 LLM Key + 必选语音 Key（ElevenLabs/Cartesia/Deepgram/OpenAI）才可开启 Huddle 语音链路 | Sprint 0A 可纯本地规则模板 + 模拟文本终稿 **0 密钥跑通安全控权闭环**；M1 按配置切换任意国内/境外/本地模型与 ASR |

---

## 6. 语言栈与长期维护成本对比

v0.4 §10 暂定房间前端用 TypeScript + React、`control-core` 用 Python + FastAPI、轨道 A 用 `microsoft/playwright-mcp`（Node.js）、轨道 B 用 `open-skydive`（Python）。结合本次对 AirLink（全栈 TypeScript/Node Monorepo）的审查，对三种工程路线进行客观对比：

| 对比维度 | 路线 A：分叉/改造 AirLink（TS/Node） | 路线 B：独立实现 · 统一 TypeScript/Node（`control-core` + `host-daemon` + `apps/*`） | 路线 C：独立实现 · Python/FastAPI `control-core`（v0.4 §10 暂定） |
| --- | --- | --- | --- |
| **代码体量与历史包袱** | 24 个 workspace 包（含 Tiptap/Sheet/Slides/Excalidraw/Yjs/Hocuspocus/Runner/OKF Memory），90%+ 与 openfob 无关 | 极简可控（仅 `protocol`、`control-core`、`host-daemon`、`executors`、`room-web`、`demo-app`） | 极简可控，但前后端跨语言分仓库或双工具链 |
| **协议契约一致性（§11 的 9 类控制事件）** | 需魔改 `@memo-air/protocol` | **极佳**：`packages/protocol`（Zod + TS 类型）在前端、服务端、Host Daemon 零成本单源共享，编译期拦截字段漂移 | 中等：后端 Pydantic + 前端 TS 需靠 OpenAPI/JSON Schema 代码生成同步，存在维护摩擦 |
| **M1 执行器（`playwright-mcp`）集成** | 需替换自研 CDP 层 | **原生同栈**：`playwright-mcp` 与 `@modelcontextprotocol/sdk` 均为 Node/TS，M1 用户**仅需安装 Node.js 单一运行时** | 需用户同时安装 Python + Node.js（运行 `playwright-mcp`）两套环境，抬高 §15“10 分钟跑通”门槛 |
| **LiveKit 媒体与逐轨语音** | 使用 `@livekit/agents` Node 1.9.x | `livekit-server-sdk`（签发短令牌/房间管理）与 `@livekit/rtc-node` 成熟可用，且可直接参考 AirLink `openEar` 逐轨订阅模式 | **略优**：LiveKit Python SDK（`livekit-rtc` / `livekit-agents`）生态最丰富（`skydive-demo` 即为 Python） |
| **Sprint 0B / M2（中文 ASR、模型评测、`open-skydive`、macOS 桌面）** | 无 macOS 桌面支持，需另写桥接 | **通过 MCP stdio / HTTP 解耦**：`open-skydive` 本身即为独立 MCP 子进程，`host-daemon`（TS）直接托管其 stdio；离线评测与本地 FunASR 可作为独立 Python 工具目录（`eval/` 或独立服务）运行 | **原生同栈**：`open-skydive`、`pyobjc`（Accessibility API）、FunASR、评测脚本同属 Python 生态 |
| **150ms 进程外急停实现** | 架构不支持 | Node `child_process` 托管子进程 + 高优控制信道 + 轻量原生/Swift 辅助释放修饰键（M2），单线程事件循环天然契合“单进程单写者” | FastAPI `asyncio` + `subprocess` 同样可实现，需注意 GIL 与同步阻塞库隔离 |
| **长期维护成本（1 名开发者，§14）** | **极高**（需持续维护大规模核心分叉并背负 20+ 无关模块与安全面） | **最低（M1 阶段优势明显）**：单一语言、单一包管理、零跨语言 Schema 漂移、M1 单运行时部署 | **中等**：M1 阶段多一层前后端协议同步与双运行时安装成本，M2 阶段在 Python AI/桌面生态略省力 |

### 语言栈选型建议（供 Sprint 0A D2/D3 拍板）

1. **首推「核心统一 TypeScript（Node 22 LTS），边缘以协议隔离 Python 侧车」**：
   - **M1 核心全量 TS**：`packages/protocol`（Zod 共享契约）、`packages/control-core`（Fastify/Hono + WebSocket + SQLite 单写者状态机 + `livekit-server-sdk`）、`packages/host-daemon`（本地策略闸门 + 进程外急停 + MCP stdio 子进程托管）、`apps/room-web`、`apps/host-console`、`apps/demo-app`。
   - **Sprint 0B / M2 按协议接入 Python 生态**：桌面执行器 `open-skydive` 本身是独立 MCP stdio 进程；本地中文 ASR（如 FunASR）与 §07 双基准模型评测脚本作为独立 HTTP/CLI 侧车运行。
   - **核心收益**：M1 交付时只要求用户安装 **Node.js**（因为 `microsoft/playwright-mcp` 必选 Node），直接满足 §15“陌生开发者 10 分钟内跑通”的核心指标，且 `control-core` / `host-daemon` / 前端共用一份 `(roomSessionId, epoch)` 状态机类型定义。
2. **备选（若团队明显偏 Python 主力）**：维持 v0.4 §10 暂定的 **Python + FastAPI `control-core`**，但须在 D2 同步建立「JSON Schema → Pydantic + TypeScript」自动生成脚本，避免 §11 控制协议在三端漂移，并接受 M1 需同时依赖 Python 与 Node（供 `playwright-mcp`）。

---

## 7. OD-1 最终建议、可借鉴模式与备选回退条件

### 7.1 最终决策

- **选定方案**：**独立实现轻量 LiveKit 小房间 + 自研控权核心（`control-core` + `host-daemon`）**，正式关闭 `OD-1`。
- **立刻行动（衔接 Sprint 0A D2–D3）**：
  - **D2**：直接封装 `microsoft/playwright-mcp`（验证 OD-2 工具清单与滚动能力）与本机 `host-daemon` 进程外 150ms 急停闸门，搭建“报名页配置后台”演示页。
  - **D3**：基于自建最小 LiveKit 房间落地所有者准入（Owner ≠ Host）、`host_transfer_pending`、持久化 `(roomSessionId, epoch)` 与模拟文本终稿控权链路。

### 7.2 可从 AirLink 借鉴的局部工程模式（仅参考思路，不引入依赖）

1. **逐人选择性麦克风订阅**（`packages/voice/src/livekit.ts:441–459, L542–L545`）：服务端连入 LiveKit 时关闭 `autoSubscribe`，显式按 `participant.identity` 与 `TrackSource.SOURCE_MICROPHONE` 订阅，避免拉取视频/他人音轨；在 openfob 中可进一步收紧为**仅订阅当前被点名发令人（点名模式）或已同意采集者（讨论模式）的音轨**。
2. **LiveKit 断线重连乱序防抖**（`packages/voice/src/livekit.ts:397–425`，`createDepartureWatch`）：处理客户端重连时“新连接先到、旧断开后到”的竞态；在 openfob 中可用于主持人 30 秒离线宽限期判定（但被点名发令者断线仍按 v0.4 §09 要求立即撤权）。
3. **仅作对照组保留**：按 v0.4 §15 计划，仅在 M1 完成后用 AirLink 独立环境复跑核心场景作为外部对照基线，验证“可审计串行控权 + 进程外急停”相对“自主全双工 Agent 房间”的真实差异。

### 7.3 备选回退条件（何时才重新评估 AirLink 嵌入）

仅当以下 **4 项条件全部满足** 时，才考虑在 M2 之后将 openfob 的 `control-core` 以独立治理插件形态适配接入 AirLink（作为“多会议入口适配”之一，而非放弃自有独立小房间）：

1. AirLink 上游发布稳定的正式插件/拦截器 API（非 `0.x Experimental`），允许在 `VoiceRoom`、`Bridge`、`live-server` 三层拦截全部工具与 `onStateless` 输入，且在路由与执行接口中原生透传说话人身份、`(roomSessionId, epoch)` 与 `AbortSignal`；
2. AirLink 修复 §4 列出的安全旁路（特别是 `suggest` 权限绕过 `browser-ops`/`desktop-ops`、`runner` 脚本调用桌面/浏览器工具、以及允许彻底关闭自主 `onTurn` 与 TTS 强依赖）；
3. AirLink 支持非容器化本机受控执行器（可对接所有者 Mac 上的外部 `Host Daemon`）而非仅限服务端 Docker/E2B；
4. openfob 已通过 Gate 1 验证核心假设（H1/H2/H3 成立），需要将 `control-core` 推广为可嵌入第三方协作房间的通用控权模块。
