---
name: log-triage
description: |
  Use when investigating or root-causing problems in the local coding-agent desktop project:
  bugs, exceptions, crashes, hangs, stuck runs, missing UI updates, tool failures,
  unexpected Agent behavior, or requests to "看日志排查", "看本地日志文件", "不启动服务直连数据库",
  "查 session/run/runs/session_contexts", "trace 在哪",
  "app.sqlite3", "frontend.log", "backend.bootstate.json", "Agent 回放", or "复现问题".
allowed-tools: Read,Write,Bash
---

# log-triage — 日志驱动问题排查

本技能用于对本项目（`coding-agent` 本地桌面 coding-agent）进行**证据驱动的问题排查**。
核心理念：**先查固定日志文件和本地业务数据库，再谈猜想；证据不足就补日志并复现，优先自己复现**。

---

## 0. 两类标识别混用（最先读，最容易误判）

排查入口是一个 id。本项目并存**两类**标识，形态相近但来源与查询通道完全不同：

| 标识 | 是什么 | 产生点 | 落盘/可见位置 | 查询通道 |
|------|--------|--------|----------------|----------|
| **链路 trace_id**（32 位小写 hex） | 唯一能**跨前端与后端日志**串起一条请求的键 | 前端 `apps/desktop/lib/logging/trace-id.ts:newTraceId()`（`crypto.getRandomValues` 128-bit）；后端缺失时由请求日志中间件 `_new_trace_id()`（`uuid4().hex`）补生成 | 后端固定 JSONL 文件日志 `backend-*.log` 的 `trace_id`；前端 `frontend-*.log` 的 `trace_id` | `query_logs.py trace <ID>` |
| **run_id / session_id**（整数） | 业务事实主键：一次 Agent 执行 = 一个 run，run 属于一个会话 | `runs.id` / `sessions.id` | `<数据根>/.cosir/storage/app.sqlite3` | `query_app_db.py` |

**链路 trace_id 的前后端同源链路（照此反查）**：
`frontendLog(..., { traceId })` 把同一 id 写进前端日志 → `lib/http/client.ts:requestRaw` 以
`X-Trace-Id` 头发出 → 后端请求日志中间件（`api/middleware/api_logging.py`，由
`install_request_logging` 安装）从 `x-trace-id` 读头并 `merge_log_context(trace_id=...)` →
`LogContextFilter` 自动回填每条 `LogRecord` → 落 `backend-*.log`。因此
**前端日志里的 trace_id 可以直接拿去 `query_logs.py trace` 反查后端全链路**。

**实战要点**：
- 前后端日志中的 32 位 hex 是链路 trace_id，用 `query_logs.py trace` 反查。
- 排查 Agent 行为/状态一律用整数 `session_id` / `run_id` 走 `query_app_db.py`；不要拿它当 trace_id，反之亦然。
- 两条链路可同时存在但数值无关，不要用其中一条去校验另一条。

---

## 1. 证据源与落盘位置（唯一事实清单）

`<repo>` = 仓库根；`<数据根>` = 桌面宿主注入 `CODING_AGENT_DATA_DIR` 的目录
（事实源 `apps/desktop/electron/main/paths.ts::systemDataRoot`）：**Windows 与 macOS 是
用户主目录**（`.cosir` 落在 `%USERPROFILE%\.cosir` / `~/.cosir`），
其余桌面平台是 Electron `userData` ⇒ `~/.config/Cosir`；宿主自身也设置了 `CODING_AGENT_DATA_DIR` 时以它为准。

> ⚠️ **历史布局残留**：Windows 旧的 `%APPDATA%\com.cosir.desktop\.cosir\`、
> macOS 旧的 `~/Library/Application Support/com.cosir.desktop/.cosir/` 可能仍留在磁盘上
> （含一份**早已停止更新**的 `app.sqlite3` 与日志）。它们是布局变更前的产物，**不是**当前数据根；
> 若脚本默认查到的库表仍是 `tasks` / `conversation_runs` / `conversation_task_contexts` /
> `task_messages`（Task→Session 改名前的旧库）或更早的 `conversation_commands` / `delegations` /
> `models` / `providers`，说明命中了残留目录——按 §3「已从 schema 移除」处理，并改用 `--db` /
> `--log-file` 显式指向 `<用户主目录>/.cosir/`。

**所有运行期数据都在 `<数据根>/.cosir/` 下**（日志、业务库、配置、runtime）。

| 源 | 位置 | 形态 | 查询方式 |
|----|------|------|----------|
| 前端日志 | `<数据根>/.cosir/logs/frontend-YYYY-MM-DD.log` | JSONL，字段 ts/level/logger/trace_id/caller/event/msg/data/error/truncated（`logger=coding_agent.frontend`） | 直接 `Read`/grep；trace_id 可反查后端 |
| 桌面宿主日志 | `<数据根>/.cosir/logs/desktop-YYYY-MM-DD.log` | 同字段结构（`logger=coding_agent.desktop`）；后端启停、窗口、退出确认、渲染进程崩溃（`render_process_gone`）等宿主级诊断 | 直接 `Read` |
| 后端控制台原文 | `<数据根>/.cosir/logs/backend-console-YYYY-MM-DD.log` | 同字段结构（`logger=coding_agent.backend_console`、`event=backend_console_output`、`data.stream=stdout\|stderr`）；**`trace_id` 恒为空串**（宿主侧写死），不能用于反查 | 直接 `Read`/grep（启动崩溃第一现场） |
| 后端结构化日志 | `<数据根>/.cosir/logs/backend-YYYY-MM-DD.log` | 固定 JSONL：ts/level/logger/trace_id/caller/event/msg/data/error/truncated | `query_logs.py`（只读扫描，支持 trace/级别/时间窗过滤） |
| 业务库 / Agent 回放 | `<数据根>/.cosir/storage/app.sqlite3` | 见 §3 表清单 | `query_app_db.py`（只读直连，不启动服务） |
| 模型配置 | `<数据根>/.cosir/config/models.json` | JSON，连接与其下模型两层；**含明文 Key** | 只核对 `model_config_id` 对应的连接与模型，不整份输出 |
| 后端启动状态 | `<数据根>/.cosir/runtime/backend.bootstate.json` | JSON（`phase` / 失败原因） | `Read`；宿主据此判定启动失败 |

**数据根怎么定（唯一事实源：`apps/backend/app/utils/path/system_cosir.py`）**：
`DATA_DIR = CODING_AGENT_DATA_DIR`，未设置时 macOS / Windows 回落用户主目录、其他平台启动报错；其余路径**全部**由它派生到 `<DATA_DIR>/.cosir/` 下。

- **经桌面宿主启动（含 `npm run electron:dev`）**：宿主 `spawnBackend` **无条件**注入
  `CODING_AGENT_DATA_DIR`，取值来自 `paths.ts::systemDataRoot`——**Windows / macOS 是用户
  主目录**（`electron/main/backend/supervisor.ts`，**没有 dev/prod 分支**）⇒ 数据根 = `%USERPROFILE%` / `~`，
  日志/库/配置全在 `%USERPROFILE%\.cosir\` / `~/.cosir/` 里。
  **用户报 bug 时通常要看的就是这一份。**
- **绕过桌面宿主直跑后端**（`uv run --project apps/backend python -m app`、pytest）：不注入该变量
  ⇒ macOS / Windows 数据根同样是用户主目录 ⇒ 与桌面应用共用 `~/.cosir/`（`%USERPROFILE%\.cosir\`）。

> ⚠️ `CODING_AGENT_LOG_DIR` / `CODING_AGENT_DATABASE_FILE` / `CODING_AGENT_CHECKPOINT_FILE`
> **均已废弃**，入口只剩 `CODING_AGENT_DATA_DIR`。

**排查前先定位数据根**：两个脚本会自动判定（显式 `CODING_AGENT_DATA_DIR` → 已存在的桌面数据根
→ 仓库根），输出里的 `data root:` 一行说明用的是哪一份；需要指定另一份时用 `--log-file` / `--db`
显式覆盖。

**分片规则**：单文件上限 5MB（`configure_logging(max_bytes=5*1024*1024)`），同日历史分片为
`.1.log` … `.7.log`（`backup_count=7`）。日期切分与大小分片叠加：跨日自动换新日期文件，但
`.1`…`.7` 序号在**当日**内累计，不跨日延续。

**HTTP 日志查询通道已移除**：日志只通过本地固定 JSONL 文件读取，避免为诊断旁路维护第二套 API 和存储事实。

---

## 2. 日志写入契约（决定「你能从日志里查到什么」）

排查前必须知道日志的**能力边界**，否则会在错误的方向上找证据。

**后端怎么写（照抄）**：统一用 `log` 单例，禁止 `print`/`console` 当系统日志。

```python
from app.common.config.logging.logger import log

# 第一个位置参数 = 机器可筛事件名（snake_case 英文）
# extra["msg"] = 给人看的中文消息；业务字段收进 extra["data"]
log.info("file_written", extra={"msg": "已写入文件", "data": {"path": path, "run_id": run_id}})
log.warning("retry", extra={"msg": "第 2 次失败将降级", "data": {"attempt": 2}})
try:
    ...
except Exception:
    log.error("op_failed", extra={"msg": "执行失败", "data": {"retryable": False}}, exc_info=True)
```

字段提取规则（事实来源：`app/models/mapped_log_record.py`）：

- `event` = `record.msg` 的**首个空白分隔 token**，必须匹配 `^[a-z][a-z0-9_]*$`，否则落为 `log_event`（`query_logs.py --event-prefix` 查的就是它）。
- `msg` = `extra["msg"]`（由 `install_msg_relocation` 在 `makeRecord` 阶段重定位到 `display_message`）；缺失时回退为 `event`。
- `data` = `extra["data"]` 与其余未保留 extra 字段**合并**；单字段文本上限 **2000 字符**（`Constant.LogRecord.MAX_LOG_TEXT_LENGTH`），超限追加 `[TRUNCATED:n]` 并把 `truncated` 置 true。**后端日志不做脱敏**——写日志时自己不要放 Key / Token / 完整请求正文。
- `trace_id` 由 `LogContextFilter` 自动回填，**不要手动传**；`session_id`/`run_id` 等业务 id 放 `extra["data"]`。
- 工具都在后端进程内执行，日志直接落同一份 `backend-*.log`；唯一的子进程（Terminal Worker）不自己写日志，
  stderr 由 `tools/terminal_runtime/worker_client.py:_drain_stderr` 逐行回收为 `terminal_worker_stderr`
  事件（限长、去掉控制序列），同样进 `backend-*.log`。

> **异常信息会落盘，但被截断。** `MappedLogRecord._extract_error`
> （`app/models/mapped_log_record.py`）会把 `exc_info` 渲染成
> `error.type` / `error.message` / `error.stack` 三件套，各字段再按单字段 **2000 字符**
> 上限截断并置 `truncated`；跨进程桥接写入的 `error_type` / `error_message` / `stack`
> 属性走同一条渲染路径。
> 因此 `log.exception(..., exc_info=True)` 的**堆栈在固定 JSONL 里可以直接读到**
> （用 `query_logs.py --errors-only` 或 `trace <ID>`），这是排查异常的首选证据。
> 仍要注意两点：① 截断可能丢掉最深帧，需要完整堆栈时本地复现（见阶段 D）；
> ② 关键业务上下文（入参、分支、业务 id）仍应显式写进 `extra["data"]`，不要指望从堆栈反推。

**前端怎么写（照抄）**：统一从 `@/lib/logging/frontend-log` 调，禁止 `console.log` 当系统日志。

```ts
import { frontendLog } from "@/lib/logging/frontend-log";

// 签名 (level, event, msg, { traceId, data, error })；level 仅 DEBUG|INFO|WARNING|ERROR
await frontendLog("ERROR", "http_request_failed", "前端 HTTP 请求失败", {
  traceId,
  data: { path, method: "GET" },
  error,
});
```

- 前端日志与后端日志**同为同一套字段的同构结构**（`logger=coding_agent.frontend`、`caller=desktop.frontend`）；`event` 必须 snake_case，且宿主侧 `log.write`（`electron/main/ipc.ts`）强制 `trace_id` 为 32 位小写 hex，字段集限定为 ts/level/logger/trace_id/caller/event/msg/data/error/truncated。
- `error` 只保留 `type`，message 固定为「客户端请求失败（错误正文已省略）」。
- 落盘经宿主 `window.cosirHost.log.write`；纯浏览器 `vite dev` 没有宿主，只写控制台与内存环形缓冲，**不会落盘**。

---

## 3. 业务库表 → 承载事实 → 典型症状

`<数据根>/.cosir/storage/app.sqlite3`（桌面态位置见 §1）的表结构以 `apps/backend/app/storage/model` 为事实源（`schema` 子命令会从在线库读真实结构）。当前只有**五张表**：

| 表 | 承载事实 | 典型症状 / 排查点 |
|----|----------|-------------------|
| `workspaces` | 工作区身份与根路径 | 路径越界、找不到文件、工作区切换异常 |
| `sessions` | 会话身份、`session_type`（`user` / `user_fork` / `delegated`）、委派关系 `deriver_session_id`（只有委派子会话 `delegated` 写；侧栏挂靠与 fork 来源记在 `extra`）、`derivation_depth`、`current_run_id`、`terminal_permission_mode`（`request_approval` / `full_access`）、`extra`（严格结构：`fork` / `sidebar_parent_session_id` / `started_by` / `deriving_call_id` / `result_unread` / `recalled_through_run_id`）、创建时固化的工具面 `tool_surface` | 会话列表状态不对、委派链路、fork 来源、终端权限口径、工具面不对 |
| `runs` | **Run 生命周期唯一事实源**：`status` / `end_reason` / `error_json` / `final_output` / `agent_id` / `model_config_id`（形如「连接 id/模型名」，模型名直接读它）/ `reasoning_effort` / `extra.status_history`（状态迁移历史，只供观测页读）/ `execution_data`（执行状态：步数、下一节点、工具批次） | 一直转圈、失败原因、模型路由错、挂起不醒 |
| `session_contexts` | **上下文消息**：`message_json`（OpenAI SDK 请求消息）/ `metadata_json`（按角色：user 行的 `kind`、assistant 行的 `model` / `finish_reason` / `usage`（这次请求的用量）/ `context_window`（所用模型的窗口上限）、tool 行的卡片 `status` / `error` / `background`）/ `sequence` / `turn` / `run_id`（继承来的行为空）/ `message_id`（并入时来自队列行 id）/ `include_in_context` / `project_to_transport` | Agent 回放、工具调用与结果、上下文缺口、工具状态不符、撤回、用量与上下文占用 |
| `session_messages` | **外部队列**：还没并入上下文的消息，`kind`（`user_input` / `agent_message` / `system_notice` / `background_result` / `user_decision`）/ `delivery`（`immediate` / `next_run`）/ `payload` / `project_to_transport` | 消息发了没反应、排队不处理、汇报没到、审批决定没生效 |

**模型配置不在库里**：事实源是系统级 `<数据根>/.cosir/config/models.json`（连接与模型两层，**含明文 Key，不要整份读出或贴出**）；要核对某个 Run 用的模型，看它的 `model_config_id` 再到这个文件里找同名连接与模型。

**已从 schema 移除、不要再查**：`model_configs` / `providers` / `models`（模型配置改为 `config/models.json`）、
`agent_team_runs`（Agent Team 已移除；旧库里可能还残留这张空表）、`delegations`、`conversation_commands`、
`terminal_sessions`、`attachment_assets`（附件改为纯文件系统，落 workspace 的 `.cosir/Attachment/`）；
以及 Task→Session 改名前的 `tasks` / `conversation_runs` / `conversation_task_contexts` / `task_messages`
（现在是 `sessions` / `runs` / `session_contexts` / `session_messages`）；更早的
`turn_id` / `turns` / `turn_messages` / `runtime_events`。已删 / 改名的列：`runs.usage_json` / `runs.context_window_total`（→ 响应行的 `metadata_json`）、`sessions.tool_schemas`（→ `tool_surface`）、
`sessions.parent_task_id`（→ `deriver_session_id`）、`sessions.task_type`（→ `session_type`）、`runs.task_id`
（→ `session_id`）、`runs.input_text`、`runs.options`（冻结配置拆进 `reasoning_effort` / `terminal_permission_mode`
与 `extra`）、`session_contexts.task_id`（→ `session_id`）、`session_contexts.is_streaming` /
`transport_metadata_json` / `tool_call_id`（工具调用 id 现在只在 `message_json` 里）。查这些会报
`table not found` / `no such column`（`require_tables` 会连带列出库内真实表名），按 schema 漂移处理，
先确认是旧库还是脚本落后于后端。

**状态词表（唯一事实源）**：

- Run：`running` / `suspended` / `completed` / `failed` / `cancelled`，没有 `pending`（Run 直接以 running 创建）。合法迁移在 `apps/backend/app/models/enums/run_status.py:RunTransition`：`running → suspended`（等后台结果或用户决定）、`suspended → running`（唤醒）、`running → completed | failed`、`running | suspended → cancelled`、`cancelled | failed → running`（用户恢复）。`suspended` 是正常等待，不等于卡死；后端重启会把遗留的 `running` 收敛为 `cancelled`（`end_reason=runtime_restarted`）。
- 工具卡片状态：tool 行 `metadata_json.status` 取 `pending / running / completed / failed / cancelled`。
  **判读口径**：`pending` 带 `background` 是后台命令还在跑；`pending` 不带 `background` 是等用户决定（HITL，目前只有 `ask_user`；决定并入时同一事务推到 `completed`）；`running` 是工具正在执行（准入通过后由执行器发出，执行中进程被强杀会残留）；Run 被取消或重启收敛时残留占位会被推到 `cancelled`。没有 tool 行的调用（`tools` 里显示 `no_result`）通常意味着进程被强杀后没再启动。`tool_call_id` 在 Session 内唯一，`tools` 子命令按它配对。
- 消息角色：`system` / `user` / `assistant` / `tool`（OpenAI SDK 格式）。assistant 的工具调用在 `message_json.tool_calls[]`（`{id, type, function: {name, arguments}}`，`arguments` 是 JSON 字符串）；工具结果是 tool 消息的 `content` + `tool_call_id`。所有输入进模型时都是 user 角色，来源看 `metadata_json.kind`。

**边界提醒**：`app.sqlite3`（业务事实）与固定 JSONL 日志文件（诊断旁路）职责分离，不要拿日志判断 Run
状态——**Run 状态只看 `runs`**；Run 的执行状态（步数、下一节点、工具批次）在它的 `execution_data` 列，没有独立的 checkpoint 库。

---

## 4. 排查工作流（严格按顺序）

### 阶段 A — 收集症状与入口

1. 问清/确认：问题现象、最早出现时机、是否必现、用户手头有什么（报错文本、截图、某个 id）。
2. 若有 id，先按 §0 判定类型：链路 trace_id → 日志脚本；run_id/session_id → 业务库脚本。
3. 若只有现象没有 id：用 `query_logs.py recent --errors-only` 与 `query_app_db.py stuck` 反查最近的异常与未收敛记录，再向用户确认时间点。
4. **先用 `Read` / 代码确认相关模块的真实位置**，不要凭记忆猜路径或表名。

### 阶段 B — 拉取证据

> 脚本位置：本 skill 内置 `scripts/query_logs.py`、`scripts/query_app_db.py`（及其 `appdb_*.py` 查询模块），
> **从仓库根**执行命令即可；脚本不依赖 CWD 定位数据（优先命中桌面数据根；仓库根只为查看旧版本留在 `<repo>/.cosir` 的数据兜底）。
> 所有 Python 脚本一律 `uv run --project apps/backend python <script>`（Python 3.11，uv 托管）。
> 输出若含中文/表情符号，脚本已自行把 stdout 切到 UTF-8，Windows GBK 控制台不会再崩。

- **前端相关**（UI 卡死/报错/不更新/白屏）：直接 `Read <数据根>/.cosir/logs/frontend-YYYY-MM-DD.log`，
  按时间倒序看 ERROR/WARNING，关注 `context.trace_id`、`event`、`data`；宿主级问题看 `desktop-*.log`。

- **后端相关**（API 报错/会话失败/工具执行异常）：

```bash
# 按链路 trace 拉完整链路（已知链路 trace_id 时首选，按时间升序）
uv run --project apps/backend python skills/log-triage/scripts/query_logs.py trace <TRACE_ID> --format json --save /tmp/trace.json --force
# 最近错误 / 关键字 / 事件前缀 / 调用方
uv run --project apps/backend python skills/log-triage/scripts/query_logs.py recent --errors-only --limit 100
uv run --project apps/backend python skills/log-triage/scripts/query_logs.py recent --contains "<关键词>" --caller-contains "tools_node"
uv run --project apps/backend python skills/log-triage/scripts/query_logs.py recent --event-prefix "tool_" --since 2026-09-13T10:00:00Z
# 崩溃/起不来：看启动状态与控制台原文
#   Read <数据根>/.cosir/runtime/backend.bootstate.json
#   Read <数据根>/.cosir/logs/backend-console-YYYY-MM-DD.log
```

- **业务状态相关**（不启动服务，直连业务库）：

```bash
# 先确认库与 schema 没漂移
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py schema --no-columns
# 会话 / 运行
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py sessions --limit 20
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py runs --limit 20 --status running
# 单个 session / run 完整排障快照（会话/运行/消息/工具/委派/排队消息一次拿全）
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py session <SESSION_ID> --limit 30
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py run <RUN_ID> --format json
# 未收敛体检（活跃 run / 指向活跃 run 的 session / 未结算的工具占位 / 排队消息）
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py stuck
```

- **Agent 行为相关**（答非所问/工具调用异常/工具参数错/上下文缺口）：

```bash
# 工具调用与结果的配对汇总（排查「模型给错参数」「工具一直失败」的首选视图）
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py tools <SESSION_ID> --limit 50
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py tools <SESSION_ID> --failures-only
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py tools <SESSION_ID> --contains "search_files"
# 逐条回放上下文消息（角色、输入种类、正文、工具调用、用量与工具卡片状态）
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py messages <SESSION_ID> --limit 50
uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py messages <SESSION_ID> --run-id <RUN_ID> --in-context-only
```

### 阶段 C — 交叉验证（关键）

- **同一条链路两边印证**：带链路 trace_id 的问题，应在后端 JSONL 日志文件与前端日志里都能找到同一 `trace_id` 的记录；只有一侧有 → 说明另一侧观测缺失（进入阶段 D）。
- **同一时间两种坐标对齐**：日志 `ts`（UTC RFC3339 毫秒）与业务库 `created_at` / `updated_at` /
  `sequence` 对齐；`session_contexts.sequence` 是 Session 内全局插入序，用它排列执行时间线，而不是靠时间戳猜测顺序。
- **状态不要只看日志**：日志显示请求成功 ≠ 业务状态正确。以 `runs.status` / `end_reason` /
  `error_json`、tool 行的 `metadata_json.status` 为准；日志是旁路，
  不是事实源。
- **工具结局两处对齐**：卡片状态（tool 行 `metadata_json.status` / `error`）与模型看到的结果正文
  （tool 消息 `content`）应一致；不一致本身就是重要线索。

### 阶段 D — 证据不足：补日志 + 复现

当信息不足以定位根因（日志只有事件名、无关键入参、关键分支无记录）时：

1. **补日志**（遵循项目《通用日志开发规范》与 AGENTS.md 日志章节）：
   - 必须带**上下文**：`extra["data"]` 中放 session_id / run_id / 路径 / 命令 / 重试状态等定位字段。
   - 异常路径必须写 error 日志；**堆栈会随 `error.type` / `error.message` / `error.stack` 落盘并按单字段 2000 字符截断（见 §2）**，但截断可能丢掉最深帧，因此仍要把「异常类型之外的因果」显式写进 `data`。
   - 外部依赖调用记：目标、操作名、耗时、状态码、失败原因。
   - **绝不输出 secret / 敏感信息**（API Key、Token、Cookie、手机号、身份证、完整请求正文）。
   - 日志必须分级（DEBUG/INFO/WARNING/ERROR），调试日志不得污染生产默认输出。
   - 补日志改动需同步更新对应函数 docstring，遵循项目「单一职责 / 不重复造轮子」铁律。
2. **复现问题（优先自己复现）**：
   - 后端逻辑 bug：写/跑 pytest 复现（`uv run --project apps/backend pytest <test>`）；未注入
     `CODING_AGENT_DATA_DIR` 时新日志落 `<用户主目录>/.cosir/logs/backend-*.log`（与桌面应用同一份），
     业务状态落临时库。
   - 可端到端触发：起后端（`uv run --project apps/backend python -m app`）后调 API（curl 等），
     确认日志落盘与 `app.sqlite3` 状态变化。
   - 前端纯 UI 交互（点击流、视觉、白屏）：**只能请用户复现** —— 明确要求「在 `npm run electron:dev` 下操作复现，
     并把 `<数据根>/.cosir/logs/frontend-YYYY-MM-DD.log` 的最近片段贴给你」。纯浏览器 `vite dev` 不落盘。
   - 复现后必须能定位到具体 `run_id`：`query_app_db.py runs --limit 5` 找到新 run，再用 `run <RUN_ID>` 看全貌。
3. 复现后回到阶段 B，用新证据重新定位；不要停在「可能是 X」。

### 阶段 E — 结论与修复

- 给出**根因**（哪一行/哪个分支/哪个依赖/哪张表），并区分「证据看清了根因」与「仍需用户补充信息」。
- 若需改代码：按项目规范做聚焦修复（单一职责、Docstring 同步、可排查日志）。
- 交付前走开发-审查-测试闭环（独立审查 Agent + 独立测试 Agent），**不自行宣布完成**。
- 若始终无法自证：给出**精确的复现请求**（操作步骤 + 期望看到的哪个 trace/run + 用户应提供的日志片段）。

---

## 5. 纪律（不可违反）

- **日志优先于猜想**：任何「可能是 X」的假设，先去日志/业务库里找证据。
- **两类标识必区分**（见 §0）：链路 trace_id 可跨前后端日志反查；业务排查用 run_id/session_id。拿错标识查错通道 = 白查。
- **日志不是事实源**：Run / 工具调用等权威状态在业务库（文件变更集能力已整体移除，勿再按该心智排查）；日志只做旁路印证。
- **复现优先自己来**：pytest > 起后端调 API > 请用户前端复现。能自己复现就别打扰用户。
- **补日志要合规**：上下文 + 分级 + 不泄密、禁止空 catch；堆栈会落盘但被截断（见 §2），关键因果仍要写进 `data`。
- **落盘可查**：自己复现时必须确认证据已落盘（`backend-*.log` / `app.sqlite3` / `frontend-*.log`），否则复现无效。
- **不制造噪音**：查询脚本全部只读（`mode=ro`），不要为了排查改业务行为或写库。

---

## 6. 脚本速查（从仓库根执行）

```bash
# ---------- 后端 JSONL 日志 ----------
uv run --project apps/backend python skills/log-triage/scripts/query_logs.py recent [--errors-only|--warnings-up|--min-level L|--level L] \
    [--contains T] [--event E] [--event-prefix P] [--caller-contains C] [--logger-contains L] \
    [--since/--until/--around T] [--window 2m] [--limit N] [--format text|json] [--save F] [--force]
uv run --project apps/backend python skills/log-triage/scripts/query_logs.py trace <TRACE_ID> [共享选项]

# ---------- 业务库（只读直连，不启动服务） ----------
# 下同：uv run --project apps/backend python skills/log-triage/scripts/query_app_db.py <子命令>
schema      [--table T] [--no-columns]                        # 真实表清单/行数/列
workspaces  [--limit N]
sessions    [--workspace-id I] [--contains T] [--limit N]
runs        [--session-id I] [--status S] [--contains T] [--limit N]
run         <RUN_ID> [--limit N]                              # run 排障快照
session     <SESSION_ID> [--limit N]                          # session 排障快照
messages    <SESSION_ID> [--run-id I] [--order asc|desc] [--in-context-only] [--limit N]
tools       <SESSION_ID> [--run-id I] [--contains T] [--failures-only] [--limit N]
child-sessions [--parent-session-id I] [--limit N]            # 委派子会话
stuck       [--limit N]                                       # 活跃 run / 未结算占位 / 排队消息
# 日志共享选项：--log-file PATH  --format text|json  --save FILE  --force

# ---------- 文件与 HTTP ----------
# Read <数据根>/.cosir/logs/frontend-YYYY-MM-DD.log        # 前端日志
# Read <数据根>/.cosir/logs/desktop-YYYY-MM-DD.log          # 宿主日志
# Read <数据根>/.cosir/logs/backend-console-YYYY-MM-DD.log  # 后端 stdout/stderr 原文
# Read <数据根>/.cosir/runtime/backend.bootstate.json          # 启动状态
# 日志查询不经过后端 HTTP；直接读取 backend-*.log 文件
```

> **实现约定**：`query_app_db.py` 是 CLI 表现层（参数解析/分发/渲染），SQL 与业务语义拆在
> `appdb_readonly.py`（只读访问原语）、`appdb_schema.py`、`appdb_agent_facts.py`、
> `appdb_snapshots.py`、`appdb_context.py`、`appdb_health.py` 六个模块中；
> 脚本**不导入 `app.*`**，表结构事实以在线库与 `apps/backend/app/storage/model` 为准，因此可在服务
> 未启动、启动失败或 UI 打不开时使用。
> `--format json` 给出未经截断的完整字段（文本模式会压缩长文本），排查细节优先用 json。
>
> **维护说明（双份副本风险）**：仓库 `skills/log-triage/` 是受版本管理的**唯一源**；
> 实际加载位置有两处，按用途同步：
> - 开发期由 CodeBuddy 从用户级目录加载：Windows `%USERPROFILE%\.codebuddy\skills\log-triage\`、
>   macOS/Linux `~/.codebuddy/skills/log-triage/`；
> - cosir 应用自身的内置/导入 Skill 归系统级 `<数据根>/.cosir/skills/log-triage/`（cosir 专属），
>   共享目录 `~/.agents/skills/log-triage/`（Codex 等工具也读）。目录规则见
>   `apps/backend/app/service/configuration/skills/skill_root.py`。
> 修改任一文件后必须同步 `SKILL.md` 与 `scripts/` 到实际加载的那份，否则 `use_skill` 加载到的仍是旧版本。
> `test/` 只服务仓库内回归，运行时不需要，**不随安装副本同步**。
> `appdb_*.py` 各查询模块必须随 `apps/backend/app/storage/model` 的表结构演进同步更新。
>
> **回归测试（改脚本后必跑）**：`skills/log-triage/test/` 下有一组回归用例，覆盖布尔归一的
> Python/SQL 双侧一致性、消息回放流式过滤口径、工具调用配对（含跨 run 复用 `tool_call_id`）、
> 未收敛体检、缺表可诊断性、CLI 参数面、`--save`，以及数据根推导（`triage_paths` 三级回退
> 与来源文案，见 `test_triage_paths_adversarial.py`；该文件还会在真实库存在时做一次只读连通性
> 检查，缺库时自动跳过）。从仓库根执行：
> `uv run --project apps/backend pytest -c apps/backend/pyproject.toml skills/log-triage/test -q`
> 改动 `sqlite_values.py` 或任一过滤条件时，务必确认该套件全绿——口径分叉类缺陷不会报错，只会
> 静默给出错误结论。
> 脚本与测试同时受项目 ruff 规则约束：
> `uv run --project apps/backend ruff check --config apps/backend/pyproject.toml skills/log-triage/scripts skills/log-triage/test`。
>
> **路径解析约定**（实现见 `scripts/triage_paths.py`，与 `apps/backend/app/utils/path/system_cosir.py`
> 和 `apps/desktop/electron/main/paths.ts` 同源）：数据根按「`CODING_AGENT_DATA_DIR` →
> 已存在的桌面数据根（Windows/macOS = **用户主目录**，其余平台 = Electron `userData`）→ 仓库根
> （向上查找含 `apps/backend` 的目录）」顺序判定，因此桌面应用在跑时默认查的就是它那份
> `.cosir`；业务库 = `<数据根>/.cosir/storage/app.sqlite3`，日志目录 = `<数据根>/.cosir/logs`。
> 需要查另一份时用 `--db` / `--log-file` 显式覆盖（输出里的 `data root:` 一行会说明本次用的是
> 哪一份）。仓库定位失败且未显式指定时会直接报错，而不是静默查空目录。
