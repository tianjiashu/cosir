# 交互终端契约

终端归 Session 所有：会话由用户在终端面板创建，或由 `terminal_write` 在没有空闲终端时为填入新开（两者都是用户终端，只由用户关闭）；Agent 只能列出、读取、停止自己的命令，以及把一行命令填进空提示符（不执行，回车只能由用户按）。「终端」在读取与停止时同时指用户的交互会话（id 形如 `term_…`）与 Agent 自己仍在运行的 `execute_terminal` 命令（id 是那次调用的 `tool_call_id`）。本文只记稳定契约与职责边界，具体参数以代码为准。会话、运行中命令、填入准入与等待都是进程内协调状态，不持久化、不跨后端重启。

## Agent 工具（4 个）

- `terminal_list()`：纯文本，一行一个终端：先是用户会话（当前状态与最近命令结果，状态措辞与 read / write header 同源；活跃在前、随后是最近结束的会话），再是 Agent 自己运行中的命令。`terminal_list` / `terminal_read` / `terminal_stop` 开放给所有 Agent（子 Agent 也能读、停自己的命令）；`terminal_write` 只给侧栏会话。
- `terminal_read(terminal_id, start_line, limit, tail, pattern, wait)`：按绝对行号读取；默认尾部 40 行，`limit ≤ 400`。`pattern`（RE2 正则，不支持环视与反向引用，`\w` 只含 ASCII、中文用 `\p{Han}`，不与 `tail` 同用）把读取变成搜索：从 `start_line`（缺省最早保留行）扫到末行，只返回命中行，`limit` 限制命中数，超出时提示续搜的 `start_line`；搜索总按逻辑行。无变化、无等待且涉及可变区的重复读取只返回一行提示。
- `terminal_stop(terminal_id)`：停止 Agent 自己仍在运行的命令（连同它启动的进程），结束原因与结论仍以 `<background_result>` 回投；用户打开的终端不能停。前台命令与后台命令都走这条（`command_results.request_cancel`）。
- `terminal_write(terminal_id?, command)`：把**一行**命令填进用户终端的提示符，**不执行、不等待用户回车**；参数模型与 worker 两侧都拒绝空串、回车与控制字符。指定 `terminal_id` 时只有它 shell 集成就绪、停在提示符、且这个提示符出现后还没有任何输入时才允许（见「Agent 填入」）；不指定时用最近新建的空闲终端，没有就在工作区根用带集成的 shell（默认 shell 没有集成时换一个已安装的）新开一个、等第一个提示符（`PREFILL_PROMPT_TIMEOUT_SECONDS`，超时保留终端并报错）再填。用户的命令刚结束、提示符正在画（`settling_to_prompt`）的终端先等它最多 `PREFILL_PASTE_GRACE_SECONDS`：指定 `terminal_id` 时不因这段间隔被拒，不指定时不为它另开终端。同一 Session 已有一条用户还没碰过的填入时拒绝（用户按任意键——编辑、清空、移动光标——即接手，之后可以再填）。返回填入后的尾部观察（新开时首行说明）；用户是否按回车、之后发生了什么，由 `terminal_read` 观察。

## Agent 填入

- 只把一行文本写进 PTY，绝不发送回车：命令仍在提示符上，由用户核对后自己按 Enter。同一提示符至多填一次，这替代了旧的 `operation_id` 幂等缓存。
- 准入只读 shell 集成给出的既有事实，任一不满足即 `TERMINAL_PREFILL_REJECTED`（advice：把命令写进回复，或等用户清掉提示符后再试）：
  - 没有 shell 集成：看不到提示符，无法确认行里是否为空；
  - 有命令在执行，或尚未回到提示符（`phase != editing`）：填入会落进正在运行的程序；
  - 行编辑器没开粘贴模式（屏幕帧的 `bracketed_paste`）：填入只能以按键送达，用户若把可打印字符绑成执行就会在没人按回车时运行。zsh 的提示符标记早于 ZLE 就绪，所以 `terminal_write` 新开终端时等到粘贴模式开启（提示符出现后最多再等 `PREFILL_PASTE_GRACE_SECONDS`）；不开粘贴模式的 shell（macOS 自带的 bash 3.2、用户关掉了它）不接受填入；
  - `prompt_input` 不为空：这个提示符出现之后，用户已经敲过字（或已经填过一次），再填会拼进已有内容。
- `prompt_input`（`agent` / `user` / 空）在 Agent 填入被接受时记为 `agent`、用户原始输入被接受时记为 `user`，在 `shell_prompt` 事件到达时复位：用户在命令运行时敲了还没回车的字（仍在 tty 里，会被行编辑器读进新的一行）就复位成 `user`，否则为空（按字节近似：回车、换行、Ctrl-C、Ctrl-U 清零，退格减一，全屏程序期间的按键不计）；它是「这一行是否还空着、被谁写过」的唯一事实，与屏幕内容无关。停在提示符且为 `agent` 即 `prefill_pending`（投影进 snapshot 的 `prefillPending`）：填入后与用户第一下按键时各重投影一次。
- 填入成功后发布 `input_mark{by:"agent"}`（终端里的 Agent 输入色条），不改变输入权：用户随后按键照常送达。
- 非交互的多行脚本走 `execute_terminal`；多步操作用户可先写脚本文件，再让 Agent 填运行它的一行命令。

## 逻辑行缓冲（`line_buffer.py`）

worker 交出物理行：滚出的行走 `history{lines}`（软换行行不带 `\n`；按字节预算分片，总在随后的 `screen` 之前），当前屏幕走 `screen{screen}`（`lines` 带 `wrapped`）。屏幕帧按时间合并，至多每 50 ms 一帧，shell 标记与 resize 处立即发、输出停了由控制循环补发（逐块整屏重发会让开销按输出块数 × 屏幕大小增长）；前端终端画面用逐块照发的原始 `output`，不受影响。每格最多投影 4 个组合符号，帧上限 16 MiB 由最大屏幕推出、两侧同值。Python 按 `\n` 封口成逻辑行，行号 1 基、单调、永不复用；未封口段与屏幕顶部续接。可变区 = 当前屏幕按 `wrapped` 合并的逻辑行，从 `live_from_line` 起编号，重绘 / `clear` 只影响可变区。超过 10 000 行或 2 MiB 字符淘汰最旧行并推进 `first_available_line`。备用屏幕（全屏程序）不进入逻辑行编号：进入时冻结主屏可变区（行号与光标保持进入前的值），屏幕物理行另存为屏幕视图，退出后 worker 重发主屏、可变区照常重建；否则全屏重绘会让同一行号先后指向不同内容。

## 观察文本（`render.py`）

头部一两行：会话、shell、状态、正在执行的命令、集成状态、cwd、用户是否在打字（用户启动的命令标 `started by user`）；`result:` 行给填入摘要、等待结束原因、最近命令的退出码与 `output lines a-b`；范围行给 `lines a-b of first-last (live from L) · cursor line C · user typed lines x-y`。正文为 `行号│文本`。条件等待返回的新增行超预算保留头 20 + 尾 60 并标出 `--- omitted lines a-b ---`；尾部读取从前裁，按 start_line 读取从后截并提示续读行号。总量受这次调用的正文上限（`output_budget_chars`，同批调用均分）约束；`terminal_list` 返回的一行摘要由同一份状态措辞投影。全屏程序期间 read 给屏幕视图：整屏以 `s<行>│文本` 返回，屏幕行号与逻辑行号分属两套编号；带 start_line 的 read 仍读冻结的主屏逻辑行；`match` 等待扫描整屏，命中记 `matched_screen_row`；用户在全屏程序里的输入只标「有输入」，不标行号。

## Shell 集成与命令区间（`observation/terminal_observation.py`）

命令只由集成事件创建。worker 保证语义事件前的输出与屏幕快照先到，因此 `command_started` 时光标所在逻辑行为输出起点；`command_returned` 时光标在行首取上一行为终点，否则取光标行；PowerShell / pwsh 在下一次读取输入时才报告返回，终点恒为光标行 − 1。zsh、bash、PowerShell、pwsh 有集成；cmd、fish 与其他可执行文件降级；会话的 `shell_kind` 一律取可执行文件名（`/opt/homebrew/bin/bash` 即 `bash`，集成照常可用）。

## 运行中的命令（`running_command.py` / `running_command_registry.py`）

一条 `execute_terminal` 命令在运行期间被建模成可观察的终端：`CommandOutput` 把整理后的完成行与当前未完成行喂给它，行缓冲 / 等待 / 渲染复用会话的底座（`observed_terminal.py`）。命令在 `execute_terminal` 启动前按 `(session_id, tool_call_id)` 登记，结束即移除（结论仍由 `command_results` 回投）；开始与结束沿用 shell 集成同一套事件词表（`ready`、`command_started`、`command_returned` / `end_command` / `end_tracking`）。读取的表头写 `command <id>`，用户会话写 `session <id>`。停止不经这里：`terminal_stop` 经 `command_results.request_cancel` 让作业撤销回调结束命令进程。

## 条件等待（`wait.py`）

`wait{until: command_returned|output_quiet|match|elapsed, pattern, quiet_ms, timeout_ms}`。判定在会话锁内由 worker 事件 `notify_all` 唤醒；`WAIT_CANCEL_CHECK_SECONDS` 时间片只复查取消（Session 停止或用户取消这次调用），不轮询条件。结束原因：条件名（`matched` 带 `matched_line`）、`timeout`、`elapsed`、`cancelled`、`session_ended` / `command_ended`（来源结束时条件仍不成立；来源结束那一刻已成立的条件优先）。`command_returned` 只认确知结束的命令：shell 报告返回、提示符回来或又开了新命令、Agent 的命令被停止或超时；会话结束、集成不可用或 worker 失联时只是跟丢了命令（状态 `tracking_ended`），不算返回；read 的 `command_returned` 在无执行中命令时返回 `idle`。无集成时 `command_returned` 在参数边界报 `TERMINAL_INTEGRATION_REQUIRED`。

等待只在前台、在工具线程里持会话锁进行，不登记后台结果，总超时上限 30s（`WAIT_MAX_TIMEOUT_MS`）：交互终端只服务短交互，长构建与测试交给 `execute_terminal` 的后台执行。后端关闭时 lifespan 先停 actor（进行中的等待随 Run 取消以 `cancelled` 返回），再关闭终端服务（仍在等的以 `session_ended` 返回）。`match` 从光标行开始扫描（全屏程序扫描整屏）。

## service 与线程边界（`session_service.py` / `session_runtime.py`）

- service 拥有会话集合、Session 归属、容量与终态历史（每 Session 最多 10 个已结束会话）；runtime 持单会话锁、观察、填入准入、等待与唯一终态迁移。
- worker 读线程只做内存更新；终态收尾（`worker.close`）在独立线程。worker 握手不持会话锁（启动期间快照投影、订阅不被阻塞），握手与关闭由每会话启动互斥串行化；`starting` 期间用户输入与 resize 照常入队、握手后按序补发，Agent 填入只在 `running` 且集成 ready 后接受。用户输入先入队，成功后才记录按键时间、来源与标注。会话变化经装配时注入的回调交给应用层重投影 snapshot，由单线程副作用执行器在锁外串行执行；运行时不导入应用层（`test_terminal_runtime_import_boundary.py` 守卫）。
- 会话列表 snapshot 条目：`TerminalSessionService.session_runtimes` 顺序（活跃在前按创建时间、已结束最多 10 个）下各会话的 `snapshot()`，由 `assistant_transport` 的 `to_terminal_session` 映射成 camelCase。

## 交互通道（`stream.py`，`api/terminal_stream_api.py`，`terminal-v2`）

每会话一条 WS。订阅绑定事件循环与 `asyncio.Queue`，发布经 `loop.call_soon_threadsafe`；背压按帧数与字节数计量，溢出投递一次 `subscriber_overflow`，WS 转为 `resync_required` 并以 1013 关闭；事件循环已关闭时在订阅边界吞掉并记日志。

- 客户端帧：`attach{after_seq}`（首帧）、`input{data_base64}`（用户原始按键，≤ 64 KiB；客户端把大段输入切成多帧按序发送，一次粘贴总量上限 256 KiB，超过整段拒绝而不截断）、`resize{rows 2..500, cols 10..1000}`。
- 服务端帧（带 `protocol`、`terminal_session_id`，身份只由 `stream_identity` 产生；一个会话一生只有一个输出窗口、不跨重启，所以没有窗口代次）：`attached{rows, columns, status, first_available_seq, next_seq}`、`output{seq, data_base64}`、`geometry{rows, columns}`、`input_mark{by:"agent"}`（只在 Agent 填入时出现）、`input_rejected{reason: session_ended|backpressure}`、`exit{}`（只标记流结束）、`resync_required`、`protocol_error{code, message}`（`code` 与 HTTP 错误体同源：领域错误的稳定码，控制帧非法为 `TERMINAL_STREAM_PROTOCOL_ERROR`；客户端按 `code` 分支，`message` 只供排查）。
- 终态与退出码只经 snapshot `terminal.sessions` 投影，WS 不重复推送（两条通道无顺序保证，双推会合并出过期值）。
- 连接时按 Session 归属取到会话 runtime，之后对它的调用（输入、resize、订阅）一律经 `asyncio.to_thread`：它们要拿会话锁，而工具线程在同一把锁里执行 Agent 给的正则，事件循环不能碰这把锁。断开只移除订阅，不关闭会话、不取消 Run。
- 终端查询（设备属性、状态与光标位置、模式查询等）只由 worker 应答：有没有面板都要有人答，前端 xterm 在解析器处吞掉这些查询、不应答，否则程序收到两份应答，多余的一份还会被当成用户输入。

## Worker 协议

用户命令进程只由 Terminal Worker 启动与清理：本文的交互会话，以及 `execute_terminal` 的一次性命令（`terminal_runtime/command/local_backend.py`）。4 字节大端长度 + JSON。首帧定模式、之后不换：`start_session{shell, shell_kind, cwd, integration}` 或 `start_exec{program, args, raw_args, cwd, policy}`（管道、无 stdin、无 PTY；`policy` 是这条命令的沙箱策略，见 `permissions/`；先握手再启动）。握手带 `mode`，只有会话模式带 `pty_kind` 与尺寸，客户端按模式校验。`exit{reason, exit_code?, signal?, message?}` 是握手之后唯一的终态事件，每条结束路径恰好一次（只有 worker 的 stdout 已断开时发不出）：`reason` 为 `exited`（命令或 shell 自己结束，带退出码或信号）、`stopped`（后端要求停止且先于命令自己结束生效）、`heartbeat_timeout`、`start_failed`（执行模式命令没能启动）或 `failed`（worker 自身故障）；停止请求与子进程退出谁先到只由 worker 的 `LifecycleArbiter` 裁决，后端不按自己的标志推断。`error` 帧从不代表终态，只是非致命拒绝或诊断（如 `cleanup_failed`）。worker 没发 `exit` 就断开时，后端读线程补发 `disconnected`。`output{data_base64}` 在后端读线程解码并校验一次（非空、≤ 16 KiB），消费方拿到字节；不合法与其他协议违约一样按断开收敛。`shutdown` 要求结束；后端关闭 stdin 等同 `shutdown`，15 秒收不到心跳时 worker 自行停止（`heartbeat_timeout`）。worker 由后端以独立会话拉起（POSIX），宿主强杀后端整组时不被波及，读到 stdin EOF 后自行清理再退出。

进程清理只在 worker 一处（`containment.rs`）：会话模式的归属是与 shell 同一个会话（shell 先退出时控制终端已被内核摘掉，会话号仍在，所以照样找得到它留下的进程），执行模式是命令的进程组，Windows 两种都挂 Job Object。顺序 HUP →（0.5 秒）→ TERM →（满 1 秒）→ KILL，每种信号只发一次，收尾里跑的命令不会被下一轮信号打断；没有残留立即返回。归属按首进程 PID（即组号、会话号）认成员：POSIX 上首进程退出后只被观察（`waitid(WNOWAIT)`）、清理之后才回收，清理期间 PID 不会被复用。会话模式在会话结束（关闭、shell 自己退出、后端断开）时清理，会话里一条命令结束不清理；执行模式在命令结束、超时或取消时清理。主动 `setsid` 脱离会话的进程不在范围内。

会话模式的输入只有两种：`write{input: prefill{text}}`（Agent 填入，只写不执行）与 `write{input: raw{data_base64}}`（用户原始按键，含回车、控制键与 Ctrl-C 等字节）；另有 `resize{rows, cols}`。三者走同一有序输入队列（与 worker 的写线程顺序一致）。`prefill` 在 worker 侧再次拒绝空串与控制字符，一律用 `ESC[200~`/`ESC[201~` 包裹成粘贴送达（shell 把整段当一次粘贴插入、不触发按键绑定）；写入时模式位（读线程已解析到的输出）显示粘贴模式已关就不写，报非致命 `error{prefill_rejected}`，Python 撤掉这一行「Agent 填过」的记账（只在准入之后、写入之前用户按了回车时出现）。`raw` 原样写入。内容校验失败为非致命 `error{input_rejected|resize_rejected}`。写入 PTY 只经 worker 的专用写线程（有界队列）：前台程序不读输入时 PTY 只缓冲约 1 KB，控制循环与读线程都不能阻塞在写上；队列满时这一次写入被丢弃并报非致命 `error{input_backpressure}`，后端转成 `input_rejected{reason: backpressure}` 推给面板。

## 验证入口

- `test_terminal_line_buffer.py`：行号、软换行、可变区、淘汰、备用屏幕、clear、命令区间、渲染预算。
- `test_terminal_session_service.py`：条件等待（事件唤醒、取消、超时）、Agent 填入准入、snapshot 投影、容量。
- `test_terminal_stream.py`：asyncio 桥接、背压、WS v2 帧。
- `test_terminal_session_tools.py`：工具面（list / read / write）、参数边界、展示数据、错误短提示。
- `test_terminal_shell_integration.py` / `test_terminal_worker_integration.py`：真实 worker（zsh、/bin/bash 3.2、Homebrew bash 5.x；Windows 上 PowerShell / pwsh），含填入不执行、shell 自己退出与后端被强杀后的清理。
- `test_local_backend_process_cleanup.py`：执行模式的残留清理、超时温和终止、信号退出码、后端被强杀。
- Rust：`containment` / `exec` 单测与 `apps/terminal-worker/tests/exec_mode.rs`（经 stdio 帧驱动真实二进制）。
