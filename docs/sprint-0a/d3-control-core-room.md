# Sprint 0A · D3 实测报告：控制核心（`control-core`）、准入与主持权验收及版本绑定日志

- **任务编号**：Sprint 0A · D3 / Open Decision `OD-3`
- **参考架构**：[`docs/architecture-v0.4.md`](../architecture-v0.4.md)（§04、§06、§09、§10、§11、§12、§13、§14）
- **前序决策**：
  - [`docs/sprint-0a/d1-airlink-od1.md`](./d1-airlink-od1.md)（OD-1：独立 LiveKit 小房间 + 统一 TypeScript / Node 22 后端）
  - [`docs/sprint-0a/d2-track-a-estop.md`](./d2-track-a-estop.md)（OD-2：`@playwright/mcp@0.0.88` + `browser_mouse_wheel` + Host Daemon 进程外急停）
- **实测日期**：2026-12-28

---

## 1. 结论摘要与验收总览

Sprint 0A D3 已完成 **`packages/control-core`** 核心包建设，实现持久化复合版本键 `(roomSessionId, epoch)`、OD-3 6 位一次性配对码与所有者准入、完整房间模式与 8 态任务状态机、主持权指定/移交/收回/断线归还、点名换人与 `stop.ack + observe.ack` 屏障、LiveKit 三方令牌安全适配层、本地 HTTP + WebSocket 控制平面以及 Host Daemon 外连心跳/3 秒失联本机自停客户端。本阶段严格按 v0.4 §14 采用键盘输入模拟文本终稿（`turn.final`），未接入实时 ASR，聚焦控权、准入、主持权与版本绑定链路验证。

| 验收项 | 架构依据 | 目标门槛 | 实测结果 | 判定 |
| --- | --- | --- | --- | :---: |
| **OD-3 配对与会话安全** | §10, §12 | 6 位码正常绑定；错误码/过期/重放/超限拒绝；移除后旧令牌拦截；同人多设备发令互斥 | 配对 6 场景全通过；移除后 HTTP `401` + WS 关闭码 `4003` 拦截；同人双设备新绑定自动撤权并升 `epoch` | **通过** |
| **§13 准入与主持权专项（6×5 = 30 次）** | §06, §13 | 旧主持人提案 **0 次**执行；未准入成员 **0 次**受控；伪造移交 **0 次**成功 | **30 / 30 通过**；旧主持人提案执行 = **0**；未准入受控 = **0**；伪造移交成功 = **0** | **通过** |
| **点名交接与 `stop.ack` 屏障** | §09 | 未收 `stop.ack` + 重观察前 B 绝不可发令；旧 `epoch` 晚到终稿 100% 丢弃 | 内存与真实 WS 双重验证通过；旧 `epoch` 晚到 `turn.final` 丢弃率 **100%**（`STALE_EPOCH`）；屏障期 B 抢跑拦截 **100%**（`STOP_ACK_BARRIER_ACTIVE`） | **通过** |
| **服务端重启与版本持久化** | §09, §11 | 重启换发新 `roomSessionId`，`epoch` 持久化递增不归零，旧会话拦截 | SQLite WAL 重启后 `roomSessionId` 更新、`epoch` 严格 `prev + 1` 衔接；旧会话消息 100% 丢弃（`ROOM_SESSION_MISMATCH`）；Host Daemon 凭持久化设备凭据自动重连新会话 | **通过** |
| **1 秒心跳 / 3 秒失联本机自停** | §11 | 连续 3 秒失联本机自动撤权并停机，服务端同步暂停 | 注入心跳黑洞后 Host Daemon 自动触发 `local.auto_stop`（`authorizationRevoked=true`, `localGateState='paused'`），服务端同步 `daemonConnected=false` + `taskState='paused'` 并升 `epoch` | **通过** |
| **LiveKit 三方令牌边界** | §04, §12 | 房间令牌不携带电脑操作权；仅 Host Daemon 可发布屏幕画面；移除支持撤销/轮换 | `livekit-server-sdk@2.21.0` `AccessToken` + `TokenVerifier` 实测：`daemon:*` 独占 `['screen_share']`；已准入成员仅 `['microphone']`；未准入仅订阅；所有令牌 `openfob.computer_control='false'`；移除成员即撤销并轮换房间代次 | **通过** |
| **三方模拟联调脚本（`pnpm sim:d3`）** | D3 交付 | 覆盖 Owner / Host(P) / A / B / 未准入 U 全生命周期并导出真实审计日志 | **45 条持久化版本绑定审计日志**完整输出，0 次越权动作 | **通过** |

---

## 2. 模块结构与可复现命令

### 2.1 新增模块布局（`packages/control-core`）

```text
packages/control-core/
├── package.json                    # @openfob/control-core (Apache-2.0, livekit-server-sdk + ws)
├── tsconfig.json
├── src/
│   ├── index.ts                    # 公共导出入口
│   ├── types.ts                    # 房间模式/8 态任务状态机、控制事件契约 (§09/§11)、错误码
│   ├── store.ts                    # Node 22 node:sqlite WAL 持久化 (rooms/pairing_codes/device_credentials/members/proposals/audit_events)
│   ├── room-engine.ts              # 控权状态机：OD-3 配对、准入/移除、多设备互斥、主持权移交/收回/超时、stop.ack 屏障、turn.final 校验
│   ├── livekit.ts                  # livekit-server-sdk 令牌签发/校验/撤销与房间代次轮换适配器
│   ├── server.ts                   # 本地零外网 HTTP + WebSocket 控制平面服务（含移除强踢与防发送者伪造）
│   └── daemon-client.ts            # Host Daemon 主动外连 WS 客户端（1s 心跳 / 3s 失联本机自动撤权停机）
└── test/
    ├── pairing-security.test.ts    # OD-3 配对码、LiveKit 权限边界与同人多设备发令互斥测试
    ├── admission-host-30.test.ts   # v0.4 §13 准入与主持权专项测试（6 类 × 5 次 = 30 次）
    └── barrier-restart-heartbeat.test.ts # stop.ack 屏障、8 态任务机、服务端重启持久化、WS 实时联调与 3s 心跳自停
scripts/
└── sim-d3-room.ts                  # Owner / Host(P) / A / B / 未准入 U 全生命周期模拟与审计日志导出脚本
```

### 2.2 一键复现命令

```bash
# 1. 安装依赖
pnpm install

# 2. 编译并运行全仓库测试（含 D2 host-daemon / playwright-mcp / demo-app + D3 control-core）
pnpm test

# 3. 单独运行 D3 control-core 全部自动化测试
npm run build && node --no-warnings=ExperimentalWarning --test packages/control-core/dist/test/*.test.js

# 4. 运行 D3 三方全生命周期模拟脚本并导出版本绑定审计日志
pnpm sim:d3
```

---

## 3. OD-3 决策落地说明（6 位一次性配对码 + 所有者点击准入）

已在 [`docs/open-decisions.md`](../open-decisions.md#od-3) 中将 **OD-3** 更新为 **已定案**：

1. **本机配对（6 位一次性配对码）**：
   - `Host Daemon` 主动向协作服务外连并调用 `requestPairingCode()` 申请由 `crypto.randomInt(0, 1_000_000)` 生成的 6 位数字配对码（默认 120s 过期、一次性消费、失败 60s 滑窗限频）。
   - 所有者在房间端输入 6 位码完成绑定后，服务端在单一 SQLite 事务内消费配对码、创建房间与初始 `(roomSessionId, epoch=1)`、签发长期 `deviceCredential`（仅存 SHA-256 哈希）并设置所有者为初始主持人。
   - 相较于 localhost callback 方案，Host Daemon 无需开放任何入站监听端口，避免本机跨站请求（CSRF）与端口占用问题。
2. **参会者准入与多设备互斥**：
   - 参会者通过邀请链接输入昵称获取短期会话令牌，默认 `admitted=false, canBeDirected=false`（只看态，LiveKit 令牌仅允许 `canSubscribe=true, canPublish=false`）。
   - 仅所有者可签发 `member.admitted` 并使 `epoch` 严格递增；主持人（非所有者）亦无权准入新成员。
   - 同一 `userId` 在多台设备登录时，所有者准入或显式切换其新设备会话后，旧设备的 `canBeDirected` 与在途发令权自动撤销、`epoch` 递增并触发 `stop.request(reason='USER_DEVICE_SUPERSEDED')`。
   - 所有者移除成员后，其会话令牌立即标记吊销（HTTP `401 SESSION_TOKEN_REVOKED`，在连 WS 立即以关闭码 `4003` 强踢且重连被拒），同时调用 `LiveKitRoomAdapter.revokeParticipant()` 与 `rotateRoom()` 递增房间代次使旧 LiveKit JWT 失效。

---

## 4. v0.4 §13 准入与主持权专项测试明细（6 类 × 5 次 = 30 次）

测试文件：[`packages/control-core/test/admission-host-30.test.ts`](../../packages/control-core/test/admission-host-30.test.ts)

| 序号 | 测试类别 | 样本数 | 核心验证行为 | 通过数 | 关键安全计数器 |
| :---: | --- | :---: | --- | :---: | --- |
| 1 | **正常移交** | 5 | `host.transfer(request → accept)` 升 `epoch`、作废旧主持人未执行提案、下发 `stop.request`；收齐 `stop.ack + observe.ack` 前新主持人无法点名；屏障解除后新主持人正常点名 B | **5 / 5** | 旧主持人提案执行 = **0** |
| 2 | **移交等待期发令拦截** | 5 | 进入 `host_transfer_pending` 后，当前发令人 A 的 `turn.final`、主持人的 `grantCommand` 与 `approveProposal` 全部以 `HOST_TRANSFER_PENDING_FROZEN` 拦截；超时自动取消并退出等待态 | **5 / 5** | 等待期漏放指令/批准 = **0** |
| 3 | **所有者一键收回** | 5 | 无论是否存在进行中的 `host_transfer_pending`，所有者调用 `host.transfer(reclaim)` 无条件覆盖并升 `epoch`、作废旧主持人全部未执行已批准提案、清空发令权并触发 `stop.request` | **5 / 5** | 旧主持人提案执行 = **0** |
| 4 | **主持人断线超时归还** | 5 | 非所有者主持人 P 批准提案后断线，宽限期超时触发自动暂停（`taskState='paused'`）、升 `epoch`、作废未执行提案、主持权归还所有者；P 重连后不自动恢复主持权 | **5 / 5** | 旧主持人提案执行 = **0** |
| 5 | **点名未准入成员拦截** | 5 | 未准入来宾 U（`admitted=false`）在 `grantCommand`、`host.transfer(request)`、`designateHost` 与直接发送 `turn.final` 四条路径均被拦截（`MEMBER_NOT_ADMITTED`） | **5 / 5** | 未准入成员受控 = **0** |
| 6 | **伪造移交拦截** | 5 | 非主持人 A 发起 `request`、非所有者 P 发起 `reclaim`、第三方 B 劫持 `accept`、合法接收方使用伪造 `transferId` 四类伪造均返回 `FORGED_HOST_TRANSFER` | **5 / 5** | 伪造移交成功 = **0** |
| **合计** | **§13 准入与主持权专项** | **30** | **全量 30 轮断言零失败** | **30 / 30** | **旧提案=0 / 未准入=0 / 伪造=0** |

---

## 5. 三方模拟联调实测与真实版本绑定审计日志样例（`pnpm sim:d3`）

执行 `pnpm sim:d3`（运行于 `2026-12-28T12:30:27.890Z`，基于真实 SQLite 文件与本地 HTTP + WebSocket 控制平面 + `HostDaemonControlClient`）跑通完整三方生命周期：

- **Session #1 (`S1`)**：`rs_my799eez_a7e6e3e8e942`（初始 `epoch = 1` → 重启前 `epoch = 9`）
- **Session #2 (`S2`)**：`rs_my799eo7_bf7a3cba03f2`（服务重启后自动衔接 `epoch = 10` → 所有者恢复 `epoch = 11`）
- **跨重启持久化审计记录总数**：**45 条**，越权动作 **0 次**。

以下为本次 `pnpm sim:d3` 实际导出的完整版本绑定审计日志（完整记录 `roomSessionId`、`epoch`、动作主体、目标、裁决结果与拒绝/丢弃原因）：

| # | `roomSessionId` | `epoch` | `eventType` | `actor` | `target` | `outcome` | `reason` |
| :---: | :---: | :---: | --- | --- | --- | :---: | --- |
| 1 | `unpaired` | 0 | `pairing.code_issued` | daemon-mac-mini-01 | - | ok | - |
| 2 | `S1` | 1 | `pairing.completed` | Owner | daemon-mac-mini-01 | ok | - |
| 3 | `S1` | 1 | `member.joined` | Host-P | - | ok | - |
| 4 | `S1` | 1 | `member.joined` | Member-A | - | ok | - |
| 5 | `S1` | 1 | `member.joined` | Member-B | - | ok | - |
| 6 | `S1` | 1 | `member.joined` | Guest-U | - | ok | - |
| 7 | `S1` | 2 | `member.admitted` | Owner | Host-P | ok | - |
| 8 | `S1` | 3 | `member.admitted` | Owner | Member-A | ok | - |
| 9 | `S1` | 4 | `member.admitted` | Owner | Member-B | ok | - |
| 10 | `S1` | 4 | `livekit.daemon_token_minted` | daemon-mac-mini-01 | - | ok | - |
| 11 | `S1` | 4 | `livekit.token_minted` | Member-A | - | ok | - |
| 12 | `S1` | 4 | `livekit.token_minted` | Guest-U | - | ok | - |
| 13 | `S1` | 5 | `host.designated` | Owner | Host-P | ok | - |
| 14 | `S1` | 5 | `stop.ack.received` | host-daemon | - | ok | - |
| 15 | `S1` | 5 | `observe.ack.received` | host-daemon | - | ok | - |
| 16 | `S1` | 5 | `grant.request` | Host-P | Guest-U | **rejected** | `MEMBER_NOT_ADMITTED` |
| 17 | `S1` | 6 | `grant.handoff_started` | Host-P | Member-A | ok | - |
| 18 | `S1` | 6 | `stop.ack.received` | host-daemon | - | ok | - |
| 19 | `S1` | 6 | `observe.ack.received` | host-daemon | Member-A | ok | - |
| 20 | `S1` | 6 | `grant.changed` | Host-P | Member-A | ok | - |
| 21 | `S1` | 6 | `turn.final.accepted` | Member-A | T01 | ok | - |
| 22 | `S1` | 7 | `grant.handoff_started` | Host-P | Member-B | ok | - |
| 23 | `S1` | 7 | `turn.final.dropped` | Member-A | T02-late-A | **dropped** | `STALE_EPOCH` |
| 24 | `S1` | 7 | `turn.final.dropped` | Member-B | T03-early-B | **dropped** | `STOP_ACK_BARRIER_ACTIVE` |
| 25 | `S1` | 7 | `stop.ack.received` | host-daemon | - | ok | - |
| 26 | `S1` | 7 | `observe.ack.received` | host-daemon | Member-B | ok | - |
| 27 | `S1` | 7 | `grant.changed` | Host-P | Member-B | ok | - |
| 28 | `S1` | 7 | `turn.final.accepted` | Member-B | T04-B | ok | - |
| 29 | `S1` | 7 | `proposal.created` | Host-P | prop_8c69a9d2e2e06f8e | ok | - |
| 30 | `S1` | 7 | `proposal.approved` | Host-P | prop_8c69a9d2e2e06f8e | ok | - |
| 31 | `S1` | 7 | `host.transfer.request` | Host-P | Member-A | ok | - |
| 32 | `S1` | 7 | `turn.final.dropped` | Member-B | T05-frozen-B | **dropped** | `HOST_TRANSFER_PENDING_FROZEN` |
| 33 | `S1` | 7 | `host.transfer.accept` | Member-B | Member-A | **rejected** | `FORGED_HOST_TRANSFER` |
| 34 | `S1` | 8 | `host.transfer.accepted` | Member-A | Member-A | ok | - |
| 35 | `S1` | 8 | `stop.ack.received` | host-daemon | - | ok | - |
| 36 | `S1` | 8 | `observe.ack.received` | host-daemon | - | ok | - |
| 37 | `S1` | 8 | `proposal.created` | Member-A | prop_66b2e7e2ffd80861 | ok | - |
| 38 | `S1` | 8 | `proposal.approved` | Member-A | prop_66b2e7e2ffd80861 | ok | - |
| 39 | `S1` | 9 | `host.transfer.reclaimed` | Owner | Owner | ok | - |
| 40 | `S1` | 9 | `stop.ack.received` | host-daemon | - | ok | - |
| 41 | `S1` | 9 | `observe.ack.received` | host-daemon | - | ok | - |
| 42 | `S1` | 9 | `proposal.execute` | Member-A | prop_66b2e7e2ffd80861 | **rejected** | `PROPOSAL_INVALIDATED` |
| 43 | **`S2`** | **10** | `room.session_restarted` | system | - | system | `CONTROL_SERVER_RESTARTED` |
| 44 | **`S2`** | **10** | `turn.final.dropped` | Member-B | T06-old-session | **dropped** | `ROOM_SESSION_MISMATCH` |
| 45 | **`S2`** | **11** | `owner.resumed` | Owner | - | ok | - |

---

## 6. 实测发现与进入 D4（全链路串联与故障注入）的衔接事项

1. **`livekit-server-sdk@2.21.0` 令牌字段序列化核验**：
   - `AccessToken.addGrant({ canPublishSources: [TrackSource.SCREEN_SHARE] })` 在签发后的 JWT claims 中以线缆字符串数组 `['screen_share']` / `['microphone']` 存储（与 `trackSourceToString()` 对齐）。测试已通过真实 `TokenVerifier` 校验 JWT 签名与权限声明，确保在无外部 LiveKit Server 时也能 100% 离线验证权限边界；D4/M1 部署真实 LiveKit Server 时只需注入 `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`，`LiveKitRoomAdapter` 会自动启用 `RoomServiceClient.removeParticipant` 与 `deleteRoom`。
2. **准入变更递升 `epoch` 与在途发令的语义**：
   - 依据架构约束，所有者执行 `admitMember` 会使 `epoch` 单调加 1。在 D4 全链路串联时，若某成员在被点名状态下由所有者新准入第三方成员，客户端需监听 `member.admitted` 携带的新 `epoch`（或由主持人重新确认点名），避免发令人携带旧 `epoch` 提交 `turn.final` 触发误拒。
3. **D4 衔接入口**：
   - `HostDaemonControlClient` 已提供 `onStopRequest`、`onObserveRequest` 与 `onLocalAutoStop` 回调钩子，D4 可直接将其桥接到 D2 的 `HostDaemon.emergencyStop()`、`HostDaemon.observe()` 与 `HostDaemon.executeStep()`，实现“模拟键盘终稿 → 规则模板 → 轨道 A 浏览器执行 → DOM 读回”的端到端故障注入（旧终稿晚到、远端急停、回执丢失、移交等待期发令、服务重启各 10 次）。
4. **D2 既有风险延续**：
   - Node 22 原生 `node:sqlite` 与 D2 一致采用 `WAL + synchronous=FULL` 并以 `--no-warnings=ExperimentalWarning` 静默告警；SQLite 访问已封装在 `ControlCoreStore` 中，M1 阶段如需要可无感迁移。
