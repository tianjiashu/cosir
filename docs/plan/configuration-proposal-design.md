# Agent 帮用户配置 cosir：产品、界面与开发计划

状态：设计稿，待确认。界面稿：[assets/configuration-proposal/mockup.html](assets/configuration-proposal/mockup.html)（浏览器直接打开，可切换状态与深浅色）。

## 1. 产品定义

### 1.1 用户要什么

- **真正想要**：一句话（「帮我接上 GitHub」「做一个写周报的 Skill」「这个 MCP 怎么连不上」）就能把能力接好；不用去读 README、拼 JSON、猜环境变量名。
- **最不想看到**：
  - Key 出现在聊天记录里；
  - Agent 偷偷改了配置；
  - 改坏了回不去；
  - 点了「应用」之后不知道到底能不能用；
  - 问一句「这个 token 要什么权限」，提议就作废了。
- **怎样算做成**：用户在对话里点一次「应用」（需要 Key 时填一个框），cosir 当场验证并告诉用户可用；Agent 随后接着用新能力把原来的事做完。

### 1.2 典型场景（验收按这些跑）

| # | 用户说 | Agent 做什么 | 用户做什么 |
|---|---|---|---|
| S1 | 帮我接上 GitHub | 查注册表与现有配置，提议「MCP 服务 + 令牌密钥槽」 | 填令牌 → 应用 → 看到「已连接 · 26 个工具」 |
| S2 | Notion 用 OAuth 登录那种 | 提议 HTTP 服务 | 应用 → 卡片里「登录授权」→ 浏览器登录 → 完成 |
| S3 | 这个 MCP 怎么连不上 | 读状态与失败归类，解释原因，提议修复或请用户重新授权 | 应用修复 |
| S4 | 帮我做个写周报的 Skill | 在临时目录写好 Skill，提议导入 | 看文件预览 → 导入 |
| S5 | 建一个专门做代码审查的子 Agent | 提议子 Agent | 改两个字段 → 应用 |
| S6 | 加一个 DeepSeek 模型 | 提议连接、模型能力，以及 Key 密钥槽 | 填 Key → 应用 → 自动测试 |
| S7 | 把团队规范写进 AGENTS.md | 提议整份替换 | 看 diff → 应用 |
| S8 | 我现在都配了哪些 MCP / 这个 Skill 为什么没生效 | 只读回答 | 无 |
| S9 | 刚才那个改坏了，恢复原样 | 无 | 点卡片上的「还原」 |

### 1.3 宿主对照（Claude Code 桌面端）

| 宿主 | cosir |
|---|---|
| `get_settings`：只读、免审批，带可选值与锁定原因 | `read_configuration`：覆盖全部配置域、密文已脱敏，带状态与失败原因 |
| `set_setting`：封闭键清单、卡片确认前后值、安全设置不在清单里 | `propose_configuration`：封闭的条目类型、对话卡确认（复杂的进工作台），安全设置只读 |
| `search_mcp_registry` / 推荐卡 | `search_mcp_registry`：返回结构化安装信息，作为提议的素材 |
| `update-config` / `skill-creator` skill | 内置 Skill `cosir-configuration` |

宿主的卡片是**模态的**：调用停在那里等用户批准。cosir 不照搬这一点，见 1.4 第 3 条。

### 1.4 产品原则

1. **Agent 只提议，用户点了才写。** 配置会改变 Agent 自己的能力边界：MCP stdio 是不进沙箱的本机命令，AGENTS.md 与子 Agent 的工具范围等于给自己授权。确认只能由用户做。
2. **凭据只走密钥槽。** Agent 读不到、也写不出任何密钥值。用户在卡片里填的值直接落到 `.env` 或模型连接，不进上下文、不进数据库消息、不进日志。
3. **提议不挡对话。** 卡片常驻，用户可以先追问、晚些再应用；应用之后 Agent 自动接着做。（这和 `start_session` 的提议卡是同一种模式，不用 HITL 挂起。HITL 下「说了别的话就作废」会正好撞上「先问一句」这个最常见的动作。）
4. **应用即验证。** MCP 自动测试、需要时就地授权，模型连接自动探活，Skill 导入即校验。用户看到的是「能用 / 差一步 / 失败原因」，而不是「已保存」。
5. **改坏了能回去。** 每次应用都留一个还原点，卡片上一键还原；还原前先确认配置之后没被别处改过。
6. **简单的在对话里做完，复杂的才进工作台。** 卡片能直接应用，也能在工作台里展开、逐项改。

## 2. 产品里的 Agent

### 2.1 它看到什么

- **平时**：提示词来源里的名字目录（MCP 服务说明、延迟工具名、Skill 名称加描述、子 Agent、AGENTS.md）。延迟工具目录里有三个配置工具的名字。
- **要配置时**：
  1. 用 `skill` 加载内置的 `cosir-configuration`，学会规则；
  2. 用 `read_configuration` 看现状；
  3. 需要时用 `search_mcp_registry` 查安装方式；
  4. 用 `propose_configuration` 交出变更集。

### 2.2 它知道自己是谁、该做什么

工具描述与 Skill 写明以下几点，不在系统提示词里堆字：

- 你只能提议，不能写入；
- 密钥只能声明成密钥槽，不要让用户把密钥贴在对话里；用户贴了，就提醒他移到密钥槽、并去更换这个密钥；
- 交出提议后，用一两句话说明要用户做什么，然后结束回合，不要等。

### 2.3 做完怎么交差

用户应用之后，本会话收到一条**用户输入**（与「在这里做」同一种做法）。界面上画成一行「你应用了配置」；模型读到的是逐项结局：

```text
<configuration_applied proposal="接入 GitHub MCP">
mcp_server github (system): applied, verified — 26 tools
secret GITHUB_TOKEN: filled by user
</configuration_applied>
```

逐项结局的取值：`applied`、`applied_edited`（附用户改过的字段名，不含值）、`verified` / `needs_login` / `failed: <归类原因>`、`skipped`、`stale`。

这条输入照常开一个新 Run（用户是会话的主人），于是 Agent 会接着做：比如调一次新工具确认可用，再回到原来的任务。

- 用户点「不用了」：只记结局，并投一条不唤醒的 Session 级通知（一句话：用户放弃了哪个提议）。
- 用户点「还原」：同样只投通知。

## 3. 界面设计

界面稿逐一画了下列每种状态。所有组件复用现有令牌与容器：等用户卡用 `AwaitingFrame`，结果行用调用行与 `SURFACE_CARD_CLASS`，不新增颜色。

### 3.1 入口

| 入口 | 形态 | 去向 |
|---|---|---|
| 对话 | 用户直接说 | Agent 走 2.1 的流程 |
| 配置页 MCP 页头 | 次要按钮「让 Cosir 帮我添加」 | 打开当前工作区的新会话，输入框预填「帮我接入一个 MCP 服务：」并聚焦 |
| MCP 行处于失败 / 需要授权 | 行内文字按钮「让 Cosir 排查」 | 同上，预填「MCP 服务 github 连不上，帮我排查」 |
| Skill 页、子 Agent 页、模型页 | 「让 Cosir 帮我写 / 设计 / 接入」 | 同上，各自预填 |

预填文案只在 `lib/configuration/ask-cosir.ts` 一处。系统级配置页没有当前工作区，取最近使用的工作区。

### 3.2 对话里的提议卡

位置与独立产物相同（回复正文之下，过程折叠时也常显）。卡片状态由后端事实投影（提议行的 `configuration_outcome` 加实时验证状态），前端不推断：

| 状态 | 外观 | 操作 |
|---|---|---|
| 待应用 | `AwaitingFrame` 信息蓝。页头小字「Cosir 提议修改配置」，标题是提议摘要；正文是条目清单，每行「动作徽标 · 类型 · 目标 · 作用域」，文档条目带 `+12 −3`；有密钥槽时在清单下方 | 「在工作台中审阅」·（占位）·「不用了」·「应用并验证」（主按钮；必填密钥槽没填时禁用并说明原因） |
| 应用中 | 同一张卡，条目行右侧换成状态：写入中 → 验证中（扫光）→ 结果 | 无 |
| 差一步 | 需要登录的条目行展开一行「需要登录授权」 | 「登录授权」（主）·「跳过」；授权进行中显示「已在浏览器中打开，完成后回到这里」与「取消」 |
| 已应用 | 收成一行普通卡（不再用信息蓝）：「✓ 已应用 · 接入 GitHub MCP · 2 项」，有失败时用警示色写「1 项失败」 | 「还原」·「展开」（看逐项结局） |
| 部分失败 | 已应用的样式，失败条目展开写归类原因（如「命令不存在：npx」） | 「还原」·「让 Cosir 修复」（发一条预填消息） |
| 已过期 | 应用前发现有条目被别处改过：该条目标「配置已变化」，其余照常 | 「只应用其余」·「让 Cosir 重新提议」 |
| 已放弃 / 已被新提议取代 / 已还原 | 一行灰字痕迹，可展开看内容 | 无 |
| 继承的（分叉来的） | 一行只读痕迹，写「来自来源会话」 | 无 |

**取代规则**：同一会话里，Agent 对同一目标再次提议时，之前没结局的提议自动标为「已被新提议取代」。这样对话里不会同时有两张能应用的卡改同一处。

### 3.3 密钥槽

- 每个槽一行：标签（Agent 给的用途，如「GitHub 个人访问令牌」）、一句提示（权限要求）、可选的「去哪里获取」链接（经链接打开器）、密码输入框、眼睛按钮。
- 框下一行固定文案：「只保存在这台电脑上，Cosir 和模型都看不到。」
- 已有同名变量时，槽默认显示「使用已有的值」，另有「替换」入口。
- 值随「应用」一起提交给后端，在同一个服务里写入，不先单独写。界面草稿只在内存里，刷新即清空，不进 localStorage。

### 3.4 工作台审阅（「配置变更」标签）

替代现在的「子 Agent 配置草稿」标签。按会话加调用登记，同一个提议只开一个标签。

- **左栏：条目清单。** 每个条目一个复选框（默认全选），带动作徽标与状态点：待填、已改、已过期。
- **右栏：选中条目的表单。** 直接复用配置页的表单，以草稿模式打开（预填 Agent 的值、改动高亮、可还原单个字段）：

| 条目 | 右栏内容 |
|---|---|
| MCP 服务 | `mcp-server-editor`（`${VAR}` 引用可点到密钥槽）、作用域切换（「所有工作区 / 仅这个工作区」，后者提示会随仓库共享）、「测试连接」（草稿测试，不写入） |
| 子 Agent | `agent-configuration-form` |
| 文档 | 左右并排 diff，可切换「只看改动 / 全文」，可直接编辑新内容 |
| Skill 导入 | Skill 详情页的文件树加 `SKILL.md` 渲染预览；冲突时写明「会替换 cosir 里的同名 Skill」或「会覆盖 .agents 里的同名 Skill」 |
| 环境字段 | 字段控件（`environment-form` 的单字段渲染） |
| 模型连接 | `connection-editor` 加模型能力编辑，Key 是密钥槽 |

- **底栏**：「已选 3 / 4 项」·「不用了」·「应用所选并验证」。应用后标签变成结局视图，与卡片同源。

### 3.5 应用后的消息行

用户侧的一行小卡，不画成气泡：「✓ 你应用了配置：接入 GitHub MCP · 2 项 · 已验证」。点击滚动到对应的提议卡。它就是 2.3 那条用户输入的展示绑定。

### 3.6 文案

| 场景 | 文案 |
|---|---|
| 卡片页头小字 | Cosir 提议修改配置 |
| 主按钮 | 应用并验证 / 应用所选并验证 |
| 次按钮 | 在工作台中审阅 · 不用了 |
| 主按钮禁用说明 | 还需要填写：GitHub 个人访问令牌 |
| 验证成功 | 已连接 · 26 个工具 / 模型可用 / 已导入 |
| 差一步 | 需要登录授权 |
| 已过期 | 这项配置在提议之后被改过 |
| 还原确认 | 恢复到应用之前的配置？之后在别处做的修改不受影响。 |
| 还原不可用 | 这项配置之后又被改过，无法一键还原 |
| 作用域 | 所有工作区 / 仅这个工作区（会随仓库共享） |

### 3.7 键盘、无障碍、深浅色

- 卡片可用 Tab 走一遍：密钥框在前，主按钮在后。
- 焦点落在密钥框时按回车等于点「应用并验证」。
- 状态变化经 `aria-live="polite"` 读出。
- 两套主题只用现有语义色：信息蓝表示要你操作，成功色和警示色只用在结局上。
- 动画遵守 `prefers-reduced-motion`。

## 4. 契约与数据

| 事实 | 归属 |
|---|---|
| 提议内容 | 提议结果行的 `ToolResultFacts.configuration_proposal`（条目、每项的前置指纹、密钥槽定义） |
| 用户结局 | 同一行 metadata 的 `configuration_outcome`（`applying` / `needs_login` / `applied` / `dismissed` / `superseded` / `restored`，加逐项结局），由服务事后写入，经工具状态事件投影 |
| 还原点 | 系统 `.cosir/config/restore_points/<session_id>/<tool_call_id>.json`，权限 0600，位于受保护路径内（内含应用前的原值，可能有密钥）。是 Session 级资源：删除会话提交后回收，启动时对账 |
| 应用消息 | `UserInputPresentation.configuration_applied`（提议摘要与逐项结局），正文是 2.3 的文本 |

**HTTP**（路由在 `assistant_transport/api.py`，编排在 `AssistantTransportService`，规则在 `ConfigurationProposalService`）：

| 端点 | 作用 |
|---|---|
| `POST /sessions/{id}/configuration-proposals/{call_id}/apply` | 请求体是用户选中并可能改过的条目，加密钥值。逐项校验前置条件、写还原点、写入、验证。没有待授权条目时，在同一事务里记结局并发出应用消息；有待授权条目时结局记为 `needs_login`。409：`PROPOSAL_UNAVAILABLE` |
| `POST .../finish` | 授权完成或跳过之后调用。按服务端事实（本机测试记录）重算逐项结局，发出应用消息 |
| `POST .../dismiss` | 记结局，投 Session 级通知 |
| `POST .../restore` | 逐项比对当前指纹与应用后指纹，一致的写回原值；不一致的报告为不可还原 |

授权沿用配置页的两段式接口（`/configuration/mcp-servers/authorize` 与 `.../wait`），不新开。

**前置条件写入（统一契约）**：MCP、模型、环境字段按条目写入时，改为接受「这一条目的期望指纹」。配置页同样带上它读到的指纹，于是外部编辑与 Agent 提议都不会被静默覆盖。整份替换的文档沿用 `base_revision`。

## 5. 开发计划

【任务类型】功能改造（配置草稿从「只有子 Agent、单向、只在工作台保存」改为「全部配置域、闭环、对话内确认」），同时新增读取、注册表搜索、还原点与内置 Skill。

〔功能改造〕

- **现状 → 终态**：
  - 现状：`propose_agent_configuration`（`core/tool/multi_agent/propose_agent_configuration.py:20`）只出子 Agent 的 4 个字段；保存不回传给原调用（`components/workbench/agent-configuration-draft-surface.tsx:40`）；Agent 读不到任何配置（`core/permission/protected_paths.py:1`）；读接口回显凭据（`api/schemas/response/ModelConnectionResponse.py:30`、`MCPServersResponse.py:41`）；按条目写入后写赢（`service/model_config/model_config_service.py:285`、`service/configuration/mcp/configuration_service.py:69`）。
  - 终态：见 1–4 节。动机是让「同一事实一个来源、确认归用户、结局回到模型」在全部配置域上成立，而不是只在子 Agent 上半成立。
- **行为账**：
  - 不变：
    - 配置页的全部编辑、测试、授权行为；
    - 配置文件是唯一事实源；
    - 配置变化通知；
    - 受保护路径；
    - 子 Agent 拿不到需要用户界面的工具。
  - 有意改变：
    - 删除 `propose_agent_configuration` 与 `agent-configuration-draft` kind；
    - 配置页的按条目写入带期望指纹，外部改过时返回 409，由用户选「覆盖 / 载入」，与文档相同；
    - 模型连接测试多一条「测已保存的连接」，Key 由后端自取。
- **消费方**：
  - 工具注册表与守卫（`tools/tool_registration.py`、前端 `tool-catalog.ts` 覆盖校验）；
  - `turn-layout.ts` 的独立产物清单；
  - snapshot 校验（`lib/assistant/transport/snapshot-validation.ts`）；
  - 工作台标签类型（`lib/workbench/workbench-tab-types.ts`）；
  - 展示契约（`core/tool/tool_ui_display_contract.md`）；
  - AGENTS.md「工具 UI 渲染边界」的 kind 清单与子 Agent 条目里的「配置草稿」；
  - 配置页 MCP、模型、环境表单的保存调用（带指纹）。
  每一处在下面的账本里都有对应条目。

【链路复用】

- **直接复用**：
  - 领域 service 的校验与写入：`service/configuration/{agents,mcp,skills,instructions,environment}/`、`service/model_config/`；
  - `file_store.py:216` 的 `base_revision`；
  - MCP 测试 `mcp/configuration_service.py:154` 与 OAuth 两段式 `oauth_flows.py`；
  - `SkillImporter.import_directory`（`skill_import.py:81`）；
  - 提议卡的生命周期模式：`session_proposal_service.py` 的事后结局写入加同事务用户消息（`assistant_transport_service.py:110` 的 `do_proposal_here`）；
  - `ToolResultFacts`（`tool_message_metadata.py:43`）；
  - `AwaitingFrame`（`awaiting-frame.tsx:13`）；
  - 配置页各表单；
  - `MCPServerTestController.forScope`；
  - `saveResolvingConflicts`；
  - 链接打开器；
  - 预填草稿 `composer-drafts`；
  - 会话临时目录。
- **改造后复用**：
  - 配置页表单增加草稿模式（预填、改动高亮、保存交给外层），配置页自己也走同一个入口，因此不是给提议加的参数；
  - 按条目写入改为带期望指纹，配置页与提议共用；
  - Skill 根目录增加「内置」身份（随应用发布、只读、优先级最低）；
  - 工作台草稿标签换成「配置变更」。
- **无可复用**：
  - 脱敏视图：现有读接口面向渲染进程，按设计会回显凭据；
  - MCP 注册表客户端；
  - 还原点。

【问题清单】

1. `propose_agent_configuration` 放在 `multi_agent/` 下，但它是配置工具，不是多 Agent 编排（结构，高置信）。随删除一并消失。
2. 它的展示类别是默认的 `activity`，前端却按独立产物渲染（`turn-layout.ts:19`）：语义没在 `ToolDefinition` 上声明（契约，高置信）。新工具显式声明 `standalone`。
3. `tool_search` 的 group 是 MCP（`handler/tool_search.py:62`），但它也是全部内置延迟工具的入口（契约，中置信）。改为通用组。
4. 按条目写入没有前置条件，后写的静默覆盖（契约，高置信）。由 4 节的期望指纹解决。
5. 模型测试只能测草稿、必须由前端带明文 Key（`model_config_service.py:296`）（契约，高置信）。增加「测已保存的连接」。

【选定路线】

一个变更集工具、异步提议卡、对话内确认、工作台深度审阅、应用即验证、还原点。

否决的候选：

- **HITL 挂起等决定**：用户追问一句提议就作废，而「先问一句」是最常见的动作；而且挂起期间 Agent 什么也做不了。
- **每个配置域一个提议工具**：一个意图常跨域（MCP + 密钥；子 Agent + 模型），会变成多张卡、结局对不上。
- **只在工作台确认**：S5、S7 这类简单改动也要切换界面，多一步。
- **Agent 直接写配置**：原因见原则 1。
- **对 Agent 放开配置文件读写**：凭据会进上下文与数据库。

【改动账本】（预估）

精简：

| 文件 | 预估 | 原因 |
|---|---|---|
| `core/tool/multi_agent/propose_agent_configuration.py` 与 `args/propose_agent_configuration_args.py` | 约 −150 | 被取代 |
| `components/conversation/tools/configuration-draft/`（卡片、显示读取、保存状态） | 约 −120 | 被取代 |
| `components/workbench/agent-configuration-draft-surface.tsx`、`lib/workbench/drafts.ts` 的子 Agent 专用部分、`workbench-store.ts` 的 `openAgentConfigurationDraft` | 约 −160 | 被取代 |
| `turn-layout.ts`、`snapshot-validation.ts` 中旧 kind 的分支 | 约 −30 | 被取代 |

新增（后端）：

| 文件 | 预估 | 内容 |
|---|---|---|
| `app/tools/tool_handler/configuration/read_configuration.py` 与 `configuration/args/` | 约 +220 | 读工具与参数模型 |
| `app/tools/tool_handler/configuration/propose_configuration.py` | 约 +260 | 条目参数模型（按条目类型的基类加子类）、取代旧提议、前置指纹 |
| `app/tools/display/configuration_proposal.py` | 约 +60 | 展示投影 |
| `core/tool/handler/web/mcp_registry_search.py` | 约 +160 | 远端服务，不依赖本机 |
| `service/configuration/secret_redaction.py` 与各领域 service 的 `agent_view()` | 约 +320 | 脱敏视图 |
| `service/configuration/proposal/configuration_proposal_service.py` | 约 +380 | 应用、完成、放弃、取代、结局 |
| `service/configuration/proposal/restore_points.py` | 约 +200 | 写、还原、回收、对账 |
| `service/configuration/proposal/targets/`、`payloads/`、`kinds/`（各按配置领域一个文件） | 约 +260 | 目标的读写、指纹与验证；条目内容形状；每类条目解释成目标 |
| 期望指纹 | 约 +150 | MCP、模型、环境 service 与 `file_store` |
| 模型「测已保存的连接」 | 约 +40 | `model_config_service.py` |
| 内置 Skill 身份 | 约 +60 | `skills/skill_root.py`、`catalog.py` |
| `apps/backend/app/builtin_skills/cosir-configuration/SKILL.md` 与引用文件 | 约 +220（文档） | 内置 Skill |
| `ToolResultFacts.configuration_proposal`、`configuration_outcome`、`UserInputPresentation.configuration_applied` | 约 +80 | 记录模型 |
| `assistant_transport`：四个路由与 `AssistantTransportService` 编排；投影 part 字段；冷重建 | 约 +220 | 传输层 |
| 会话删除回收还原点、启动对账 | 约 +30 | 生命周期接线 |

新增（前端）：

| 文件 | 预估 | 内容 |
|---|---|---|
| `components/conversation/tools/configuration-proposal/`：`proposal-card.tsx`、`proposal-item-row.tsx`、`secret-slot.tsx`、`proposal-outcome.tsx` | 约 +520 | 对话卡 |
| `components/workbench/configuration-proposal/`：`proposal-review-surface.tsx`、`proposal-item-list.tsx`、`proposal-item-editor.tsx`、`document-diff.tsx` | 约 +560 | 工作台审阅 |
| `lib/configuration-proposal/`：`proposal-draft-store.ts`（卡片与工作台共用的编辑态，按会话加调用）、`proposal-commands.ts` | 约 +260 | 状态与命令 |
| 配置页表单的草稿模式 | 约 +200 / −80 | MCP、子 Agent、环境、模型、Skill 预览 |
| `lib/configuration/ask-cosir.ts` 与四处入口按钮 | 约 +90 | 入口 |
| 应用消息行 `components/conversation/thread/configuration-applied-row.tsx` | 约 +70 | 用户侧小卡 |
| `tool-catalog.ts` 三个条目、`turn-layout.ts`、`snapshot-validation.ts` | 约 +40 | 目录与校验 |

净变化：约 +4600 / −540，净 +4100。交付后以 `git diff --stat` 对账。

**目录与命名**：

- `tools/tool_handler/configuration/`：正向检索「配置工具」可找到；反向读出「读取与提议本机配置的工具」。
- `service/configuration/proposal/`：「配置提议的应用、结局与还原」。
- `builtin_skills/`：「随应用发布的 Skill」。
- `components/conversation/tools/configuration-proposal/` 与 `components/workbench/configuration-proposal/`：对话卡与工作台各一处，同名对应。
- `lib/configuration-proposal/`：两者共享的状态。

**依赖说明**：`app/tools/tool_handler/configuration/` 新增了对 `app.service.configuration` 的依赖。原因是配置的事实与校验归 service 所有，工具复用它们，才不会出现第二个解析器。

**同步**：

- 测试：
  - 后端：每类条目应用与验证、前置指纹冲突、取代、还原；全部配置域的脱敏（断言输出里不含 Key、明文 env/headers、用户变量值）；还原点回收；
  - `test_strict_tool_contract.py`：`propose_configuration` 开 strict，核对可空参数总量；
  - 注册表守卫；
  - 前端 Vitest：草稿 store、卡片状态映射；
  - Playwright：S1、S2、S7、S9 的界面流程，以及「密钥不出现在 snapshot 与前端日志」；
  - 最后用真实模型跑 S1、S4、S6。
- 文档：
  - AGENTS.md（工具 kind 清单、子 Agent 条目里的「配置草稿」、受保护路径里的还原点、Session 级资源里的还原点）；
  - `tool_ui_display_contract.md`；
  - 本设计稿。

【刻意不做】

- **渲染进程偏好**（主题、快捷键、布局）：事实在 localStorage、归渲染进程，后端工具读不到。要做得开一条宿主到渲染进程的通道，等有真实需求。
- **终端权限模式等安全设置**：只读展示，不可提议。Agent 不能放宽自己的安全设置，这一点与宿主一致。
- **文件工具直接写工作区 `AGENTS.md` / `.agents/skills`**：这条路能绕开确认，已记在 AGENTS 待办「安全与权限 · 受保护路径」，与终端 `full_access` 可改写 `~/.cosir` 一并设计，本次不加特例。
- **配置页显示「由哪个会话修改」**：还原点里有这个信息，但它属于配置历史功能，与本次的闭环无关。
- **从 URL 直接导入 Skill**：Agent 可以先用终端或 `web_fetch` 下载到临时目录，再走目录导入。

## 附：接线契约（实现以此为准）

> 实现中的修正：延迟工具不开 strict（AGENTS「延迟工具同样占名额，不开 strict」），`propose_configuration` 改为非 strict，参数由本地校验裁决。「应用中」是前端在命令进行中的暂态，后端不持久化。

### `display_data`（kind = `configuration-proposal`，工具呈现类别 `standalone`）

```ts
type ConfigurationProposalDisplay = {
  kind: "configuration-proposal";
  title: string;                 // 提议摘要
  items: ProposalItem[];
  secrets: SecretSlot[];
};
type ProposalItem = {
  id: string;                    // 提议内稳定，如 "i1"
  type: "mcp_server" | "mcp_server_enabled" | "mcp_server_delete" | "agent" | "agent_delete"
      | "document" | "skill_import" | "skill_enabled" | "environment" | "model_connection";
  action: "add" | "modify" | "delete" | "enable" | "disable";
  scope: "system" | "workspace" | null;
  target: string;                // 用户认得的名字
  payload: Record<string, unknown>; // 编辑器初值，按 type 见下
};
// payload：
// mcp_server        { config: {name, transport, command, args, env, url, headers, oauth|null, enabled}, replaces: string|null }
// mcp_server_enabled{ name, enabled }
// mcp_server_delete { name }
// agent             { agent_id, role, description, system_prompt, allowed_tool_groups: string[]|null, max_steps: number|null, model_config_id: string|null }
// agent_delete      { agent_id }
// document          { document: "global_instructions"|"workspace_instructions"|"main_agent_prompt"|"fileignore", before: string, after: string, added: number, removed: number }
// skill_import      { source_path, name, description, files: string[], conflict: "none"|"replace"|"override" }
// skill_enabled     { name, enabled }
// environment       { key, label, before: string|null, after: string }
// model_connection  { connection_id: string|null, name, protocol: "openai"|"anthropic", base_url, models: {model_name, context_window_k, supports_image, effort_levels}[], api_key_slot: string|null }
type SecretSlot = { id: string; label: string; hint: string | null; help_url: string | null; variable: string | null; configured: boolean };
```

### 工具 part 字段 `configurationOutcome`（没有结局时不出现）

```ts
type ConfigurationOutcome = {
  state: "needs_login" | "applied" | "dismissed" | "superseded" | "restored";
  items: { id: string; result: "applied" | "applied_edited" | "skipped" | "stale" | "failed";
           verification: "verified" | "needs_login" | "failed" | null; message: string | null; edited_fields: string[] }[];
  restorable: boolean;
};
```

### 用户消息字段 `configurationApplied`（应用消息的展示绑定）

```ts
type ConfigurationApplied = { toolCallId: string; title: string; applied: number; failed: number; needsLogin: number };
```

### 命令（`/sessions/{sessionId}/configuration-proposals/{toolCallId}/…`，成功 200 `{}`，结局随快照推送）

| 路径 | 请求体 | 说明 |
|---|---|---|
| `apply` | `{ items: {id, payload: object \| null}[], secrets: Record<slotId, string>, modelConfigId, reasoningEffort }` | 只含勾选的条目；`payload` 为 `null` 表示没改。没有待登录条目时同时发出应用消息 |
| `finish` | `{ modelConfigId, reasoningEffort }` | 待登录条目授权完成或跳过之后调用 |
| `dismiss` | 无 | |
| `restore` | 无 | |

错误：409 `PROPOSAL_UNAVAILABLE`（已有结局、回合已撤回、继承来的）；400 `CONFIGURATION_INVALID`（条目校验失败，`message` 可直接展示）。

## 附：实现与设计稿的差异

- 工作台不能改作用域（应用请求不带作用域）；要换作用域让 Cosir 重新提议。
- 「已过期」是应用后的逐项结局，卡片没有应用前的「只应用其余」；已应用卡标「配置已变化」并给「让 Cosir 重新提议」。
- 配置页按条目写入的期望指纹（配置页也防覆盖）没做：比对只在提议应用时、于目标文件锁内进行。
- Skill 删除接口没做；导入在工作台只显示文件清单与冲突说明，不渲染 SKILL.md。
- 工作台表单复用配置页组件，改动以「你改了：字段名」列出，没有逐字段高亮。
