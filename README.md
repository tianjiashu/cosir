# Cosir：一个只为本机自用而设计的本地 Coding Agent

**面向本地代码仓库的 AI 编程桌面 Agent。** 选择一个项目目录，配置模型服务，然后用自然语言描述任务。Cosir 可以在工作区中检查和修改代码、运行命令，并把执行过程与文件差异呈现在桌面界面里。

Cosir 是一个**单用户、本机运行**的桌面应用。它使用 Electron 承载桌面窗口，由本机 Python 后端运行 Agent；模型推理则通过你配置的 Provider 完成。

<p align="center">
  <img src="docs/architecture/main.png" alt="Cosir 桌面 Agent 工作台界面" width="1200">
</p>

<p align="center"><em>Cosir 工作台：在本地工作区中管理任务、查看 Agent 推理与工具调用，并实时浏览执行结果。</em></p>

## 能做什么

- **按工作区组织任务**：选择本地文件夹，为项目创建和继续多个任务对话；除终端外，所有工具都被约束在所选工作区边界内，文件写入不会越出工作区。
- **连接自己的模型服务**：在模型配置面板中填写 OpenAI-compatible 端点、模型名、上下文窗口，以及是否支持 thinking、统一推理强度和图片输入；协议与图片安全限制由程序统一实现。
- **理解和修改代码**：读取文件、搜索代码、创建或修改文件，并查看变更差异。
- **执行开发命令**：目前支持在Windows和Mac系统下执行终端命令 或者 开启可交互终端。
- **处理参考资料**：在对话中附加图片或文件；按需使用网页搜索和内容提取工具。
- **委派子任务**：子Agent的实现复用了主Agent的runtime，可以委派任务给子Agent，发送消息、等待子Agent结果（各个Agent的上下文隔离，通过`RuntimeMessageContextManager`管理）。
- **对话方式**：支持直接发送消息、取消后继续（中断执行后无需再发消息，点按钮即可继续同一个 Run）、编辑重跑（发现 Agent 偏离任务时，改完消息重新执行本次 Run）。
- **Agent可观测**：通过会话观测页面查看消息、工具调用与用量，通过本地结构化日志排查执行问题。
- **Fork Task**：从当前任务派生出一个新任务，新任务继承当前任务的上下文和状态。

## 没有什么

没有审批机制、没有沙箱、没有 ChangeSet 回退。

本人不喜欢审批 Agent，喜欢一条指令直接运行到目标完成。但沙箱是必要的：未来会做 Windows 与 Mac 的沙箱，目的不是限制 Agent，而是保护重要系统文件——给 Agent 尽可能多的权限去探索执行，同时用沙箱挡住对系统关键文件的破坏。不做 ChangeSet 回退是因为这个功能比较鸡肋，真想回退，让 Agent 用 git 回退即可。

## 未来想做什么

后端按整洁架构维护：以领域划分和面向对象的方式，在 Python 中维护每一个功能实体。目前 Agent 的定义核心是 `AgentProfile`。

```python
class AgentProfile:
    """描述某个任务的 Agent 执行主体（能力事实源）。
    description 应该是"选择指南"，system_prompt 应该是"执行协议"，而本次
    delegate_task.message 才是"具体工作单"

    字段：
        agent_id: 持久化在任务和事件上的稳定 Agent 标识。
        role: 人类可读的 Agent 角色。
        system_prompt: 已装配到内存中的完整 Agent 系统提示词正文；来源读取和文件路径不进入 profile。
        allowed_tools: 该 Agent 允许使用的工具名或权限名。
        agent_type: Agent 分类（``AgentProfileType``），决定其在运行时的暴露与调度方式。
        description: 子 Agent 的职责/能力/适用场景与约束描述（delegate_task 中暴露给父 Agent）；
            主 Agent 不设置此字段。
        workflow: 执行策略（默认 ReAct-like，延迟导入打破循环依赖）。
        model_config_id: 该 Agent 的模型选择元数据，不参与模型构建。
        model_settings: 已物化的模型运行配置，供模型工厂唯一消费。
        max_steps: 单 run 最大步骤数。
        run: 当前所属 Conversation Run 记录（经 ``derive_for_run`` 注入 per-run 副本；
            单例上不原地写）。
    """

    agent_id: str
    role: str
    system_prompt: str
    allowed_tools: list[str] = field(default_factory=list)
    agent_type: AgentProfileType = field(default=AgentProfileType.CHILD)
    description: str | None = field(default=None, kw_only=True)
    workflow: AgentWorkflow = field(default_factory=_default_workflow)
    model_config_id: int | None = None
    model_settings: ModelSettings = field(default_factory=ModelSettings.default_settings)
    max_steps: int = 100
    run: ConversationRunRecord | None = None
```

- 未来基于当前架构探索 model - node - observe 的工作流作为Agent的核心工作流，探索observe节点来判断tool result 是进入上下文 or 丢弃不进上下文 or 部分进入上下文。
- 探索 多Agent 流水线式作业，任务本地化，实现真正的`graph engineering`，不由主Agent调控，单纯流水线。如 开发Agent负责开发 -> 审查Agent负责维护代码规范 初步判断功能实现 -> 测试Agent负责编写单元测试 -> 集成测试Agent使用computer use 或者浏览器 tool 进行集成测试 等等，任意一个节点不通过则可以打回某个节点重做。
- 探索本地部署大模型 与 小模型的 最佳多Agent coding 协作方式。

## 代码架构

Agent 能力集中在 `apps/backend/app/core/`，按能力分子包。

![coding-agent Agent 架构图](docs/architecture/agent-architecture.png)

**Agent 定义（`core/agents/`）**

- `AgentProfile`（`agents/agent_profile.py`）：描述一个 Agent 执行主体，是能力事实源——角色、类型、允许使用的工具、模型配置与 workflow 都在这里声明。其中 `description` 是"选择指南"，`system_prompt` 是"执行协议"，`delegate_task.message` 才是"具体工作单"。
- `AgentProfileType`（同文件）：Agent 分类，决定运行时如何暴露与调度——`main`（全局唯一，不对用户开放）、`child`（可被委派）、`hidden`（内部 Agent，如上下文压缩，不可委派）。
- `AgentProfileRegistry`（`agents/agent_profile_registry.py`）：按 `agent_id` 注册与解析 profile 的内存目录，只回答"有哪些 Agent、按 id 找得到"，不持久化、不持有运行态。

**运行时与上下文**

- `AgentRuntime`（`runtime/runner.py`）：执行与生命周期引擎——推进任务状态、消费模型流、调度工具、记录运行事件、处理取消与终止保护，并从 LangGraph checkpoint 派生事件。它只负责"跑"，Run 终态由 workflow 落定。
- `RuntimeMessageContextManager`（`context/runtime_message_context_manager.py`）：Task 级 Agent 上下文的唯一运行时协调入口——系统提示词构建、上下文修复加载、续跑与恢复、token 计算、上下文序列管理、模型消息落库。它只维护内存工作副本，持久化事实由 conversation context 服务承载。
- `ContextEntry`（`context/context_entry.py`）：上下文消息单位，记录消息的 `run_id`、内容与 `sequence`。

**工作流（`core/workflows/`）**

- `AgentWorkflow`（`workflows/agent_workflow.py`）：单个 Agent 工作流的运行时接口（`workflow_id` + `run`），并提供 LangGraph checkpoint 工厂。
- `ReactLikeWorkflow`（`workflows/react/`）：默认且目前唯一的实现——"模型推理 → 工具调用 → 继续推理 / 最终回答"的 ReAct 循环，由 LangGraph 编排节点与条件边。它只承担执行策略，模型、工具和数据库连接都经 `WorkflowOperations` 注入。
- `WorkflowOperations`（`workflows/workflow_operations.py`）：以窄接口向工作流暴露运行时持有的副作用（工具执行、模型构建、事件记录），是 workflow 与 runtime 之间的边界。

**工具体系（`core/tools/`）**

- `HandlerBase`（`tools/tool_handler/tool_base.py`）：所有内置工具 handler 的抽象基类，约定类级事实（`name`/`description`/`permission`/`args_model`/`timeout_seconds`/`risk_level`）与 `execute()`、`to_definition()` 契约；只产出模型要读的 `content` 和前端要渲染的 `display_data`，不承载任何渲染职责。
- `ToolDefinition`（`tools/schemas/tool_definition.py`）：工具元数据与 handler 契约的单一事实源（frozen 纯数据）；模型可见结构由 `to_model_tool_definition()` 投影，`permission`、`execution_mode` 等内部字段不下发。
- `ToolObservation`（`tools/schemas/tool_observation.py`）：工具调用结果的唯一稳定结构，区分三条通道——`content`（模型消费）、`display_data`（前端渲染）、`artifact_data`（内部产物）。失败归一为 `error`、用户取消归一为 `cancelled`，且从不抛异常。
- `ToolRegistry` / `ToolExecutor` / `ToolSystem`：分别负责工具注册与查询（`tools/tool_registry.py`）、执行管线（`tools/tool_execute/`：准入 → 文件状态协调 → 隔离执行 → 输出预算）、以及整体装配（`tools/tool_system.py`）。

**观测**

- 本地诊断：结构化日志关联前后端执行链路，会话观测页展示持久化消息、工具调用与用量；日志失败不改变 Run 结果。

**模型接入（`core/llm_provider/`）**

- `model_factory`（`llm_provider/model_factory.py`）：按模型名构建 LangChain chat model 的单一收口，只做"按名取模型 + 透传采样与接入参数"。
- `model_configs`：用户维护的模型连接与能力声明，包含是否支持 thinking、统一推理强度和图片输入；Run 创建时把声明快照写入 `conversation_runs.extra`。
- `reasoning_chat_openai.py`：保留 OpenAI 兼容 thinking 流式字段的 `ChatOpenAI` 适配器，只补这一处响应字段。
- `model_failure.py`：把模型调用异常归类为稳定的 `ErrorKind`；只归类，不决定是否终止 Run、不生成文案、不落库。

扩展模型时直接新增或编辑模型连接配置；协议字段、图片格式与安全限制由后端统一实现，不按模型目录分叉。

## 运行方式与数据

- Electron main 进程负责桌面窗口和后端进程生命周期。关闭窗口会隐藏到系统托盘；从托盘或 Cmd+Q 退出应用时会清理后端进程；宿主意外退出时后端也会自行退出。
- React 前端通过本机 HTTP/SSE 连接 FastAPI 后端。后端只绑定回环地址，不作为公网服务运行。
- 任务、对话、Provider 配置等数据保存在本机 SQLite：`<DATA_DIR>/.cosir/storage/app.sqlite3`（macOS 的 `<DATA_DIR>` 为用户主目录，Windows 为 `%USERPROFILE%`；绕过桌面宿主直接跑后端时 macOS/Windows 同样使用用户主目录，其他平台回落到仓库根）。图片附件保存在工作区的 `.cosir/Attachment/` 目录。
- 模型请求会发送到你配置的 Provider。**本机运行不等于离线推理**；请按所用 Provider 的数据处理政策评估代码和提示词内容。

### 安全与当前限制

- Provider API Key 当前以明文保存在本机 SQLite 数据库中。请保护好本机账户和应用数据目录。
- 文件写入工具限定在所选工作区内；只读工具可以读取当前操作系统账户有权访问的工作区外文件。终端命令以当前用户权限在本机执行。**Cosir 不是操作系统沙箱**，请只对可信项目使用，并留意 Agent 请求执行的操作。
- 后端重启不会自动重放中断中的 Agent 执行；遗留运行会收敛为已取消状态。
- 当前仓库以源码开发为主。`npm run package` 打出的应用包不签名、不公证，只适合在构建它的本机安装，不是可直接分发的正式版本。

## 从源码运行

### 环境要求

- Node.js 22（仓库 CI 使用的版本）
- Rust stable 与 Cargo（构建 Terminal Worker）
- Python 3.11 或更高版本和 [uv](https://docs.astral.sh/uv/)

### 启动桌面开发版

先在仓库根目录安装依赖并准备 dev 构建前置：

```bash
git clone https://github.com/tianjiashu/cosir.git
cd cosir
npm ci --prefix apps/desktop                # 安装前端与 Electron 依赖（Electron 本体首次运行时下载）
uv sync --project apps/backend              # 按 uv.lock 准备后端 Python 依赖
```

然后进入 `apps/desktop` 启动桌面开发版：

```bash
cd apps/desktop
npm run electron:dev
```

也可以从仓库根目录执行 `scripts/start-desktop.sh`（Windows 使用
`scripts/start-desktop.cmd`）。统一开发入口会构建 workspace 中的 Terminal
Worker，注入其绝对路径，并在启动 Electron 前确认产物存在。

macOS 开发入口会在 `target/electron-dev/` 下生成独立的 `Cosir.app`，让 Dock 显示
`Cosir`，不修改 `node_modules` 中的 Electron。应用包按 Electron 版本、架构与准备脚本内容缓存；
后续启动直接复用。删除该目录可重新生成。

开发期改代码不打断正在用的应用：前端不热更新，刷新页面加载新代码；后端不热重载，改完在界面上手动重启后端；
宿主（`electron/main`、`electron/preload`）改动在下次启动开发入口时生效。

开发启动时，入口先启动 Vite 前端，再启动 Electron；宿主在未打包时先用 `uv` 按 `apps/backend/uv.lock` 同步后端依赖、解析出解释器，再**直接托管该解释器**（`python -m app`）——`uv` 只参与环境解析，不作为被监督的进程。首次启动后，在界面中打开**模型设置**，配置 Provider 和模型，再选择一个本地文件夹创建工作区。

开发后端使用 workspace 构建出的 `target/debug/terminal-worker`。终端命令（`execute_terminal` 与交互终端）都由它启动，所以绕过桌面宿主直接跑后端时，要先 `cargo build -p cosir-terminal-worker`，并把 `CODING_AGENT_TERMINAL_WORKER` 设为它的绝对路径，否则终端工具不可用。`npm run build:bundle` 会生成真实的后端与 release 版 Terminal Worker 资源。

### 打包到本机

```bash
npm run package --prefix apps/desktop    # build:bundle 之后组装应用包，输出到 target/package/out/
```

macOS 产物是 `target/package/out/Cosir-darwin-<arch>/Cosir.app`，拷到 `/Applications` 即可。前端、后端与 Terminal Worker 放在应用包的 `Resources/` 下，宿主打包后从那里找它们；应用数据仍在 `~/.cosir`，与开发版共用。

前端、Electron 宿主、Terminal Worker 以及发布资源 staging 统一使用仓库根目录的 `target/`；构建入口会覆盖外部 `CARGO_TARGET_DIR`，避免产物落入不同构建目录。

## 开发与测试

前端命令在 `apps/desktop` 目录运行：

```bash
cd apps/desktop
npm run build
npm run test:unit
npx playwright install chromium
npm run test:e2e
npm run test:e2e:desktop   # 驱动真实 Electron 宿主与后端（数据写入临时目录）
```

后端测试从仓库根目录运行；真跑终端命令的用例依赖已构建的 Terminal Worker（缺省找 `target/debug/terminal-worker`，没构建时跳过）：

```bash
cargo build -p cosir-terminal-worker
uv sync --project apps/backend --group dev
uv run --project apps/backend pytest
```

Playwright E2E 使用 Vite 和测试服务，不覆盖真实宿主 IPC、动态后端端口或后端崩溃恢复；桌面 E2E 覆盖宿主的启动、关闭隐藏与退出清理。
桌面端在 Windows 与 macOS 上都运行同一个 Chromium，浏览器用例只运行 Chromium。

调提示词时，`scripts/start-prompt-map.sh` 用默认浏览器打开提示词地图（数据流图与提示词页）。页面是从代码整理出来的快照，不随代码自动更新，见 `docs/development/agent-prompt-map/README.md`。

## 技术栈

- **桌面端**：Electron
- **前端**：React 19、TypeScript、Vite
- **后端**：Python 3.11+、FastAPI、LangGraph
- **本地持久化**：SQLite
- **终端 Worker**：Rust、portable-pty

## 项目结构

```text
apps/
├── desktop/         Electron 桌面宿主与 React 前端
├── backend/         FastAPI、Agent Runtime、工具和 SQLite 存储
└── terminal-worker/ 本机终端 Worker（交互会话与一次性命令的进程启动与清理）

coding-agent-docs/   Agent 与编码工具的调研笔记
docs/                架构设计、实现计划与项目文档
scripts/             本机启动脚本（start-desktop、start-prompt-map）
skills/              编码 Agent 的 skill 定义，按主题分包
AGENTS.md            项目架构边界与开发约束，面向贡献者
```

## 联系方式

- 手机：15176871398
- 微信：tjh990529
- Twitter / X：[@dogLucky17](https://x.com/dogLucky17)

## License

此仓库当前没有提供 `LICENSE` 文件，项目的使用、修改和再分发许可尚未声明。
