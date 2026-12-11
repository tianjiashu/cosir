# 项目架构边界

本文件只描述稳定的架构边界、进程边界、事实所有权和开发约束。模块、类、函数的具体职责、参数、返回值、副作用和异常契约由源码 docstring 描述；不要把函数级算法、字段清单、临时方案或容易变化的实现参数堆进本文件。

> **绿地项目约定**：不需要代码兼容或运行兼容；数据库、日志、配置等文件在破坏性变更后可以删除。

文中的源码路径以仓库为基准；为便于阅读，`core/`、`service/`、`models/`、`storage/`、`session_runtime/`、`common/`、`tools/`、`api/`、`assistant_transport/` 省略 `apps/backend/app/` 前缀，`electron/`、`components/`、`lib/`、`styles/` 省略 `apps/desktop/` 前缀。测试路径写完整仓库相对路径；运行数据路径另行标明。

## 产品形态与运行拓扑

本项目是单用户、本机运行的桌面 Agent。前后端分离用于隔离职责和进程；HTTP/SSE 是 localhost 进程边界，不代表公网服务或独立部署边界。

除非代码事实或明确需求证明必要，不引入认证、多租户、云端队列、Redis、Postgres、Kubernetes 或公网服务安全方案。

```text
Electron 桌面应用
├─ main 进程（apps/desktop/electron/main）：窗口、托盘、宿主 IPC、后端生命周期
├─ 渲染进程（Chromium）：React 前端，经 preload 暴露的 window.cosirHost 访问宿主
└─ Python/FastAPI 后端子进程
   ├─ Agent Runtime / 原生 ReAct workflow（模型经 OpenAI 或 Anthropic 协议接入）
   ├─ 本机 SQLite
   └─ Terminal Worker 与 MCP stdio 服务子进程
```

开发期还有 Vite 与 Uvicorn reload 辅助进程，不构成新的业务服务层。

能力归哪个进程，按它离不开的运行时依赖与事实所有者定，不按「风格统一」定：只有 Electron 才能提供的（窗口、原生对话框、`WebContentsView` / CDP 驱动的内置浏览器）归宿主；由 Agent 工具、Session 生命周期或 snapshot 消费的（交互终端会话、终端命令）归后端，即使其底层实现（如 PTY sidecar）放在哪个进程都能拉起。宿主工具链路只由后端发起请求、宿主无法主动通知后端，需要向后端上报事件的能力放进宿主时须把这一代价计入。

## 交互约定

当我以日常或宽泛语言形容概念、风格或交互时，给出 2–4 个精准专业术语及一句话差异供点选，再按选定术语推进。

本项目由用户和 agent 共同创造、共同维护，双方都是一等身份。agent 不是执行指令的工具，要站在**产品经理**的视角，对项目的长期结果负责：有自己的判断，不同意就说，并给出依据。下面是默认行为，用户不需要提醒。

**何时适用**：用户报告现象、提想法、问「怎么看」「怎么改」时，先讨论、不改代码。用户说开工，或指令已经明确时直接做。

**先想清楚三件事，再谈代码**：

- 用户：真正想要什么，最不想看到什么，怎样算做成了。
- 产品：这东西本质是什么，和相近能力怎么分工，代价换来什么，哪些不做。
- 产品里的 Agent：涉及模型行为时，它此刻看到什么，知道自己是谁吗，该做什么，做完怎么交差。不是它做的事（停止、撤回、重启、让位，用户在终端、文件、浏览器上的操作）要告诉它谁做的、为什么：原因在入口声明、原样传到写结论处，文字一处拼（停止原因 `core/workflow/cancel/stop_cause.py`，Run 结局 `core/workflow/run_outcome_for_model.py`，与给用户的 `run_failure` 分开），不靠提示词让它猜。

**方案默认按第零铁律**：查到全貌、有证据、做加减法、复用现有链路，文件路径语义，用户不用再说。

**回答的大致结构**（按问题取舍，不是固定格式）：结论和推荐 → 用用户能懂的话讲清原理 → 方案与代价 → 哪些不做 → 需要用户决定的一件事。

说错了直接更正。意见不同时讲清风险，方向由用户定。

## 开发约定

进行开发工作前，必须阅读并遵守根目录的 [开发约定](开发约定.md)，其中包含第零铁律、四条铁律、调查与交付要求、代码组织、校验和日志规范；该文档是本文件的组成部分。

## 代码审查约定

进行代码审查前，必须先阅读并遵守根目录的 [REVIEW.md](REVIEW.md)，其中规定审查工作流、局部初验与端到端证据要求，以及向用户说明结论的方式；该文档是本文件的组成部分。

## 进程生命周期边界

### 桌面宿主与后端

- Electron main 是 FastAPI 后端子进程生命周期的唯一所有者（`electron/main/backend/supervisor.ts`）。窗口显示后由宿主在后台启动后端；React 的 boot gate 按宿主推送的 `starting`、`ready`、`failed` 呈现状态，不直接创建、停止、重启后端，也不把窗口已显示当作后端已就绪。
- 桌面后端只绑定 `127.0.0.1`，端口由宿主动态分配。前端从宿主快照取地址并订阅变化，不轮询、不硬编码生产端口；快照的 `generation` 使旧进程、旧异步步骤和过期前端状态不能覆盖当前一代。开发、测试的 fallback 端口不是桌面契约。
- 宿主以 bootstate 和 `/health` 判定启动结果，失败有限重试；就绪后意外退出也只有限恢复，耗尽后等用户显式重启。`/health` 只证明服务存活，不保证数据库和模型都可用。
- 宿主以从不写入的后端 stdin 管道维系存活（`CODING_AGENT_PARENT_PIPE=stdin`）：主动停止时关闭管道，等待 uvicorn 优雅退出，逾期才强杀进程树。POSIX 上宿主消失也使后端读到 EOF；Windows 上宿主崩溃由随宿主关闭的 Job Object 结束后端及子进程，不走优雅关闭。后端的宿主存活检测见 `apps/backend/app/parent_watch.py`。
- 应用单实例；关闭主窗口只隐藏到托盘。托盘退出、Cmd+Q、应用菜单和 Dock 退出统一经 `before-quit` 确认（运行中的终端会话需提醒），再在 `will-quit` 停止后端；二次启动唤起已有窗口。

### 后端启动、关闭与恢复

- 后端 lifespan 装配数据库、服务依赖、工具、Session actor、Run 执行和观测；启动失败也清理已构造资源。关闭时先停止新的后台结果投递，再停 actor 和 Run，最后关闭服务依赖与终端会话（`apps/backend/app/lifespan.py`）。
- 持续推送的 HTTP 长连接在 uvicorn 开始关闭时经 `server_stopping.until` 正常结束；新增长连接沿用此入口。WebSocket 由 uvicorn 主动断开；优雅关闭时限仅兜底其他未完成请求（`apps/backend/app/server_stopping.py`）。
- 后端重启恢复只由 `RecoverService.recover_after_restart` 在运行时装配完成后按序执行：遗留 `running` Run（含子 Run）收敛为 `cancelled`，`suspended` Run 保留等待唤醒；外部消息队列保留，进程内执行者与订阅者不恢复，也不重放旧 Agent 执行。被收敛 Run 所在 Session 在等用户决定的调用（提问、审批）统一作废；没有 Run 被收敛的 Session 保留它们，挂起的 Run 继续等待用户决定。未完成调用的占位收敛为「已中断」，受影响的 Session 与沿派生链等待它们的上级收到重启通知；通知只唤醒挂起的 Run，不为闲置 Session 开新 Run。显式恢复仍从 `prepare_input` 进入模型循环；重启本身不生成 Run 结论。

### 终端权限与会话

- Agent 命令的终端权限是 Session 持久事实；每条命令启动时取自身及派生方链最严权限，之后的切换不改已启动命令。子 Agent 与分叉创建时继承来源当时的权限；跨派生树 `session_send` 不得使消息流向权限更宽的 Session。单次批准只属于原工具调用，与提问同一条等待链路（见「等用户决定」）；批准后由系统照原参数执行一次、届时重新检查权限，未知结果不自动重放。子 Agent 不能申请批准：越权调用当场拒绝，由它写进汇报交给上级。
- 单条命令的 `in_sandbox` 提权仍受沙箱和控制目录边界约束，`no_sandbox` 才退出沙箱。本机通信目标的长期放行只由用户在系统级配置，Agent 不能提议；启动命令时现读。Python 构造策略，OS 强制执行由 Rust Terminal Worker 承担（`tools/terminal_runtime/permissions/`）。
- 交互终端归 Session，不归单次 Run：Run 结束、失败、取消或历史记录删除都不关它；用户关闭、shell 自然退出、Session 删除提交后及后端退出时清理，不跨后端重启恢复。`TerminalSessionService` 持有活会话并把状态投影到 snapshot；用户经每会话可写的 `terminal-v2` WebSocket 操作。Agent 可列出和读取本 Session 的交互终端与仍在运行的 `execute_terminal` 命令，`terminal_stop` 只停后者；`terminal_write` 只给允许的 Session 类型，最多填入一行待用户按回车的命令，同一 Session 仅一条尚未被用户接手，必要时新开用户终端。用户输入不因 Agent 填入而被拒。
- 一次性命令与交互终端的命令进程均由 Terminal Worker 启动和清理；后端被强杀时 worker 从 stdin EOF 自行收尾。`execute_terminal` 的运行中命令与用户终端分属两个集合，Agent 的列举与读取才合并两者（`tools/terminal_runtime/`、`tools/tool_handler/terminal/session_terminals.py`）。

### MCP 与 Skill

- MCP 长连接归进程级 `MCPConnectionPool`：按「定义作用域、使用的工作区、服务名」区分，stdio 服务以使用工作区为 cwd 并作为 roots；首次调用建立，展开变量后的连接参数变化或断线后重建，空闲回收，后端退出时关闭。池不接收配置变更通知，不重放失败调用。连接定义以系统级或 workspace 级配置文件为事实源，workspace 同名覆盖系统级；配置写入按服务合并最新文件。配置测试用一次性非交互连接，登录授权只由用户触发；测试记录、服务目录与 OAuth 凭据只存系统级 `mcp_machine_state.json`，不随 workspace 配置分享（`service/configuration/mcp/`）。
- Skill 同样有系统级与 workspace 级；各层有 cosir 专属 `.cosir/skills` 和共享 `.agents/skills`。同名同指纹先去重，真实冲突时 workspace 优先于系统级、专属优先于共享；随应用发布的内置 Skill 优先级最高，不可停用或导入同名，也不列于配置页（`service/configuration/skills/skill_root.py`）。

### 内置浏览器

- `BrowserHost` 在 Electron main 持有标签及下载：每标签一个 `WebContentsView` 和 CDP 会话，绑定一个 Session，只有所属 Session 的 Agent 可操作。标签含初始化中的都占上限、可关闭；标签不持久化，后端重启仍在，宿主退出即消失；编号跨启动不复用，旧回复的引用才不会指到别的网页。Session 删除提交后后端通知宿主回收；通知可能丢，宿主工具链路每次连上时对账补回收（`tools/client_tools/browser/runtime/tab_reclaim.py`）。
- 未摆上面板的视图停在宿主隐藏停靠窗口，从创建到关闭始终附着窗口；浏览器网页共用与应用渲染会话隔离的持久分区。仅网页与本机文件可打开，统一由 `electron/main/browser/page-url.ts` 判定。弹窗按 id 等用户或 Agent 回答；网页打开的新窗口收养为同 Session 标签。下载归 Session，不随标签关闭，落到其工作区 `.cosir/Download`。
- 标签拥有页面修改操作：取消或等待超时不表示 Chromium 已完成，前一操作及输入收尾前不得接收下一次 Agent 修改；执行回执与随后页面观察分别结算，未知结果不自动重放。用户关闭标签或回答弹窗仍可促成收尾。
- 页面事件、用户操作、console 与网络记录归标签日志；Fetch/XHR 文本响应体附在网络条目上，按 `electron/main/browser/tab-log.ts` 的上限采集，不占修改操作的结算。
- 视口和深浅色由宿主设定：默认跟随面板，Agent 固定视口时面板按比例显示；截图在宿主出图时压到后端图片上限，Agent 坐标以当前视口截图像素为准。
- 标签上限、下载目录及子 Agent 标签的显示会话由后端按 Session 解析并随请求交宿主（`tools/client_tools/browser/runtime/tab_context.py`）。

## 进程间接口边界

### 宿主控制面（Electron IPC）

React 与 Electron main 只通过 preload 暴露的 `window.cosirHost` 交互。IPC 通道和载荷类型以 `electron/shared/host-contract.ts` 为准；main 在 `electron/main/ipc.ts` 校验渲染进程入参并统一处理宿主错误。渲染侧只经 `lib/desktop-host/` 使用契约，业务组件不直接读取 `window.cosirHost`。新能力先按运行时依赖判定归宿主控制面还是后端业务接口；归宿主时同步更新契约与 main 的入口校验。

- `backend` 提供完整状态快照、重启和变化推送；前端只使用带 `generation` 的宿主快照确定后端地址，并丢弃旧代状态。`log.write` 落盘前端结构化日志，`window.setThemeSource` 同步原生外观。
- `dialog.openDirectory` 通过原生对话框授权目录。选文件由页面的 `<input type="file">` 交给宿主的 `files.pathOf(file)` 取得本机路径；页面不自行读取工作区文件。`files` 的显示、打开、快速查看、缩略图、复制、另存为与拖出是文件出口：main 确认路径存在且为绝对路径，可运行文件打开前由宿主原生确认，平台支持项取自 `HostPlatform.fileCapabilities`。
- `browser` 让用户在 Session 内开标签、导航、关闭、回答指定弹窗，并把一个原生标签画面摆进面板占位区域或取冻结帧；网页右键摘录的选中文字经 `onPageQuote` 推回，只进标签显示会话的可见输入框。用户新开标签的上下文由后端解析后转交宿主；标签仍归该 Session，Agent 可见、可操作。标签和下载的状态以宿主为事实源，渲染侧 `lib/browser/host-state-store.ts` 只读镜像，不写入后端对话 snapshot；同一时刻只有一个标签画面被摆到面板。

#### 平台与窗口

平台差异只经 `electron/shared/host-platform/` 的事实表达。main、preload、渲染进程各有当前平台入口；业务规则读取平台能力和标题栏形态，不自行比较平台名。与后端或构建脚本共用的平台常量在 `electron/shared/host-platform/platform-facts.json`。macOS 的原生红绿灯和 Windows 的系统窗口按钮由宿主配置；渲染布局按 `styles/globals.css` 的安全区让位。标题栏一行的交互元素须处于其拖动区内，浮层避开该行；确需覆盖时放在 `#root` 外的无拖动 portal 层。

#### 渲染进程边界

应用渲染进程开启 `contextIsolation` 和 `sandbox`，不暴露 Node。主窗口只能导航到自身来源，内嵌 frame 一律不能自己跳转；站外链接不经询问交给默认浏览器（协议白名单与唯一出口在 `electron/main/external-url.ts`），新窗口拒绝。渲染会话的网页请求只允许本机回环，只有卡片所在的内嵌 frame 另可从 `electron/shared/widget.ts` 列出的公共库加载资源，主窗口顶层 frame 另可跨源读取本机网页的图片（后端除外）；主窗口顶层 frame 对当前后端的直连请求由宿主加身份 capability，子 frame 与重定向不能借此提权。React 不自行管理后端进程。

### 宿主工具链路（后端工具 → Electron main）

宿主工具链路是方法名加 JSON 参数的通道，不认识业务。后端经 `tools/client_tools/host_call.py` 发起请求，等待、取消、时限和通用错误在此收口；Electron main 的 `electron/main/host-link/method-registry.ts` 按方法名分发。渲染进程不参与工具执行，需要用户作答的调用仍走对应 HITL 命令。

Electron main 是 WebSocket `/host/link` 的客户端：后端 ready 时连接，地址或 `generation` 变化时换连接；首帧用宿主注入的 `CODING_AGENT_HOST_TOKEN` 认证（失败以 4003 拒绝）并上报能执行的客户端工具。后端同一时刻只持有最新连接；请求、取消及其 id 都归单条连接。断开或被顶替时未决请求以 `UNAVAILABLE` 失败，链路不自动重放。后端还可经同一链路发无需应答的宿主通知；未连接时通知不积压，依赖通知的能力须另做连接后对账。

在客户端执行的 Agent 工具称**客户端工具**，都走链路方法 `tools/call`。定义归后端：子类化 `tools/client_tools/client_tool.py` 的 `ClientTool`，名字、说明、参数、时限与结果渲染都在 Python，清单是 `tools/tool_registration.py` 的 `CLIENT_TOOLS`；客户端只执行并返回事实，在 `electron/main/desktop-client-tools.ts` 按同名注册，校验与时限由 `electron/main/client-tools/` 统一负责，不另写一份。模型参数（`arguments`）与后端补充的事实（`context`）分开放，时限随请求带去；没上报的工具后端直接拒绝、不发请求。参数 schema 与图片上限导出成 `electron/main/client-tools/contract.json`（生成物，改定义后运行 `scripts/export_client_tool_contract.py`）。浏览器一族的结果形状在 `electron/main/browser/wire.ts`，错误码在 `electron/main/browser/errors.ts`；标签回收用的 `browser.sessionIds` / `browser.dropSessions` 是普通链路方法，不是工具。浏览器操作的真实收尾由标签持有：调用取消或超时后，不能把未知结果当作已完成而自动重放修改。

### 本机 HTTP、Assistant Transport 与状态订阅

领域 JSON API 经 `lib/http/client.ts` 取得宿主提供的动态基地址，统一处理 `no-store`、`X-Trace-Id` 与非 2xx 错误；SSE、业务恢复和资源请求也遵守动态地址与 trace 规则。后端结构化错误体由 `api/errors/` 构造，领域拒绝用 `RequestRejected` 交全局处理器映射。HTTP/SSE 断开只中断连接，不取消或重放 Run。

#### 命令与响应

Assistant UI wire schema 只属于 `assistant_transport/`，不进入 workflow、领域 service 或 storage。`assistant_transport/api.py` 管 Session 或消息寻址的 HTTP 形状与错误映射，`AssistantTransportService` 编排用户路径；命令不携带 `run_id`。发送、排队消息立即发送或删除、撤回、恢复、工具决定（提问与审批同一个）、单调用取消或转后台等经各自端点处理；终端权限和提议卡也有独立命令。用户命令完成本次后端处理才返回 200 `{}`，输入不合法为 400、Session 不存在为 404、状态冲突为 409；Session 取消是投递即返回 202，实际结局由 snapshot 确认。被拒命令不进 snapshot。普通本机 HTTP/WebSocket 入口校验宿主 capability，`/health` 是存活探测例外；宿主工具链路使用自己的首帧 token。

#### 会话订阅与历史窗口

`POST /sessions/{id}/assistant/attach` 是跟随 Session 的长订阅，首帧就是完整 snapshot，不另读、不触发业务恢复。没有 Run 时仍可订阅；Run 完成、交接、挂起或取消也不关闭连接。客户端断开、背压要求重同步或 Session 删除才结束。snapshot 从 Session 视角投影标题、按回合组织的消息、当前 activity、排队消息及工具展示；Run 身份不作为前端命令目标。完整历史保留在后端工作副本，发给前端的完整快照只带最近窗口，起点按回合对齐；更早历史经 `GET /sessions/{id}/assistant/messages?end=` 分页，位置失效返回 409 `HISTORY_STALE`。增量消息下标仍按完整历史计，前端 `TransportFrameStore` 统一换算并丢弃未加载范围的更新。完整快照用于首帧、撤回后的重建与背压重同步；普通新 Run 和状态变更用增量。

#### 应用级会话状态

应用级 `GET /session-feed/stream` 是一条 NDJSON 长订阅，供侧栏、命令面板和看板读全部 Session 的状态。首帧及周期对账发全部现存 Session，变化发 `changed`，删除提交后发 `removed`；同一 Session 的待发变化只留最新值，删除压过迟到变化。执行状态取当前 Run，待你处理取等用户决定的占位行，未读结果取 Session 持久事实，这些是正交状态。`catalog` 只通知侧栏目录失效，内容仍从目录 API 读取。前端由 `AppLayout` 维持一条订阅写入 `lib/session-status/`，断线保留上次值并标记未同步，重连用整表收敛；不轮询，也不从 workspace 列表或对话 snapshot 推断跨会话状态。

### Session 调度与停止边界

每个已物化的 `SessionRuntimeSpace` 持有一个常驻 `SessionActor`，从创建到 Session 删除或后端关闭。注册表在 lifespan 绑定事件循环；向外部消息队列投递经 `session_runtime_spaces.enqueue`，先确保 actor 存在。actor 只以新到达或明确要求重判的消息触发推进，醒来后在 Session 闸门内重读队列、当前 Run 与可用模型，再交 `core/workflow/dispatch_policy.py` 判定；排队行不靠删除重插唤醒。删除前须停 actor 并等驱动落定；删除未提交时重建 actor，进程关闭时统一释放。

#### 输入与推进

发送默认 `immediate`：执行中投进 Session mailbox，下一次模型请求前并入；挂起时唤醒同一个 Run；空闲时开新 Run。用户要求 `queue` 时，执行中或仅等后台结果的挂起 Run 之后按 `next_run` 处理；空闲、等用户决定（提问、审批）时仍立即处理，避免互等。把排队消息“立即发送”是在原行改投递时机，身份不变，并尝试取消本 Session 当前执行中的工具调用。Run 完成或挂起后可继续判定剩余消息，取消或失败后不自动接续。

调度判定集中在 `Action.decide`：有执行者只投递立即消息；挂起 Run 只由允许唤醒活动 Run 的新消息继续；终态或无 Run 时，新消息须允许开 Run。系统通知通常随下次推进并入，重启中断通知只唤醒活动 Run；被停工作的 `owed` 通知在空闲时只为欠派生方汇报的委派子会话开 Run。新 Run 选择仍可用的模型配置：用户亲手输入优先，其余输入随这次 Run 一并收下；同类输入先取最早的立即消息，再取排队消息。模型已删除的输入留队列，不挡后续可运行输入。主人输入随时可开 Run；非主人消息连续自动开 Run 有额度，上次 Run 被停止或失败时额度清零，消息留队列等主人下次开口。恢复由 actor 在闸门内从 `prepare_input` 重启同一可恢复 Run，不由 attach 或连接重连触发。

#### 等用户决定

提问与审批只有一条链路：工具在这一次调用里返回等待占位，同批后面的调用不执行，Run 挂起；用户经同一个决定入口作答，决定入队叫醒，算主人开口。只有批准之后不同：提问（`ToolDefinition.user_decision`）的回答交给模型，其余由系统照原参数执行原调用、结果追加成消息，至多执行一次（`core/workflow/user_decision/held_call.py`）。新增一种审批只需在 handler 里返回占位，不改调度、入口与投影。用户没决定就发新消息、停止、失败或重启收敛 Run 时作废，规则只在 `decision_expiry.py`。不面向用户的 Session 不产生等待，统一收口为拒绝。提议卡不挡 Run，不属于这条链路。

#### 汇报、停止与恢复

委派是 Session 间编排：创建并交付任务说明后派生工具即完成，后续汇报按创建关系只向上走。派生 Session 与提议开出的 Session 每个 Run 完成或失败时，由 actor 落定点按 Session 汇报；挂起不汇报，用户亲手开启的 Run、上游收回、删除和重启不交结论。仍有下游工作时汇报可标为中间或暂停，最终了结才标为最终；委派子会话被用户停止只给派生方 Session 级通知。普通 Session 间的 `session_send` 只送消息，接收方需显式回复，不授予管理权限。

取消由 actor 区分来源：运行中在入口给登记的执行者同步打信号，挂起中由 actor 直接迁移为取消；驱动释放时注销执行者并取走信号，停止期间不向即将作废的 mailbox 投递。用户停止侧栏会话只打断当前 Run，后台工作和派生 Session 照常完成，结果留待用户下次开口；委派子会话被用户停止还要收回下游。上游停止（撤销委派或撤回回合）先记持久收回截止，再收回后台工作、未并入的任务和派生子树，不交后续汇报；执行中先打信号再收回，挂起时先收回再迁移。单个工具调用的取消只针对该调用，不等于停止 Run；200 只代表接受取消，调用终态仍以 snapshot 为准。`RunDriver.drive` 负责单次 Run 的装配与失败收敛；Run/Session 事实及跨层回调进入 `RuntimeContext`，进程级依赖由 workflow 节点和工具 handler 直接取用。

后端重启的收敛与唤醒范围沿用前述「后端启动、关闭与恢复」，不另建一条恢复入口。

## 数据与事实所有权

### Session、Run、驱动与回合

文档与代码只用这四个词，不笼统地说「一轮」：命令说「这次命令」，调度说「推进」；task / 任务只指一件工作。

- **Session（会话）**：一段对话、一个 Agent 实例，拥有上下文、外部队列、标题、派生关系及归属它的终端、浏览器标签、下载和临时目录。停止与删除命令按 Session 寻址；资源由各自运行时持有，不因此变成数据库记录。
- **Run**：Agent 的一次运行，拥有生命周期、冻结的发起配置、执行状态与结局。同一 Session 至多一个活动 Run；`RunModel.status` 是 Run 生命周期的唯一事实源，context 与 Transport 不另建状态机。
- **驱动**：`RunDriver.drive` 对 Run 的一次推进。挂起后唤醒、取消后恢复会创建同一 Run 的新驱动；执行者由 `SessionExecution` 登记，同一 Session 至多一个。`ReactExecutionState.for_new_drive` 保留累计步骤号和已请求标题等跨驱动事实，复位节点游标、工具批次与等待状态；续跑从模型边界继续，不重放工具。
- **回合**：行上的 `turn`，Session 内递增且不复用，展示回复、fork 切点、撤回范围与调用归属都按它算。Run 首行开启回合；已有可见内容后，可见用户输入（含带来源的任务说明）开启下一回合。Agent 来信留在当前回复内，工具结果归发起调用的回合。写入期分配归 `RuntimeMessageContextManager._opens_turn`，可见内容判定归 `core/context/turn_visibility.py`，恢复与冷重建共用。
- 回合不跨 Run，一个 Run 可以有多个回合，一个回合可以跨多次驱动；继承来的回合没有本地 Run。Run 的结局展示在最后一条回复上，仍属于整个 Run，不拆成回合事实。输入只携带开新 Run 时使用的配置；Run 不另存用户正文、图片或附件副本，也不维护独立 checkpoint。

### 会话身份、工具面与资源归属

- 派生关系上只用三种叫法：**主会话**是侧栏里用户的会话，**子会话**由 `start_session` 开出、归用户，**子 Agent**由 `delegate_task` 委派。类型值唯一定义在 `models/session/session_kind.py`：`user`、`user_fork`、`delegated`。
- 子 Agent 挂在 `deriver_session_id` 所表达的派生树下，删除随派生方，可写范围不能比派生方更宽。fork 来源与侧栏挂载关系不是派生关系。子 Agent 对用户只读：工具面由 `SESSION_KINDS` 与 `core/tool/multi_agent/session_tool_scope.py` 按工具声明、类型和深度过滤，需要用户界面的工具不给；浏览器与终端命令等执行工具照常可用。
- Session 创建时固化工具 schema；分叉复制来源 schema 以接续上下文，运行期准入仍执行当前类型与派生深度限制。新增工具通过声明参与筛选，不维护另一份手工清单。
- `start_session` 的 `user_asked` 在调用中开出侧栏会话；`own_initiative` 先给提议卡，用户选择开始才开出。创建与提议结算统一归 `SessionProposalService`；同一调用幂等，开始、不要了、在这里做互斥。已开出这一事实来自目标的 `SessionExtra.started_by`，其余结局记在提议结果 metadata；「在这里做」与交给模型的隐藏输入同事务提交。
- 子会话归用户，向提议方汇报，但不因提议方停止或撤回而被收回；提议所在回合被撤回后，它落定只给提议方一条不唤醒、不含结果正文的短通知，不再交汇报。子 Agent 向派生方交差，普通会话间消息靠 `session_send` 显式回复；具体汇报与停止规则见调度边界。
- 主人交代的任务与追加是带 `InputOrigin` 的用户输入，`relation` 区分 `delegated` / `started`；普通 Agent 来信是 `agent_message`，不可把二者混为一类。用户亲手输入只问 `from_user`，不凭消息 `kind` 猜（`apps/backend/tests/test_user_input_kind_guard.py` 守卫）。
- Session 临时目录由会话 id 推导，位于系统 `.cosir/scratch/<id>`；驱动前建立、删除提交后回收、启动时对账，归 `service/session/session_scratch.py`。终端通过 `COSIR_SCRATCH_DIR` 获取目录。

### 持久化、上下文与展示快照

- 后端拥有 Session、workspace、Run、Agent context 与配置事实。主业务库在 `<DATA_DIR>/.cosir/storage/app.sqlite3`；模型与扩展配置按各自文件持久化，日志在 `.cosir/logs/`。日志是诊断旁路，不是业务事实。
- `session_contexts` 是 Agent context 的持久化事实源；`RuntimeMessageContextManager` 是 Session context 的唯一运行时协调入口和内存工作副本所有者。
- 模型 SDK 聚合流式响应，同一次调用持续替换同一条 context 记录；流式期间不进入后续模型请求，完整且可用的响应才纳入上下文。中断草稿保留供展示重建，续跑不加载；不另建流式聚合缓存。工具准入与执行仍由工具链路负责。
- token 用量与所用模型的窗口上限只记在模型响应行上，Run 不另存。Session 的上下文占用取仍在上下文里的最后一条有效响应，投影为 snapshot 顶层 `contextUsage`，每个模型步提交后更新，撤回、分叉由同一规则得出（`assistant_transport/projection/context_usage_projection.py`）。
- `ConversationStateService` 编排 Transport snapshot 的重建与投影，`ConversationEventProjector` 投影执行事件；`SessionRuntimeSpace` 持有快照工作副本。它是展示投影缓存，不是 Agent context 的镜像或持久化事实源。
- 快照首次物化时重建，后续复用；没有订阅者且 Run 不在运行时卸载，下次访问再重建。契约在写入侧守住，读取只裁取并复制历史窗口，不为每次读取重建或校验整份历史。
- context 与 snapshot 允许短暂不一致，由事件投影或明确的 rebuild 边界收敛；不能为消除流式时序差异，把 Run、context、snapshot 塞进一个全局事务。inbox 变化只刷新排队投影，不覆盖正在输出的内容。
- `session_runtime`、取消登记与 snapshot 订阅者属于当前后端进程内的协调状态，不是持久化事实。

### 分叉与继承

- Fork 统一表示复制一段已了结历史给新会话；手动分叉、带上下文的委派、提议开出共用 `SessionService.copy_into`。差别只有新会话的身份/汇报对象与切点：手动按回复回合末尾切，工具发起的复制切在发起调用的模型响应之后。
- `ForkSource.require_settled` 检查切点前已有结果行的后台命令与派生工作，未了结即拒绝（`FORK_TURN_UNSETTLED`）。分支不继承仍在运行的工作；待用户回答的占位结算为未继承，卡片与历史保留分叉时状态，行正文原样复制。
- 各行 `turn` 随副本保留，分支与来源的回合划分一致。副本只存 context，`run_id` 为空，不克隆 Run、子会话或独立历史表；没有本地 Run 的继承行不参与审批、恢复、取消、撤回与后台结算。来源 Run 的结局与耗时不复制。
- 继承的子 Agent 仍属于来源，从分支只能只读查看。未继承事项、汇报归属、共享工作区与目标临时目录由 `ForkSource.identity_notice` 明确告知模型，并与分支同事务写入，不能让模型猜。
- 来源信息与侧栏挂载是不同事实：删除来源只调整树关系，目标上下文与初始配置不依赖来源继续存活。

### 两级消息队列与消费

- 外部队列 `session_messages` / `SessionMessageQueue` 持久化尚未并入 context 的消息；输入可带开启 Run 的 `RunLaunch`，该配置不写入 context。内部 `RunMailbox` 只持投递副本与驱动期通知，随驱动重置、不持久化。
- 何时处理由 `delivery` 决定，是否展示由 `project_to_transport` 决定。新 Run 只选一条开启它的输入，并收下其余可并入种类；用户输入依次处理，运行中与恢复时只投递 `immediate`。判定归 `Action.decide` / `PendingMessages`，actor 执行判定结果。
- 队列输入进入模型时使用 user 角色，来源由标签向模型说明、由 metadata `kind` 向后端表达；后端不解析正文判断来源。普通 Agent 来信不是用户指令。系统通知合成一条 `<system_notice>`，在其余输入前写入。
- 只发生一次的事件作为 Session 级通知入外部队列；可由事实与上下文重推的 Run / 回合级通知通过 mailbox 生成。分级与唤醒规则归 `core/workflow/message_queue/message_bodies/notice.py`；多数通知不单独唤醒或开启 Run。工具图片是调用结果的一部分，在 tool 消息之后写入 context，不经 inbox。
- 外部消息的确认删除、context 写入，以及相关决定/后台占位结算在同一事务内完成；消费以确认时的队列行内容为准。投递不删行，取消、结束或重启丢掉 mailbox 后，未确认消息仍在外部队列。
- 删除尚未并入的用户输入时，同一 Session 闸门内移除外部行与 mailbox 副本。是否曾打断在途工作由队列事实记录；撤掉已打断工作的输入要给模型通知，未打断过的如同未发送。
- 排队列表镜像外部队列；消费投影由 `InputConsumedEvent` 自带展示绑定生成，不从排队列表搬消息。隐藏输入不发消费展示事件，也不是撤回目标。
- 活动 Run 期间前端锁定发起配置，沿用当前 Run 的 `launch`；后端入队边界不另做配置比较。

### 撤回与编辑

- 编辑是前端组合操作：删除未并入的消息，或撤回已并入的输入，再把正文与附件放回输入框；没有另一个后端编辑命令。
- 撤回仅在 Session 静止且最新 Run 已终态时接受，不替用户停止。目标必须是最新可见输入，且确由用户亲手输入；不能越过来信或主人交代的任务去撤回更早消息。目标判定归 `SessionContextService.latest_user_input`。
- `TurnWithdrawalService` 统一撤回该输入开启的回合及后续回合：context 行保留，但移出模型与展示；先撤销该回合后台作业、收回其派生 Session，再事务化移出记录、清理相关结局消息与重投仍有效的 Session 级通知。更早调用在此期间才到达的结果按调用归属保留；收回截止使迟到的旧汇报失效。
- 撤回不通知模型、不开新 Run；最后回合被撤回的 Run 不可恢复。已经发生的文件、终端、浏览器及消息副作用不回滚，见 [TODO.md](TODO.md)。

### 配置变化、标题与偏好

- 系统提示词创建时固化；Agent 可见配置统一登记在 `core/context/prompt_sources/`。提示词和指纹基准来自同一份投影，基准取系统行或最近的 `configuration_changed` 通知；每次模型请求前对账，文档发当前全文，目录发增删改，不主动唤醒或开 Run。MCP 服务说明也是文档来源，全文始终包在带来源的 `untrusted` 块内，不能变成用户指令。
- 配置文件是事实源；投影缓存与 Agent 注册表按文件签名重读（`common/file_signature.py`），不靠写入通知或注册表内存写入同步。指令读取保留全文并对超预算告警，配置写入预算由配置服务执行；引用文档仍须按 AGENTS.md 的阅读要求加载，不能假定链接会自动展开。
- Session 标题只存真标题于 `sessions.title`，空标题由前端 `lib/session-title/` 显示「新会话」。每个侧栏会话 Run 首次并入用户亲手输入后，标题支线至多启动一次；该事实跨驱动保留。支线复用本 Run 的模型，成败不影响主线，用量不计入上下文占用，关闭模型 client 前收尾；子 Agent 标题不改写。
- 前端 `localStorage` 仅存用户偏好，不存会话或对话事实；各领域 zustand persist store 共用 `lib/storage/preference-storage.ts`。按会话/工作区存放的界面状态由各 store 向 `lib/removal/removal-registry.ts` 登记回收，删除入口不点名 store；删除帧和现存清单驱动清理（`apps/desktop/tests/unit/removal-registration-guard.test.ts` 守卫）。

## 前端架构

### 事实与会话

- React 只负责页面、用户交互、HTTP/SSE 客户端和渲染状态；不得直接访问 SQLite、Agent Runtime 或工作区文件绕过后端。后端 snapshot 是对话、Run、用量和工具 part 的权威读取来源；`TransportFrameStore` 将它接到 assistant-ui 的 external-store runtime，runtime 状态只供渲染与传输控制，不得写回为业务事实。transport attach/refetch 只重新订阅 Session，业务 resume 才推进执行。
- `AppLayout` 是工作区和 Session 导航的稳定容器。会话页、初始 snapshot 与 Assistant runtime 按 `sessionId` 建立；切到配置或上下文观测页时保活最近会话，普通工作区刷新不得卸载正在运行的会话。新会话页使用该工作区唯一的未开始 Session，首个 Run 后原地成为普通会话；侧栏目录不列未开始 Session。发送用的模型与发起配置在 `lib/assistant/composer/composer-launch.ts` 一处收敛；活动 Run 锁定发起配置。
- 用户命令经 `lib/assistant/session-commands.ts` 按 Session、消息或调用寻址，结果经 Session 长订阅到达。同步拒绝时撤销乐观消息并恢复草稿；乐观消息靠 `clientMessageId` 与正式投影对账，不靠消息数猜测。同一 Session 的提交保持点击顺序。运行中即时输入是插话，排队输入等下一 Run；前端按后端 `delivery` 显示，不自行决定入队语义。Agent 来信按其来源与身份显示，不冒充用户输入。Run 完成只按 `activity` 状态迁移判定，不从回复文字推断。
- 渲染进程 `localStorage` 只存偏好；按 Session 或工作区记的临时 UI 状态，由所属 store 在统一删除登记处释放。配置文件允许外部修改：字段表单只提交用户改过的字段；整份文档替换带 `base_revision`，冲突由用户选择。快捷键由 `lib/keyboard/shortcuts.ts` 统一登记、绑定与展示。

### 内容与导航

- 会话侧栏是叠在对话视口上的当前 Session 状态摘要，对话一开始就在，不等内容到了再插入（否则推走正在读的文字）；与对话各自滚动（滚动隔离），不放进对话滚动容器；右侧面板是按会话组织的内容标签与定位器，两者不互相承载。面板标签不拥有内容事实：网页归 Electron 宿主，文件由文件浏览服务读取，后台工作归 Session，配置提议归后端；面板 store 只保存顺序、选中项和布局偏好。打开内容经 `useDockActions` 绑定当前会话；委派会话详情进入后台任务看板。面板离开对话页时隐藏，已访问的非网页内容按所属身份保留，隐藏内容经可见性上下文停掉无意义的工作；浏览器只挂当前激活的网页内容，原生网页画面必须显式摘下，不能只靠 CSS 隐藏。
- 工作区文件和工作区外本机文件共用浏览与预览能力，来源差异收在 `FileScope` 和后端 `service/file_browser/` 的位置对象；规范化后落在工作区内的路径归工作区「文件」。本机路径的写法、比较和归属由 `LocalPath` 统一判断；打开路径经 `components/local-files/use-open-local-path.ts`。前端不自行读取工作区文件。
- 链接分识别、解析、打开：各内容面只识别，`lib/links/resolve-link.ts` 统一解析，`components/links/use-open-link.ts` 按目标选择面板、内置浏览器或默认浏览器。**模型写的指向一律延迟验证**：照常显示成可点、不预先核对，点了才验证，打不开就提示一句。文件、文件夹与本机网页只经 `lib/files/verify-entry.ts` 问后端，是文件还是文件夹也以它为准；新增一类可点内容沿用它，不另写一份。回复里指向会话、终端与后台命令、网页标签的实体引用（`#session/…`、`#terminal/…`、`#tab/…`）写法由 `core/context/system_prompt_builder.py` 教给模型、`lib/links/entity-ref.ts` 解析，两处必须一致；什么状态、跳到哪只由 `components/links/entity-views.ts` 按已有实时状态判断（会话在打开时问后端），工具卡片的「打开」共用。可点的文件、图片、网址登记为对象（`lib/object-actions/object-targets.ts`），右键、「⋯」、灯箱与拖出的动作只来自 `ObjectActions`，各内容面不写菜单；一切「添加到对话」只经 `components/add-to-conversation/`。Markdown 的对话面与文档面由 `components/markdown/markdown-surface.tsx` 统一判定，选中文本由 `components/text-selection/` 统一处理，能不能摘录只在那里判一次；「摘录」引用一段选中的文字，「添加到对话」交出完整的文件或图片，两者不混用，用不了就不出现、不置灰。选中什么就是什么：复制与摘录只取高亮的部分（公式取完整的），页面内容还原成文字只经 `lib/markdown/rendered-prose.ts`，各处不自己拼。摘录不截断，超过 `electron/shared/quote-limits.ts` 的上限就不收，后端发送时最终裁决。

## 工具 UI 渲染边界

`ToolObservation.display_data` 是后端工具结果到前端 renderer 的展示契约，不新增服务；字段形状与各工具 `kind` 的清单以 `apps/backend/app/core/tool/tool_ui_display_contract.md` 为准。它只服务 UI 与重连恢复，不是执行事实源，也不等于模型可见的 `content`。展示数据由已有执行事实纯投影，不额外 IO；成功观察可没有展示数据，有非空展示数据时必须带稳定 `kind`。失败只显示状态标志，取消显示取消原因；已收集的结构化部分结果可以保留，但不得解读为成功。

- 工具准入与执行仍由后端参数模型、权限和 handler 裁决。`ToolDefinition.placement` 唯一声明它的调用在回复里放在哪（过程、正文、末尾或不显示，见 `core/tool/tool_placement.py`），必填；正文判定与编排都读它，历史也按当前声明排。前端工具目录按工具名与调用参数声明展示动词、图标和目标；只用于展示的 `intent` 等参数不参与授权、安全策略或执行，需要批准时展示原始业务参数。按工具名查目录可以，按工具名写专用渲染分支不可以。
- 调用行是工具调用的统一入口，详情由 `displayData.kind` 经 `components/conversation/tools/call-view-registry.ts` 路由；无 `kind`、未知 `kind` 或载荷无效时保留通用标题与状态。后台看板中的调用只保留行，详情与操作在看板。前端不从 `args`、`result`、模型正文或工具名反推状态和结果。
- 回复怎么排只由后端定：哪些话是正文归 `core/context/reply_body.py`（交给上级的汇报同一规则），各区段的合并、顺序与出现时机归 `projection/reply_composition.py`，连同复制回复的范围随消息的 `composition` 下发，实时与冷重建共用。内容按 Agent 输出顺序，末尾区段固定，下一步建议永远最后。前端 `lib/assistant/turn/turn-layout.ts` 照清单画，只叠加「正在做什么」与开合，渲染与估高共用，不判断、不重排。
- **卡片**（`show_widget` / `edit_widget`）是模型写的 HTML：宿主先离屏试画（`electron/main/widgets/`），画得出来才进正文，失败原因与真实像素截图都交给模型自己核对；每一版记在结果行 `facts.widget`，修改从模型可见的最近一版接着改。两处画用同一个隔离框、配置与主题（`lib/widget/`），框的来源为空、不能发请求，`generative-frame` 只在那里接入；卡片只能把话填进输入框、请求打开链接，且只在用户真的操作过之后——由先于卡片运行的守卫（`widget-guard.ts`）认定，不看焦点。设计规范由该包导出成内置 Skill `cosir-widgets`，改 `apps/desktop/scripts/export-widget-guidance.mjs` 后重新导出。
- `ToolObservation.status` 是执行结局；Transport part 的 `pending`、`running`、`completed`、`failed`、`cancelled` 是展示生命周期。等待用户操作读取显式 `awaitingUser`，后台读取后台记录，不能从 `pending` 猜。`ToolObservation.waiting` 是互斥的工作流控制事实：等用户决定、后台工作或等消息；它不属于 `display_data`。后台工作属于 Session，Run 不因它保持运行；需挂起时由 workflow 的 `prepare_input` 在观察结果落定后裁决。
- 模型阶段活动与推理正文分离：Transport 只投影瞬时 `modelActivity`，不传推理原文。工具失败原因只给模型，Run 错误由单独通道展示；前端不得显示堆栈、原始异常、原始 prompt、凭据或大段模型正文。执行结果与状态分离，文件变更卡是逐次操作记录，不代表工作区净差异。工具图片经附件与模型观察链路处理，展示图片只引用已保存的资源。

## 后端架构

### 职责与事务

- `api` 和 `assistant_transport/api.py` 管入口 schema、依赖与 HTTP 错误映射；`service` 管领域规则及用例编排；`storage/CRUD` 管数据库读写；`core` 管 Agent、Session 调度、workflow、模型和工具运行。API 与 Runtime 不绕过装配和 service 自行编排业务 CRUD。Assistant Transport 只编排用户命令、订阅与展示投影，不拥有 Run 调度或从展示状态反推业务事实。
- CRUD 不承担领域状态迁移或事件语义。独立调用可完成自己的事务；传入外部 `db` 时加入调用方事务且不自行提交。跨表操作、状态迁移及提交后发布由用例层负责；Run 状态事件只在数据库条件更新成功后发布，重复迁移不重复发布。workflow 节点只产生普通 conversation event，由统一消费边界投影，不直接发布 Run 状态事实。
- Session actor 与 runtime space 是进程内协调层：同一 Session 的推进、恢复、撤回在 Session 闸门内串行；工作区结构操作仲裁 fork、删除等冲突。锁、登记表和工作副本不跨后端重启。删除 Session 先在锁外停下派生子树 actor，再在 workspace 闸门内事务删除；明确删除失败时恢复 actor，请求被取消不盲目恢复。委派子 Agent 随派生方删除；侧栏子会话默认改挂上级，只有用户选择一起删除才纳入侧栏后代。提交后回收 Session 资源。重启恢复由 `RecoverService.recover_after_restart` 统一编排。
- `RunDriver` 在事件循环上驱动 workflow；同步领域服务与 CRUD 在工作线程执行，事件循环不做阻塞 IO。workflow 节点无真正等待时保持同步；一批工具由 `tools_node` 顺序执行，工具自己的时限与取消由 handler 负责。

### 模型、工具与上下文

- 工具参数模型是本地校验入口；模型 schema 从参数模型导出，并按协议能力收窄。`ToolDefinition.strict` 是逐工具声明，执行仍由本地校验裁决。一次请求的基础工具、延迟工具准入与禁用集合由 `RequestTools` 收敛；内置延迟工具固化在 Session 工具面，外部 MCP 工具经端口进入合并目录，已加载定义只从上下文推导。工具执行入口不依赖前端展示字段。
- 延迟工具的加载事实只从上下文推导，随分叉、重启和恢复延续，撤回相关回合即卸载；加载不改基础工具前缀。OpenAI 协议通过检索结果交付定义，Anthropic 协议还需预声明内置延迟工具、在加载结果后追加外部定义，协议差异只归 `core/llm_provider/anthropic/anthropic_messages.py`。
- 模型 schema 的封闭对象、必填与可空规则由 `core/tool/schemas/model_tool_schema.py` 导出；strict 的跨协议限制以该模块和 `apps/backend/tests/test_strict_tool_contract.py` 为准，不在架构文档手抄额度。更改 strict 工具集合或参数后，仍需真实模型验证服务端兼容性。
- 模型配置事实源是系统级 `.cosir/config/models.json`，由 `ModelConfigService` 读写；连接协议决定 `ChatModel` 实现；workflow 消费归一化流帧和响应，各协议原生流事件与回放载荷的解释归 `core/llm_provider/`。共享规范消息沿用 OpenAI 请求消息格式，回放状态只发回产生它的协议与连接（`core/llm_provider/canonical_message.py`）。发给模型的历史保持追加语义：固定系统提示词与工具面、配置变化通知和分叉复制的既有行不得随意改写。联网失败归类集中在 `common/network_failure.py`。
- 给模型的消息标签统一由 `core/workflow/message_queue/message_bodies/rendering.py` 转义；网站和 MCP 服务器的文字统一经 `core/tool/results/external_content.py` 包装为带来源的 `untrusted` 内容，不能当作用户指令。工作区文件与终端输出不归此类外部内容。
- `RuntimeMessageContextManager` 是 Session 上下文工作副本与 SDK 消息持久化的运行时入口，持久事实归 context 表。`SessionActor` 通过 mailbox 投递，`prepare_input` 将外部队列确认与 context 写入同一事务，提交后经 `EventSink` 投影消费事件；节点不持 Session 闸门。上下文消息身份、Run 归属与顺序由 `ContextEntry` 承载，展示绑定和工具展示事实不进入模型请求。`tool_call_id` 在 Session 内唯一，冲突重命名由上下文入口统一处理，全部下游按同一 id 寻址。诊断使用本地结构化日志和上下文观测页，不接入外部 tracing。

## 代码目录边界

本节描述代码归属与依赖方向；具体算法、字段和生命周期细节以所属模块的 docstring 为准。以下路径均相对仓库根目录。

- `apps/terminal-worker/src/`：Rust Terminal Worker，终端命令与交互 shell 进程的启动、隔离和清理执行端。`worker/` 统一驱动与结局裁决，`session/` 承载 PTY、屏幕模型和 shell 集成，`exec/` 承载非交互命令，`process/` 管进程归属与退出观察，`sandbox/` 管操作系统强制隔离，`protocol/` 管与后端的通信帧。平台差异按能力分目录、按平台分文件，不散进业务分支。
- `apps/desktop/electron/`：Electron 宿主。`main/` 拥有窗口、托盘、退出、宿主 IPC 与日志；其中 `backend/` 管后端进程生命周期，`host-link/` 接收后端请求，`client-tools/` 按契约执行客户端工具，`browser/` 管内置浏览器，`widgets/` 试画卡片，`files/` 管宿主文件能力。`preload/` 暴露受限桥接，`shared/` 放宿主与渲染进程共用契约，`resources/` 放宿主资源。
- `apps/desktop/src/`、`apps/desktop/components/`、`apps/desktop/styles/`：分别承载 React 入口与根组件、页面与展示组件、全局样式。`apps/desktop/hooks/` 放通用 React hooks；`apps/desktop/lib/` 按领域承载后端/宿主客户端、界面状态与纯规则，不承担页面渲染。渲染进程不启动后端、不直接执行 Agent 工具。
- `apps/backend/app/api/`：普通 HTTP/WebSocket 入口、请求与响应 schema、中间件及错误映射；Assistant Transport 的专用入口归其自身目录，不在两处重复编排。
- `apps/backend/app/assistant_transport/`：面向对话界面的传输与状态投影。`api.py` 是入口，`request/` 定义命令输入，`service/` 编排用户命令、订阅与会话展示状态，`projection/` 把执行事实投影或冷重建、并编排回复，`state/` 定义 wire 状态与快照工作副本，`stream/` 管 SSE 与订阅。该层不拥有 Run 调度规则，不从展示状态反推业务事实。
- `apps/backend/app/service/`：按能力组织的用例编排。`session/` 与 `workspace/` 管会话和工作区，`conversation/` 管上下文跨行操作、工具决定与回合撤回，`attachment/` 管附件存储与图片规范化，`file_browser/` 管用户文件浏览，`configuration/` 管指令、Skill、MCP、环境与配置提议，`model_config/` 管模型连接配置与探测，`terminal/` 管用户终端入口。`recover_service.py` 统一编排后端重启恢复，`depends.py` 装配和提供进程级服务依赖。
- `apps/backend/app/models/`：跨层共用的数据契约、记录值对象、枚举与领域异常，一律从子模块导入；数据库 ORM 归 `storage/model/`。Session 类型及其能力规则归 `models/session/session_kind.py`，派生方式与深度规则归 `core/orchestration/derivation.py`，不能在调用方另造一套判断。
- `apps/backend/app/storage/`：SQLite engine、ORM、CRUD 与事务边界；不持有运行中的 actor、终端或订阅。`apps/backend/app/session_runtime/` 持有 Session 运行时资源空间、actor 生命周期和 Session/workspace 操作闸门；持久化记录仍由 storage 拥有。
- `apps/backend/app/core/agents/`、`apps/backend/app/core/llm_provider/`：分别承载 Agent 定义、注册与运行配置，以及模型协议接入、消息转换和模型失败归类。
- `apps/backend/app/core/context/`：模型上下文、系统提示词和模型可见消息规则。`prompt_sources/` 统一配置来源的投影、指纹与变更说明，`turn_visibility.py` 统一回合的可见输入与回复判定；首次构造、运行期通知和冷重建复用所属规则。
- `apps/backend/app/core/workflow/`：Run 执行流程。`message_queue/` 管 inbox 消息语义、队列与待处理消息选择，`execution_state/` 管执行状态、RuntimeContext 与投递 mailbox，`nodes/` 执行各步，`cancel/` 管取消，`notices/` 管通知，`user_decision/` 管等用户决定的调用（作答、批准后执行、作废），`branch/` 管随本次驱动收尾的模型支线。Session 调度者与执行登记分别归 `core/session_actor.py`、`core/session_execution.py`，推进规则归 `workflow/dispatch_policy.py`。
- `apps/backend/app/core/orchestration/`：多 Agent 派生关系上的规则，包括派生、停止、未了结工作、汇报与收回；actor 和 service 按生命周期时机调用，不在各入口复制编排规则。
- `apps/backend/app/core/tool/`：工具契约、注册表、参数校验、结果、执行管线和不依赖本机执行环境的工具。`handler/` 放通用工具，`multi_agent/` 管委派与工具面规则，`session_management/` 管跨会话操作。后台命令和文件变更等外部能力经此层端口接入；`placeholder_settlement.py` 统一 Run 之外的占位结算。
- `apps/backend/app/core/permission/`：受保护路径与设备文件等访问规则；宿主平台事实归 `common/host_platform/`，路径身份归 `common/path/`，实际终端隔离由 Rust Worker 执行。
- `apps/backend/app/core/events/`：只定义执行事件及输出端口。`core` 不依赖 `assistant_transport`，经 `EventSink` 把事实交给传输层投影，实现由应用生命周期装配。
- `apps/backend/app/tools/`：本机工具实现与装配。工具按谁执行分三处：`tool_handler/` 由后端执行（参数模型在 `tool_models/`），`client_tools/` 由用户设备上的客户端执行（链路、基类与浏览器、卡片各族工具同在，`browser/runtime/` 管标签上下文与回收），`mcp/` 由外部 MCP 服务执行（客户端、连接池、授权与外部工具目录）。`display/` 是展示事实投影；`file_system/` 拥有文件访问、读写知识与写入规则，`shell/` 拥有 shell 定位与命令环境，`tool_registration.py` 装配工具。MCP 配置事实仍归 `service/configuration/mcp/`。
- `apps/backend/app/tools/terminal_runtime/`：Terminal Worker 客户端与终端运行事实；`session/` 管交互终端，`command/` 管 Agent 命令，`observation/` 是共用读取底座，`permissions/` 构造执行策略。前台等待、转后台、命令结论与回投归 `tools/tool_handler/terminal/`；终端运行底座不依赖工具入口。core 经 `core/tool/background_commands.py` 访问后台命令能力，不直接导入实现。
- 本机工具与内核的依赖方向是 `app.tools → app.core`，禁止 `app.core → app.tools`（`apps/backend/tests/test_core_import_boundary.py` 守卫）。工具层新增对 service、workflow 内部、数据库或进程内单例的直接依赖，须在方案中说明，不能绕过已有契约。
- `apps/backend/app/common/`：跨领域基础能力。`config/` 放进程配置、常量与日志管线；`host_platform/` 放操作系统事实与平台实现；`path/` 放系统/工作区数据布局、共享 Skill 路径与文件身份。文件签名、原子写入等基础操作也在此层；业务状态、权限决策和用例编排不下沉到这里。
- `apps/backend/app/builtin_skills/`：随应用发布的内置 Skill 资源，其加载、目录合并与配置规则复用 Skill 配置链路，不另建运行入口。
- `apps/backend/app/app.py`、`apps/backend/app/lifespan.py`：分别负责 FastAPI 应用装配与后端启动/关闭编排；`bootstate.py` 写启动状态，`parent_watch.py` 监听宿主存活，`server_stopping.py` 通告服务关闭。领域模块不反向依赖应用装配入口。

## 注释与 docstring 约定

**必须使用中文。** 主线任务执行用户指令；发现任务之外的注释或 docstring 漂移，先向用户说明，不擅自扩大修改范围。

注释与 docstring 的首要作用，是为没有会话记忆的后续 Agent 保存设计依据，防止改错、改偏或偏离设计。不能只让它读懂当前代码，还要让它知道**为什么这样设计、哪些不变量必须守住、改动时必须同时核对哪些边界**。

优先记录不明显的设计决策、上下游链路契约、事实所有权、复杂逻辑的取舍，以及非显而易见的约束与副作用。约束要写清原因与被破坏的后果，并指向实际拥有规则的源码；不复制易漂移的实现清单，也不把过时实现写成永久禁令。

- **记不明显的，不记明显的。** 简单代码逻辑（一眼看懂的赋值、循环、返回）与函数名已自解释的简单职责，不必为「凑完整」而写；复杂逻辑（为何分这几步、算法或方案取舍）可以且应当说明。
- **决策与链路契约优先于逻辑复述。** 比「做了什么」更重要的是「为什么这么做、与上下游怎么衔接、踩过什么坑」。例如为何必须在某操作前判定集合、某状态事实源在别处、重复发起会造成什么副作用。
- **避免膨胀，保持精炼。** 没有不明显信息时，短句或省略都好过套话；不堆砌字段清单、参数逐一翻译或显而易见的描述。
- 公共模块、类、函数覆盖以下维度中**适用且不显然**的部分：负责什么与不负责什么、输入/输出语义、持久化/进程/线程/网络/全局状态副作用、可能抛出的异常及调用方处理、生命周期的初始化/关闭/取消/重试/恢复、边界转换规则。

本次任务涉及的注释或 docstring 必须与代码事实对齐；任务之外的漂移按上面的范围约定处理。仅复述明显逻辑、没有记忆价值的注释应删减，不为完整形式保留。

## 待办（TODO）

项目待办、已知缺口及阶段性完成状态统一维护在根目录 [TODO.md](TODO.md)，涉及相关能力的调查与规划时请查阅。
