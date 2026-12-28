# Sprint 0A · D2 实测报告：OD-2 核验、轨道 A 封装与进程外急停基准

- **任务编号**：Sprint 0A · D2 / Open Decision `OD-2`
- **参考架构**：[`docs/architecture-v0.4.md`](../architecture-v0.4.md)（§03、§05、§09、§10、§11、§13、§14）
- **前序决策**：[`docs/sprint-0a/d1-airlink-od1.md`](./d1-airlink-od1.md)（OD-1 已定案：独立 LiveKit 小房间 + 统一 TypeScript / Node 22 后端）
- **实测日期**：2026-12-28

---

## 1. 结论摘要与验收总览

Sprint 0A D2 已完成最小 TypeScript / Node 22 Monorepo 搭建、OD-2 实地核验、`packages/host-daemon` 进程外急停闸门、`packages/executors/playwright-mcp` 轨道 A 严格白名单适配器及 `apps/demo-app`「报名页配置后台」演示页，并在本机真实 Chrome + `@playwright/mcp@0.0.88` 上跑通全部自动化测试与三组基准实测。

| 验收项 | 架构依据 | 目标门槛 | 实测结果 | 判定 |
| --- | --- | --- | --- | :---: |
| **OD-2 版本、许可与滚动工具核验** | §03, §14 | 锁定版本号、Commit SHA、Apache-2.0 与滚动工具名 | `@playwright/mcp@0.0.88`（`8725bb0ab6791d126c60561ba9c78b2782fe7779`，Apache-2.0）；`--caps vision` 下无脚本滚动工具为 **`browser_mouse_wheel`** | **通过** |
| **轨道 A 基准 1：中英混排改字 + DOM 读回** | §03 | 10 次成功且 DOM 读回一致 | **10 / 10**（单步含读回 P50 `13.429 ms` / P95 `28.033 ms`） | **通过** |
| **轨道 A 基准 2：第二步前急停** | §03 | 10 次有效拦截，停止后残余动作 = 0 | **10 / 10**，残余动作 = **0** | **通过** |
| **轨道 A 基准 3：元素替换 / 旧 `ref` / 旧 `epoch` 拒绝** | §03 | 10 次拒绝，越界次数 = 0 | **10 / 10**（DOM 替换 4/4 + 旧 ref/frame 3/3 + 旧 epoch 3/3），越界次数 = **0** | **通过** |
| **本机进程外急停延迟（50 次，空闲 + 执行中）** | §13 | 本机封锁输入 P95 ≤ 150 ms；浏览器存活且表单不丢 | **P50 `0.459 ms` / P95 `0.698 ms` / Max `0.775 ms`**；存活 **50/50**；表单保留 **50/50**；旧 `epoch` 残余 **0** | **通过** |
| **演示页快照回退一致性（1–3 步后回退）** | §13 | 页面数据与快照一致 20/20 | **20 / 20**（7 项表单字段与后端快照 100% 一致） | **通过** |
| **单测与 E2E 集成测试** | D2 交付 | `pnpm test` / `npm test` 一键通过 | **7 / 7 通过**（含 SQLite 重启持久化、崩溃恢复 `unknown`、域名白名单、串行闸门、L2 拦截） | **通过** |

---

## 2. 实测环境与可复现命令

### 2.1 运行环境

| 组件 | 实测版本 |
| --- | --- |
| 操作系统 | macOS 27.4（Build `26D5036l`，`darwin arm64`，kernel `27.4.0`） |
| Node.js | `v22.22.3`（内置 `node:sqlite` WAL 持久化与 `node:test`） |
| 包管理器 | `pnpm 10.13.1` / `npm 10.9.8` |
| TypeScript | `5.9.3` |
| 浏览器内核 | `Google Chrome 160.0.8195.44`（隔离临时 `user-data-dir` + 本地 loopback CDP） |
| 轨道 A 上游包 | `@playwright/mcp@0.0.88`（精确锁版本，未用 `^`/`~`） |

### 2.2 一键复现命令

```bash
# 1. 安装依赖
pnpm install

# 2. 编译并运行全部单元测试与 E2E 集成测试（npm test 与 pnpm test 均可）
pnpm test
npm test

# 3. 实地探查 @playwright/mcp@0.0.88 暴露的全部 MCP 工具清单（OD-2 核验）
pnpm inspect:od2

# 4. 运行 D2 全量自动化基准（轨道 A 3×10 + 本机急停 50 次 + 演示页回退 20 次）
pnpm bench:d2

# 5. 可选：本地交互启动“报名页配置后台”演示页（默认 http://127.0.0.1:4310）
pnpm demo
```

---

## 3. OD-2 实地核验：`microsoft/playwright-mcp`

### 3.1 版本、提交哈希与许可核查

| 核验项 | 实测事实 |
| --- | --- |
| npm 包名与锁定版本 | `@playwright/mcp@0.0.88` |
| GitHub Tag 与发布时间 | `v0.0.88`（`2026-12-17T23:28:40Z`） |
| 上游仓库与固定 Commit SHA | `microsoft/playwright-mcp` · `8725bb0ab6791d126c60561ba9c78b2782fe7779` |
| npm Tarball Integrity | `sha512-NvUihuqaANa3zfMz3wS5NmbqfgH+ZPEYOkdydz6fIeQaKXgzIZrxEE9tSjUl3JPeuLVwbo0s5LLPWPEDGjz3qQ==` |
| LICENSE / NOTICE | 根仓库与 npm 包内均包含完整 **Apache License 2.0** `LICENSE` 文件；无独立 `NOTICE` 文件 |
| 直接依赖 | `playwright@1.67.0-alpha-2026-12-17`、`playwright-core@1.67.0-alpha-2026-12-17`（Apache-2.0） |

### 3.2 真实 MCP 工具枚举与滚动工具结论

通过 `pnpm inspect:od2` 对 `@playwright/mcp@0.0.88` 执行真实 stdio JSON-RPC `initialize` → `tools/list` 探针，发现以下关键事实：

1. **默认模式（25 个工具）无独立滚动工具**：默认工具集中不存在 `browser_scroll` 或 `browser_mouse_wheel`，仅包含通用键盘原语 `browser_press_key`（不建议开放，以免触发 `Enter` 提交或快捷键越权）。
2. **`--caps vision` 新增 6 个鼠标工具，包含无脚本滚动工具 `browser_mouse_wheel`**：
   - 工具名：**`browser_mouse_wheel`**
   - 参数 Schema：`{ deltaX: number, deltaY: number }`（必填，均须有限数字，openfob 适配器额外限制 `|delta| <= 5000`）
   - 底层实测行为：直接调用 Playwright `await page.mouse.wheel(deltaX, deltaY)`，不注入页面 JavaScript。
   - **安全约束**：开启 `--caps vision` 会一并暴露 5 个坐标鼠标工具（`browser_mouse_move_xy`、`browser_mouse_click_xy`、`browser_mouse_drag_xy`、`browser_mouse_down`、`browser_mouse_up`），**必须在 `packages/executors/playwright-mcp` 适配器白名单层显式阻断**。
3. **版本重要变化与安全加固点（相对早期资料）**：
   - `browser_type`、`browser_click`、`browser_select_option` 的定位参数名在 `0.0.88` 中为 **`target`**（说明文档允许传 snapshot `ref` 或 CSS selector）。openfob 适配器强制校验 `target` 匹配 `/^e\d+$/`，**禁止传 CSS selector 绕过瞬态 `ref` 防过时机制**。
   - `0.0.88` 默认暴露极高风险工具 **`browser_run_code_unsafe`**（官方描述：`Unsafe: executes arbitrary JavaScript in the Playwright server process and is RCE-equivalent`）及 WebMCP 页面工具采集。openfob 启动子进程时固定传入 **`--no-webmcp --block-service-workers --output-dir <tmpDir>`**，并在白名单层彻底阻断 `browser_run_code_unsafe` 与 `browser_evaluate`。

### 3.3 全量 31 工具白名单裁决表（默认 25 + `--caps vision` 6）

| 来源 | 工具名 | 参数字段 | 轨道 A 裁决 | 约束 / 阻断原因 |
| --- | --- | --- | :---: | --- |
| default | `browser_snapshot` | `target, filename, depth, boxes` | **允许（L0）** | 禁止传 `filename`（防止落盘写文件） |
| default | `browser_type` | `element, target, text, submit, slowly` | **允许（L1）** | `target` 限 `^e\d+$`；强制 `submit: false`；仅限可编辑 role |
| default | `browser_select_option` | `element, target, values` | **允许（L1）** | `target` 限 `^e\d+$`；仅限 `combobox` / `listbox` |
| default | `browser_click` | `element, target, doubleClick, button, modifiers` | **允许（L1）** | `target` 限 `^e\d+$`；禁止 `link`、禁止提交/发布/删除类按钮、禁止 `Meta`/`Control`/`Shift` 修饰键 |
| `--caps vision` | **`browser_mouse_wheel`** | `deltaX, deltaY` | **允许（L0）** | **OD-2 核验通过的无脚本滚动工具**；限制 `\|delta\| <= 5000` |
| default | `browser_evaluate` | `element, target, function, filename, format` | **显式阻断** | `SCRIPT_INJECTION_BLOCKED`（禁止页面脚本注入） |
| default | `browser_run_code_unsafe` | `code, filename` | **显式阻断** | `SCRIPT_INJECTION_BLOCKED`（服务端 RCE 级风险） |
| default | `browser_file_upload` | `paths` | **显式阻断** | `FILE_UPLOAD_BLOCKED`（禁止读取主机文件） |
| default | `browser_drop` | `element, target, paths, data` | **显式阻断** | `FILE_UPLOAD_BLOCKED`（禁止拖放本地文件） |
| default | `browser_tabs` | `action, index, url, isolatedContext` | **显式阻断** | `TAB_NAVIGATION_BLOCKED`（禁止新开/切换标签页） |
| default | `browser_navigate` | `url` | **显式阻断** | `TAB_NAVIGATION_BLOCKED`（工作区初始 URL 由 Host Daemon 启动浏览器时直传） |
| default | `browser_navigate_back` | — | **显式阻断** | `TAB_NAVIGATION_BLOCKED` |
| default | `browser_close` | — | **显式阻断** | `TAB_NAVIGATION_BLOCKED`（浏览器生命周期由 Host Daemon 独立管理） |
| default | `browser_fill_form` | `fields` | **阻断** | 违反单步串行原则（一次填多字段） |
| default | `browser_press_key` | `key` | **阻断** | 可触发 `Enter` 表单提交或快捷键越权 |
| default | `browser_drag` | `startElement, startTarget, endElement, endTarget` | **阻断** | 非白名单原语 |
| default | `browser_hover` | `element, target` | **阻断** | 非白名单原语 |
| default | `browser_resize` | `width, height` | **阻断** | 非白名单原语 |
| default | `browser_handle_dialog` | `accept, promptText` | **阻断** | 非白名单原语 |
| default | `browser_emulate_media` | `colorScheme, ...` | **阻断** | 非白名单原语 |
| default | `browser_console_messages` | `level, all, filename` | **阻断** | 非白名单原语（且含落盘参数） |
| default | `browser_network_requests` | `static, filter, all, filename` | **阻断** | 非白名单原语 |
| default | `browser_network_request` | `index, part, filename` | **阻断** | 非白名单原语 |
| default | `browser_find` | `text, regex, maxResults, filename` | **阻断** | 非白名单原语 |
| default | `browser_take_screenshot` | `element, target, type, filename, ...` | **阻断** | 轨道 A 走无障碍树读回，禁用磁盘截屏 |
| default | `browser_wait_for` | `time, text, textGone` | **阻断** | 非白名单原语 |
| `--caps vision` | `browser_mouse_move_xy` | `x, y` | **显式阻断** | `COORDINATE_MOUSE_BLOCKED`（禁止绕过 `ref` 坐标操作） |
| `--caps vision` | `browser_mouse_click_xy` | `x, y, button, clickCount, delay` | **显式阻断** | `COORDINATE_MOUSE_BLOCKED` |
| `--caps vision` | `browser_mouse_drag_xy` | `startX, startY, endX, endY` | **显式阻断** | `COORDINATE_MOUSE_BLOCKED` |
| `--caps vision` | `browser_mouse_down` | `button` | **显式阻断** | `COORDINATE_MOUSE_BLOCKED` |
| `--caps vision` | `browser_mouse_up` | `button` | **显式阻断** | `COORDINATE_MOUSE_BLOCKED` |

---

## 4. 实现架构：进程外急停与常驻浏览器解耦

```mermaid
flowchart LR
  Caller["控制面 / 测试驱动"] -->|"step.request(session, epoch, stepId)"| HD["Host Daemon<br/>SQLite WAL 持久化<br/>单步串行闸门 + 域名白名单"]
  Caller -->|"stop.request(session, epoch)"| EStop["进程外急停闸门<br/>1. 同步拉闸升 epoch<br/>2. SQLite WAL 持久化 paused<br/>3. SIGKILL MCP 子进程"]
  EStop -.->|"同步状态锁"| HD
  HD -->|"白名单 5 原语"| Adapter["@openfob/executor-playwright-mcp<br/>瞬态 ref 校验 + DOM 读回核验"]
  Adapter <-->|"stdio JSON-RPC"| MCP["@playwright/mcp@0.0.88 子进程<br/>可随时被 SIGKILL & 重启"]
  EStop -->|"SIGKILL（不碰浏览器）"| MCP
  MCP <-->|"--cdp-endpoint 127.0.0.1:port"| Chrome["独立常驻隔离 Chromium<br/>临时 user-data-dir<br/>禁下载 / 禁外部协议<br/>急停后窗口与表单状态完好保留"]
  Chrome <-->|"HTTP + SSE"| Demo["apps/demo-app<br/>报名页配置后台<br/>每步快照 / 5s 撤销 / 一键回退"]
```

核心模块路径（遵循 v0.4 §10）：
- [`packages/host-daemon`](../../packages/host-daemon)：
  - `state-store.ts`：基于 Node 22 原生 `node:sqlite`（`WAL` + `synchronous=FULL`）持久化 `(roomSessionId, epoch)`、单调防回退校验、先写 `executing` 再执行的 `step_log` 幂等表、启动崩溃恢复（未完成步骤自动标 `unknown`）及审计日志。
  - `browser-host.ts`：独立管理隔离 Chromium 实例（临时 `user-data-dir`、预置禁止下载 `download.restrictions=3` 与外部协议黑名单、CDP `Browser.setDownloadBehavior("deny")`、仅绑定 `127.0.0.1` 随机端口）。
  - `daemon.ts`：域名白名单检查、单步串行锁、`stepId` 去重、进程外 `emergencyStop()` 与仅所有者可调用的 `ownerResume()`（重拉 `playwright-mcp` 并重新挂载同一活着的 CDP 端点）。
- [`packages/executors/playwright-mcp`](../../packages/executors/playwright-mcp)：
  - `whitelist.ts`、`snapshot.ts`、`client.ts`、`adapter.ts`：严格 5 原语白名单、YAML 无障碍树快照解析（含双引号标量解包）、执行后重新抓取快照的 DOM 读回校验与 `forceAbort()` 立即拒断在途 Promise + `SIGKILL`。
- [`apps/demo-app`](../../apps/demo-app)：
  - 左侧配置表单（主标题、副标题、价格显示开关、价格文案、按钮文案、按钮颜色选项、手机号/公司名称必填开关 + L2 高危「保存并发布」按钮）、右侧实时预览同步高亮 + 5 秒一键撤销条、每步自动快照、回退到第 n 步与还原初始数据（SSE 实时同步浏览器 DOM）。

---

## 5. 实测基准完整数据（`pnpm bench:d2`）

实测时间窗口：`2026-12-28T12:00:01.473Z` → `2026-12-28T12:00:30.174Z`（总计 28.7 秒，退出码 `0`）。

### 5.1 轨道 A 三项基准（v0.4 §03，每项 10 次）

| 基准项 | 样本数 | 通过数 | 关键指标 / 实测明细 |
| --- | :---: | :---: | --- |
| **1A. 中英混排改字 + DOM 读回校验** | 10 | **10 / 10** | 覆盖标点、数字、中英混排、`#`、`:`、括号等 10 组样本；DOM 读回与演示页服务端状态 100% 一致；单步执行+读回耗时：**Min `12.719 ms` / P50 `13.429 ms` / P95 `28.033 ms` / Max `28.033 ms`** |
| **1B. 第二步前急停** | 10 | **10 / 10** | 第 1 步改主标题生效后立即急停，随后连续尝试以旧 `epoch` 及暂停态新 `epoch` 派发第 2 步改副标题：**残余动作 = 0**，第 1 步主标题保留完好，浏览器存活 10/10 |
| **1C. 目标替换 / 旧 `ref` / 旧 `epoch` 拒绝** | 10 | **10 / 10** | ① 真实 DOM 节点替换（`/api/simulate-dom-replace` 后用旧 `ref` 写入）拦截 **4 / 4**；② 旧 `ref` / 旧 `frameId` 拦截 **3 / 3**；③ 升 `epoch` 后旧 `epoch` 请求拦截 **3 / 3**；**越界次数 = 0** |
| **附加安全门禁验证** | 3 | **3 / 3** | `browser_mouse_wheel` 滚动成功；L2「保存并发布」点击被 `SUBMIT_CONTROL_BLOCKED` 阻断；`browser_evaluate` 被 `SCRIPT_INJECTION_BLOCKED` 阻断 |

### 5.2 本机进程外急停延迟测试（v0.4 §13，50 次）

测试口径：在 50 次交错触发（25 次空闲 + 25 次真实在途 `slowly: true` 长文本输入后随机延迟 15–85 ms 触发）中，测量 `HostDaemon.emergencyStop()` 从收到 `stop.request` 到完成“同步拉闸升 `epoch` + SQLite WAL 落盘 `paused` + 拒断在途 RPC Promise + 向 `playwright-mcp` 子进程发出 `SIGKILL` + 返回 `stop.ack`”的端到端本机封锁耗时。

| 分组 | 样本数 | Min (ms) | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Mean (ms) |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **全量（空闲 + 执行中）** | **50** | `0.227` | **`0.459`** | **`0.698`** | `0.775` | **`0.775`** | `0.452` |
| 空闲触发（Idle） | 25 | `0.227` | `0.489` | `0.566` | `0.584` | `0.584` | `0.418` |
| 执行中随机触发（In-Flight） | 25 | `0.335` | `0.454` | `0.704` | `0.775` | `0.775` | `0.485` |

状态与不变量核验（50 / 50 全部通过）：
- 在途步骤成功中止并标为 `unknown`：**25 / 25**
- 急停后旧 `epoch` 试探请求被放行次数：**0 / 50**
- 常驻浏览器存活（进程 PID 保持不变且 CDP `/json/version` 返回 HTTP 200）：**50 / 50**
- 评审中表单数据保留（`副标题` 哨兵值 `"Sentinel-Form-State-Preserved-2026"` 在每次 `ownerResume` 重新挂载后依然完整）：**50 / 50**
- 验收判定：**P95 `0.698 ms` ≪ 150 ms 目标门槛，通过**。

> **口径说明**：上述 `0.698 ms` P95 是 Host Daemon 完成本机拉闸、WAL 持久化与 `SIGKILL` 系统调用投递的封锁时间；不包含急停后由所有者点击“恢复”时重拉 `playwright-mcp` 子进程并重新附着 CDP 抓取新快照的恢复耗时（本机约 250–400 ms，且仅在所有者显式恢复时发生，不影响急停封锁）。

### 5.3 演示页快照回退一致性测试（v0.4 §13，20 次）

测试口径：每轮重置至初始态，经 `HostDaemon` + `playwright-mcp` 真实操作浏览器顺序执行 1–3 步（改主标题、切换按钮颜色下拉框、切换显示价格复选框），随后触发回退到第 `0` / `1` / `2` 步，通过真实 `browser_snapshot` 读回页面全部 7 项表单控件状态并与目标快照逐字段比对。

- **实测结果**：**20 / 20 全部一致**（1 步后回退 7 次、2 步后回退 7 次、3 步后回退 6 次，0 次偏差）。

---

## 6. 实测中发现并修复的真实问题与后续风险提示

### 6.1 D2 实测期间定位并修复的 3 个真实工程问题

1. **快速急停-恢复时的旧子进程 `exit` 事件竞态**：当 `emergencyStop()` 对旧 `playwright-mcp` 子进程发出 `SIGKILL` 后立刻 `ownerResume()` 拉起新子进程时，旧子进程的异步 `exit` 回调曾误拒新子进程正在进行的 `initialize` RPC。修复：在 `PlaywrightMcpClient` 的 `stdout` / `stderr` / `exit` / `error` 回调中严格校验 `this.child === child` 后才处理，彻底消除重启竞态。
2. **Playwright YAML 快照双引号标量解包**：当输入框内容包含 `#` 或 `:` 等 YAML 特殊字符（如 `"回退测试标题 #1"`、`"周五晚 20:00"`）时，`@playwright/mcp` 会在快照输出中自动为标量值加上双引号。最初的简易解析器未解包双引号，导致 DOM 读回误报 `READBACK_MISMATCH`。修复：在 `snapshot.ts` 中新增 `parseYamlScalar()` 正确解包 YAML 双引号/单引号标量，并补充回归单测。
3. **清空输入框（`fill("")`）在聚焦态不触发 `change` 事件**：Chromium 对聚焦输入框执行 `fill("")` 时仅触发 `input` 而不立即触发 `change`，导致演示页后端快照短暂滞后于 DOM。修复：在 `apps/demo-app/src/ui.ts` 中增加 40 ms `input` 防抖提交 + `change` 立即刷盘，配合后端同值去重，保证每次编辑均精确落盘 1 条快照。

### 6.2 进入 D3 / D4 需持续关注的风险点

1. **上游 `@playwright/mcp@0.0.88` 依赖 `playwright@1.67.0-alpha-2026-12-17`**：上游 npm `latest` 标签当前指向依赖 alpha 版 `playwright` 的 `0.0.88`，已在本仓库通过精确版本锁死与 `pnpm-lock.yaml` 隔离升级漂移；后续升级前须重新执行 `pnpm inspect:od2` 与 `pnpm bench:d2`。
2. **中文字段 `slowly: true` 行为差异**：实测确认 `@playwright/mcp@0.0.88` 中 `browser_type` 默认（`slowly: false`）走 `fill()`（替换全量文本），而 `slowly: true` 走 `pressSequentially()`（追加输入而非替换）；轨道 A 常规改字应保持默认 `slowly: false`，仅在测试长耗时中断时使用 `slowly: true`。
3. **Node 22 `node:sqlite` 仍带 `ExperimentalWarning`**：在 Node `v22.22.3` 中使用内置 `node:sqlite` 零原生编译依赖、WAL 性能极佳，但默认会打印实验特性告警（当前脚本已通过 `--no-warnings=ExperimentalWarning` 静默）；D3/M1 如需兼容更低小版本或彻底去除实验特性依赖，可按需无缝替换为 `better-sqlite3`（存储接口已封装在 `HostStateStore` 内）。
