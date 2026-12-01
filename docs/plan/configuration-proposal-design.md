# 让 Agent 帮用户配置 cosir：读配置 + 提议变更集

状态：设计稿，待确认。

## 宿主对照

Claude Code 桌面端帮用户改配置靠四件东西，cosir 一一对应：

| 宿主 | 做法 | cosir 对应 |
|---|---|---|
| `get_settings` | 只读、免审批；每项给出当前值、可选值、一句用途、改不了的原因；另附只读事实（权限模式等） | `read_configuration` |
| `set_setting` | 封闭的键清单，一次一项；卡片展示前后值，由用户批准；被拒时说明原因；安全设置不在清单里 | `propose_configuration`（变更集 + 工作台确认 + 挂起等用户决定） |
| `search_mcp_registry` / `SuggestSkills` | 搜索后给出安装卡片，由用户点击安装 | `search_mcp_registry`，结果作为提议的素材 |
| `update-config` / `skill-creator` skill | 格式与写法知识按需加载，不常驻提示词 | 内置 Skill `cosir-configuration` |

差别在于：cosir 的 MCP、Skill、模型条目都是多字段结构，一张前后值卡片放不下。所以确认放在工作台，复用配置页的表单。

## 任务类型

功能改造：配置草稿从「只有子 Agent、单向」改为「全部配置域、闭环」。同时新增读取与注册表搜索两项能力。

## 现状 → 终态

**现状**

- `propose_agent_configuration`（`core/tool/multi_agent/propose_agent_configuration.py:20`）只生成子 Agent 的 4 个字段。用户在工作台保存后，结果不回传给原调用（`agent-configuration-draft-surface.tsx:40`）。
- 这个工具放在 `multi_agent/` 目录，展示类别是默认的 `activity`，但前端把它当独立产物渲染（`turn-layout.ts:19`）。
- Agent 读不到任何配置：系统 `.cosir` 整棵禁读（`protected_paths.py:1`），也没有读配置的工具。它只能从提示词来源看到名字目录（`prompt_sources/registry.py:29`）。
- 后端读接口直接回显凭据：模型 Key（`ModelConnectionResponse.py:30`）、MCP 的 env/headers 明文值。这些接口给渲染进程用没问题，但不能原样交给 Agent。
- 模型、MCP、env 按条目写入时没有前置条件，后写的直接覆盖先写的（`model_config_service.py:285`、`mcp/configuration_service.py:69`）。

**终态**

1. **读**：`read_configuration` 返回去掉密文的视图，涵盖全部配置域、可选值、状态和失败原因，外加只读事实。
2. **写**：`propose_configuration` 提交一份变更集。Run 挂起，用户在工作台逐项审阅、改动、填密钥、测试、授权，然后「应用所选」。后端按条目调用各领域 service 写入，再把每一项的结局作为决定交给模型。
3. **找**：`search_mcp_registry` 查官方 MCP Registry，返回结构化的安装信息（传输方式、命令、需要哪些环境变量、哪些是密钥）。
4. **会**：内置 Skill `cosir-configuration`，讲清各配置域的规则、作用域取舍、`${VAR}` 写法和 Skill 写法。

## 配置域清单（封闭，对应 `set_setting` 的键枚举）

| 域 | 读 | 提议操作 | 密文处理 |
|---|---|---|---|
| 子 Agent（系统 / 工作区） | 全部字段 + revision | upsert / delete | 无密文 |
| MCP 服务（系统 / 工作区） | 配置 + 主状态 + 失败归类（`configuration_view.py`、`failure.py`） | upsert / 改名替换 / 启停 / delete | env、headers 的明文值显示为 `masked`，`${VAR}` 引用原样显示 |
| Skill（系统 / 工作区，cosir / shared） | 目录、来源、启停、冲突；正文仍经 `skill` 工具读 | 导入（目录或 zip）/ 启停 / 删除（仅 cosir 专属目录，**新增接口**） | 无 |
| 文档：全局 AGENTS.md、工作区 AGENTS.md、主 Agent 提示词、`.fileignore` | 全文 + revision | 整份替换（带 `base_revision`） | 无 |
| 环境：受管字段（`field_catalog.py:14`） | 值、可选值与范围；secret 字段只给 `configured` | 非 secret 字段直接给值；secret 字段只能声明一个「密钥槽」 | Agent 永远拿不到也给不了值 |
| 环境：用户变量 | 只给名字 | 只能声明密钥槽（名字 + 用途） | 值只由用户填写 |
| 模型连接与模型 | 连接、协议、地址、模型能力；Key 只给 `configured` | 连接 upsert（Key 走密钥槽）/ 模型 upsert / delete | 同上 |

**只读事实**（不可提议，对应宿主「安全设置不在清单里」）：当前 Session 的终端权限模式、数据根目录、受保护路径规则、宿主平台。要改的话，提示用户去会话控件或系统设置。

**密钥槽**是唯一碰得到凭据的入口。变更集里只写 `${VAR}` 或「此处需要 Key」。用户在工作台填写的值直接写进 `.env` 用户变量或模型连接，不进变更集、不进决定载荷、不进上下文，也不进日志。

## 链路

```text
read_configuration ──► ConfigurationReadView（各领域 service 的 agent_view + secret_redaction）
propose_configuration ──► 校验每一项（领域 service 的同一套校验）+ 记下每一项的前置条件
   └─ 返回等待占位（user_decision），Run 挂起；卡片 kind = configuration-proposal（standalone）
工作台「配置变更」标签
   ├─ 每一项复用配置页表单（预填、可改、可勾掉）；文档项显示与当前内容的 diff
   ├─ 密钥槽：走既有的 PUT /configuration/environment/variables 或模型连接接口
   ├─ MCP 项：测试 / 登录授权复用 MCPServerTestController.forScope 的草稿通路
   └─ 应用所选 ─► POST /sessions/{id}/configuration-proposals/{call_id}/apply
                    ConfigurationProposalService.apply：逐项调用领域 service（前置条件不符即判「已过期」）
                    → ToolDecisionService.submit(approve, data=每一项的结局)
      全部拒绝 ─► 普通的 decision reject（可附带原因）
模型收到 <user_decision>：每一项为 applied / user_edited（改了哪些字段，不含密文）/ skipped / stale / failed（原因）
随后的 configuration_changed 通知照常描述目录变化，不重复写结局
```

**为什么用 `user_decision` 挂起，而不是像终端审批那样在原调用里等**：配置往往要用户去申请 Key、完成 OAuth 登录，可能要几分钟。挂起会释放执行者；用户说了别的话或 Run 落定时，现有的作废规则（`core/workflow/user_decision/`）会自动收尾。作废之后标签变为只读的「已失效」，不另开一条「过期后仍可应用」的旁路。

**为什么 apply 单独开一个端点，而不是改通用的 decision 入口**：决定入口约定「不读工具自己的业务事实」。apply 必须先写配置，再提交决定。把它收在配置自己的 service 里，决定入口就保持不变。

**前置条件**：提议时记下每一项目标的当前指纹（文档用 `base_revision`；条目用这一条的内容指纹，不存在则记「不存在」）。apply 在领域 service 的文件锁内比对。这一条件写入同时开放给配置页，配置页也带上自己读到的指纹，于是 MCP、模型、env 的按条目写入不再是后写覆盖先写。这是统一的契约，不是给提议路径单开的参数。

**Skill 新建**：Agent 把整个目录写进本会话的 `scratch/`（本来就可写），然后提议「从该目录导入」。工作台用 Skill 详情的预览组件展示待导入的文件，导入复用 `SkillImporter.import_directory` 及其冲突处理（`replace` / `override`）。

**Session 类型**：`read_configuration` 所有 Agent 都能用。`propose_configuration` 声明了 `user_decision`，子 Agent 自动拿不到：子 Agent 把需求汇报给派生方，由派生方去提议。三个工具都是延迟加载。

## 链路复用

- **直接复用**：
  - 各领域 service 的校验与写入（`agents/`、`mcp/`、`skills/`、`instructions/`、`environment/`、`model_config/`）
  - 文件锁与 `base_revision`（`file_store.py:216`）
  - MCP 测试与 OAuth（`mcp/configuration_service.py:154`、`oauth_flows.py`）
  - Skill 导入（`skill_import.py:81`）
  - 决定入口与作废（`tool_decision_service.py:28`、`decision_model`）
  - 配置变化通知（`request_notices.py:36`）
  - 配置页表单、`MCPServerTestController`、`saveResolvingConflicts`
  - 工作台标签
- **改造后复用**：
  - 按条目写入改为带前置条件（配置页和提议路径同一份契约）
  - 工作台草稿标签从子 Agent 专用改为「配置变更集」
  - 配置页表单增加「草稿模式」入口（预填，保存交给外层），配置页自身同样经这个入口
- **无可复用**：
  - 密文脱敏视图（现有读接口面向渲染进程，按设计会回显 Key）
  - MCP Registry 客户端

## 选定路线

**一个变更集工具，覆盖全部配置域。**

否决的方案：

- **每个配置域一个提议工具**：用户的一个意图常常跨域（MCP 服务 + 密钥变量 + 启用；Skill + 启用；子 Agent + 模型）。拆开会出现多张卡片、多次挂起，结局也对不上。
- **Agent 直接调用配置 API**：MCP stdio 测试会执行任意命令，而且不在沙箱里；写入 AGENTS.md、子 Agent 的 allowed_tools 等于给自己授权。确认必须由用户来做。
- **把配置文件对 Agent 放开读写**：凭据会进入上下文并落库。

## 改动账本（预估）

**精简**

- 删除 `core/tool/multi_agent/propose_agent_configuration.py` 及其参数模型（约 −150）
- 删除 `agent-configuration-draft` 的展示 kind、前端卡片与草稿标签（约 −250）
- 删除 `TOOL_GROUP_CONFIGURATION` 里的单一成员语义；`tool_search` 的 group 从 MCP 改为通用（漂移修正）

**新增**

- `app/tools/tool_handler/configuration/`：`read_configuration.py`、`propose_configuration.py`，参数模型放在同名子包（约 +450）
- `core/tool/handler/web/mcp_registry_search.py`（远端服务，不依赖本机环境，约 +150）
- `service/configuration/secret_redaction.py` 与各领域 service 的 `agent_view`（约 +300）
- `service/configuration/proposal/configuration_proposal_service.py`（apply、前置条件、结局，约 +350）
- 各领域按条目写入加前置条件，新增 Skill 删除接口（约 +200）
- API：apply 端点、Skill 删除端点（约 +80）
- 前端：`components/workbench/configuration-proposal/`（变更集标签、每类条目的预填表单入口、密钥槽、文档 diff）、卡片，以及配置页表单的草稿模式（约 +900 / −150）
- 内置 Skill `cosir-configuration`：随应用发布，只读；需要给 Skill 目录增加「内置」这一身份（约 +150）

**净变化**：约 +2400

**目录与命名**

- `tool_handler/configuration/`：正向检索「配置工具」可以找到；反向读出「本机配置的读取与提议工具」
- `service/configuration/proposal/`：「配置提议的应用」
- `components/workbench/configuration-proposal/`：「工作台里的配置变更集」

**依赖说明**：`app/tools/tool_handler/configuration/` 新增了对 `app.service.configuration` 的依赖。原因是配置的事实与校验归 service 所有，工具复用它们，才不会出现第二个解析器。

**同步**

- `tool_ui_display_contract.md`、`tool-catalog.ts`、`turn-layout.ts`、snapshot 校验
- `test_strict_tool_contract.py`：`propose_configuration` 的参数有嵌套结构，开 strict；需要核对可空参数的总量，并用真实模型跑一次
- AGENTS.md「工具 UI 渲染边界」的 kind 清单

## 分阶段

1. **读**：脱敏视图 + `read_configuration`。验证：单测保证所有配置域的输出里都不出现 Key、明文 env/headers 值和用户变量的值。
2. **前置条件写入**：按条目写入带指纹，配置页跟着改。验证：两个窗口交错保存同一条目，后保存的一方得到 409。
3. **提议闭环**：`propose_configuration` + apply 端点 + 决定载荷；删掉旧工具与旧 kind。验证：后端单测覆盖逐项结局、过期、作废；E2E 走一遍「提议 → 应用 → 模型收到结局」。
4. **工作台变更集**：表单草稿模式、密钥槽、MCP 测试与授权、文档 diff；删掉旧草稿标签。验证：Playwright 跑完 MCP 加密钥加授权的完整一条；检查密钥不出现在 snapshot 和日志里。
5. **Skill**：从 scratch 导入、删除接口、内置 Skill 身份与 `cosir-configuration`。
6. **注册表**：`search_mcp_registry`。最后用真实模型跑一遍「帮我接上 GitHub MCP」。

## 刻意不做

- **渲染进程偏好**（主题、快捷键、布局）：事实在 localStorage，归渲染进程，后端工具读不到。要做得另开一条宿主到渲染进程的通道。等有真实需求再说。
- **终端权限模式等安全设置**：只读展示，不可提议。原因与宿主一致：Agent 不能放宽自己的安全设置。
- **文件工具直接写工作区的 `AGENTS.md` / `.agents/skills`**：这是绕开确认的路径，但已记在 AGENTS 待办「安全与权限 · 受保护路径」，与终端 `full_access` 可以改写 `~/.cosir` 一并整体设计。本次不在提议链路里加特例。
- **从 URL 导入 Skill**：导入接口只接受本机路径。Agent 可以先用 `web_fetch` 或终端把文件下载到 scratch，再走目录导入，不另开下载通道。
