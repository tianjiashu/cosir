# 合并 read_file 与 read_image：功能改造方案

> 已实施（2026-11-30），未提交。实施结果与偏差见文末「实施记录」。后端路径以 `apps/backend/app/` 为根，前端以 `apps/desktop/` 为根。
> 事实由两路只读子 Agent 分别查后端与前端，关键处（两个 handler、二进制报错文案、系统提示词胶囊句、工具目录条目、两个调用视图）我对过源码；其余标「未抽查」。前端的「行为」都是读代码得出，没有实际运行。

## 结论

合并成一个 `read_file(path, offset, limit)`：按文件内容判断是文本还是图片，文本照旧返回带行号的分页，图片走现有的工具图片通道交给模型。`read_image` 整个删除。

值得做的理由不是凑工具数，而是现状对模型有三个坑：

- **模型要先猜文件类型再挑工具，猜错了没人告诉它该换哪个。** `read_file` 读到 PNG 的报错是「用专门的二进制查看器，或在 Agent 之外打开」（`tools/tool_handler/file/read_file.py:288-295`），没提 `read_image`；`read_image` 读到文本报「不是有效图片」，也没提 `read_file`。
- **系统提示词把模型引向必然失败的调用。** 用户拖进来的 `<file>` 胶囊一律让模型用 `read_file` 读（`core/context/system_prompt_builder.py:380-384`），胶囊指向图片时必然失败。全仓没有任何一句提示词教模型何时用 `read_image`。
- **读过的图片不算「读过」。** `read_image` 不登记已读事实，所以图片被脚本重新生成后模型不会收到「你读过的文件变了」的通知，仍按旧图推理。

## 【任务类型】功能改造

## 〔功能改造〕

### 现状 → 终态

| | 现状 | 终态 |
|---|---|---|
| 模型工具 | `read_file(path, offset, limit)` 只读文本；`read_image(paths[≤10])` 只读 JPEG/PNG | 一个 `read_file(path, offset, limit)`，文本与图片都读 |
| 类型判定 | 模型按文件名猜 | 工具按内容判定：先认图片文件头，再判二进制，其余按文本 |
| 多张图片 | 一次调用传多个路径，逐张校验、部分失败 | 一次调用一个文件；多张图就是同一批里的多次调用，各自成败 |
| 一批图片的总量上限 | `read_image` 自己校验单次调用 48 MB（`read_image.py:83, 106-114`）；跨调用、截图与读图混合时没人管 | 上移到 observe 节点，对一批工具结果里的全部图片统一校验，覆盖读图、截图、MCP |
| 已读事实 | 只有文本登记 | 图片也登记为读过全文 |
| 展示 kind | `read-file-meta`、`image-read`（多张 + 失败列表） | 两个 kind 保留（一个 kind 一种视图），`image-read` 收成单张、没有失败列表 |
| 前端目录 | 两个条目，动词「读取文件」「查看图片」 | 一个条目「读取文件」 |

### 行为账

**不变**

- 文本读取的全部行为：行号格式、分页、19K 字符预算、5 MB 上限、UTF-8 严格解码、各类报错文案、已读事实的登记条件。
- 路径规则：两者本来就共用 `PathResolver.resolve_for_read`（`tools/file_system/path_resolver.py:234-251`），工作区相对、绝对、受保护路径、设备路径的处理都不变。
- 图片的规范化与存储：仍走 `AttachmentService.import_image`（`service/attachment/attachment_service.py:277-307`），格式、单张 20 MB、最长边 8192 的规则不变。
- 图片交给模型的方式：仍是 `tool_success(images=...)` → observe 节点在整批 tool 消息之后写带图的 user 消息（`core/workflow/nodes/observation_node.py:25-28`）。
- 模型不支持图片时：照常执行、卡片照常显示，交给模型的图片由 observe 改写成一句说明（`core/workflow/node_helper/tool_observation_projection.py:108-118`）。

**有意改变**

- `read_image` 不存在了。模型、Agent 预设、用户自定义 Agent 的 `allowed_tools` 里都不再有这个名字。
- 一次调用只读一个文件。「部分失败」这个概念消失：每个文件一次调用，成功就是成功，失败就是失败。
- 读图片时 `offset` / `limit` 被忽略（工具描述里写明）。
- 读图片会登记已读事实：之后图片被别的进程改动，模型在下一次请求前会被告知；`write_file` 覆盖一张读过的图片不再被「需先读取」拦住。
- 读到 GIF / WebP / BMP 时报错写明「是图片，但只支持 JPEG 和 PNG」并建议用终端转换，不再说它是二进制文件。
- 一批工具结果里的图片超过总量（48 MB 或 20 张）时，超出的几张不交给模型，在对应结果里写一句说明；卡片照常显示。
- 调用行文案：读图片也写「读取文件」，不再有「查看图片」「N 张」「M 张失败」。

### 消费方

**后端**

| 消费方 | 位置 | 怎么改 |
|---|---|---|
| 工具入口 | `tools/tool_handler/file/read_file.py`（501 行）、`read_image.py`（168 行） | `read_file.py` 只留入口与分派；文本分页搬到 `read_file_text.py`，图片读取在 `read_file_image.py`。`read_image.py` 删除 |
| 参数模型 | `tools/tool_models/read_file_args.py`、`read_image_args.py` | 后者删除；前者的描述补上图片语义，顺带更正 `~` 的说法（现在写「不展开」，实际会展开，`path_resolver.py:205-211`） |
| 注册 | `tools/tool_registration.py:47-48` | 删一行 |
| 工具名常量 | `core/tool/schemas/tool_names.py:11, 47, 84`、`core/tool/schemas/__init__.py:25, 71` | 删 `TOOL_READ_IMAGE` |
| Agent 预设 | `core/agents/define_agents.py:72`、`service/configuration/agents/builtin_agents.py:167, 205` | 删引用 |
| 系统提示词 | `core/context/system_prompt_builder.py:312`（只读工具集合）、`:380-384`（胶囊句） | 集合里删一项；胶囊句不用改，合并后它对图片自然成立 |
| 展示投影 | `tools/display/filesystem_display.py:12-35`、`image_display.py:7-15` | 前者去掉 `truncated` / `status_hint`；后者改成单张 |
| 展示契约 | `core/tool/tool_ui_display_contract.md:25-26, 67-68` | 两行对应更新 |
| 已读事实 | `tools/file_system/facts/file_read.py:10-18`、`knowledge.py:71-83` | 不改结构；图片读取交出 `FileRead(whole=True)` |
| 写入策略文案 | `tools/file_system/write_policy.py:87-92` | 不改，「用 read_file 读」对图片也成立了 |
| 批次图片上限 | `core/workflow/node_helper/tool_observation_projection.py:101-139` | 新增一步，与 `withhold_unviewable_images` 并列 |
| 守卫测试 | `tests/test_tool_registry_display_guard.py`（未抽查） | 随目录与契约自动对齐 |
| 测试 | `tests/test_read_image_tool.py`（151 行）、`test_read_file_paging.py`、`test_file_observations.py`、`test_tool_image_channel.py`、`test_tool_argument_coercion.py:26, 102, 272` | 读图用例并进读文件的测试；新增类型判定、图片已读、批次上限三组 |

**前端**

| 消费方 | 位置 | 怎么改 |
|---|---|---|
| 工具目录 | `lib/assistant/tools/tool-catalog.ts:124, 127` | 删 `read_image` 条目；`withMore` 若再无使用方一并删（未抽查其他使用方） |
| 调用视图 | `components/conversation/tools/call-views/read-file-view.tsx`、`image-read-view.tsx` | 见「界面」 |
| 载荷读取 | `lib/assistant/tools/image-read-display.ts` | 改成单张 |
| 上浮图片 | `lib/assistant/tools/call-images.ts:16-31` | `image-read` 分支改读单张 |
| 结果信号 | `lib/assistant/tools/tool-result-signals.ts:9-10` | 删 `image-read` 分支（没有部分失败了） |
| 单测与 E2E 夹具 | `tests/unit/image-read-view.test.ts`、`tool-catalog.test.ts`、`turn-layout.test.ts:109, 218-231`、`call-row*.test.tsx`、`tests/e2e/activity-row-outputs.spec.ts` 等 | 按新形状更新；`turn-layout.test.ts:109` 现有夹具本身不合契约（`read_file` 配 `image-read`、失败列表是字符串数组），一并改正 |

**其他**

- 用户自定义 Agent 文件里若写了 `read_image`：`allowed_tools` 只接受规范名（`core/agents/agent_profile.py:157-187`，未抽查），合并后这个名字不再合法。绿地项目，手工删掉即可；实现时确认报错信息指得出是哪个文件。
- 已有会话固化的工具面里还有 `read_image`：按 AGENTS.md 的绿地约定，数据库删除重建。

### 界面

你说可以顺手优化，我只改这次合并碰到的两个视图，都是把已有但没用上的东西用起来，不引入新组件：

| # | 现状 | 改成 | 依据 |
|---|---|---|---|
| 1 | 读图片的调用行：路径从尾部截断，看不到文件名；meta 是「1 张」 | 路径中间省略保住文件名（与读文本一致）；meta 写尺寸 `1280×720` | `tool-catalog.ts:127` 缺 `pathTarget`；`image-read-display.ts:12-28` 解析了宽高但没人用 |
| 2 | 读图片没有「打开」，缩略图只能进灯箱，灯箱里看的是规范化后的副本 | 行尾加「打开」，去文件面板看原图 | 文件面板本来就能预览图片（`components/workspace-files/image-preview.tsx`）；读文本、改文件、截图都有「打开」，只有读图没有 |
| 3 | 读文本的「打开」只定位起始那一行 | 选中整段读取范围（如 L10–L50）；读到文件尾时仍只定位起始行 | `open-workspace-file-button.tsx:19` 写死 `{start: line, end: line}`，而打开器本身接受范围 |
| 4 | 触发字符预算时显示「文件过大，已截断」 | 删掉这句，只显示行范围 | 文案与事实不符：真正过大的文件（超 5 MB）直接报错，这里只是一页没读完，行范围 `L1-L212` 已经说明了；契约也规定 `status_hint` 只用于错误 |
| 5 | 载荷缺行范围时显示「读取范围由后端提供」 | 删掉这个分支 | 后端不会产出这种载荷，是防御不可能情形的死分支，万一触发还把内部措辞露给用户 |
| 6 | 读图失败时卡片统一写「无法读取图片」 | 写具体原因（格式不支持、文件过大、不是有效图片） | 现有的逐张提示表（`read_image.py:32-50`）在单文件语义下可以直接当卡片提示 |

读图片的详情仍是一张缩略图，默认收起；图片照旧上浮到工具组摘要行的小方块。

### 分阶段

工具目录与注册表由守卫测试绑在一起，前后端必须在同一次改动里落地，分两步验证：

| 步骤 | 做什么 | 验证 |
|---|---|---|
| 1 后端 | 入口分派、图片分支、已读事实、批次上限、描述与预设、删除 `read_image` | 后端测试全绿；新增用例：PNG 改名成 `.txt` 仍按图片读、文本改名成 `.png` 按文本读、GIF 报「不支持的图片格式」、读过的图片被改后出现变更通知、一批 3 张图超总量时后面的被扣下 |
| 2 前端 | 目录、两个视图、单测与夹具 | Vitest 全绿；隐藏窗口的 E2E 跑 `activity-row-outputs` |
| 3 实跑 | 真实模型会话 | 让 Agent 读一个 `.py` 和一张 PNG、再读一个不存在的文件，看调用行、缩略图、「打开」去向，以及模型拿到了图 |

被取代的旧路径（`read_image.py`、参数模型、目录条目、失败列表视图）在步骤 1、2 当场删除，不留并存期。

## 【链路复用】

**直接复用**

- 路径解析与受保护路径：`PathResolver.resolve_for_read`。
- 图片规范化与存储：`AttachmentService.import_image`。
- 工具图片通道：`tool_success(images=...)`、`write_tool_images`、`ToolImageBody`。
- 不支持图片时的改写：`withhold_unviewable_images`。
- 已读事实与变更通知：`FileRead`、`FileKnowledge`、`ReadChanges.notice`（`tools/file_system/read_changes.py:36-62`）。
- 图片缩略图与灯箱：`components/image/` 的 `ImageStrip`。
- 行尾「打开」：`OpenWorkspaceFileButton` 与打开器。
- 文件面板的图片预览。

**改造后复用**

- `ReadFileTool`：从「只读文本」变成按内容分派的入口。对调用方的含义是同一个名字现在也可能返回图片，没有加参数或标志位。
- `image-read` 展示 kind：从多张加失败列表收成单张。唯一生产方是本工具，消费方是三个前端文件，一起改。
- `_IMAGE_ERRORS` 提示表：从「逐张失败的说明」变成「这次调用的错误提示」。

**无可复用**：按内容判定文件类型。查过的相近能力只有 `ReadFileTool._is_likely_binary`（扩展名名单加 NUL 检测，`read_file.py:399-422`），它把图片和其他二进制混为一谈；图片文件头判定用 Pillow 已有的能力，不引入新依赖。

## 【问题清单】

| # | 现象 | 证据 | 根因层级 | 置信度 |
|---|---|---|---|---|
| 1 | 两个工具的报错不互相指路 | `read_file.py:288-295`；`read_image.py:32-50` | 结构：「读一个路径」被拆成两个工具，类型判定落在模型身上 | 高 |
| 2 | 提示词让模型用 `read_file` 读图片胶囊 | `system_prompt_builder.py:380-384` | 同上 | 高 |
| 3 | 读过的图片不参与变更通知 | `read_image.py:124-140` 不交 `facts` | 契约：已读事实只挂在文本读取上 | 高 |
| 4 | 一批图片的总量只在单个工具里校验 | `read_image.py:83`；跨调用无校验（未抽查 MCP 侧 `tools/mcp/result_images.py:43, 60`） | 结构：总量是一次模型请求的事实，却由某个工具自己守 | 中高 |
| 5 | 同一张图可能进请求两次 | `read_image.py:88` 按原始字符串去重，`a.png` 与 `./a.png` 各算一次 | 局部逻辑；合并后单路径，问题消失 | 高 |
| 6 | 截断提示与事实不符 | `filesystem_display.py:34` | 局部逻辑 | 高 |

## 【选定路线】

结构化改造：一个工具、按内容分派。

**被否的方案**

| 方案 | 否决理由 |
|---|---|
| 保留两个工具，只补互相指路的报错和提示词 | 模型仍要先猜类型，猜错多花一次调用；问题清单 1–3 的根因没动 |
| 合并，但保留 `paths` 列表（一次读多个文件） | 文本要分页参数、图片不要，多文件时 `offset` / `limit` 对谁生效说不清；还得保留「部分失败」这套结果形状。同一批里发多次调用已经能表达「读多个」 |
| 合并成一个 kind（如 `file-read`，里面再分文本和图片） | 展示契约是一个 kind 对应一种视图，文本是一行元信息、图片是缩略图，硬并成一个 kind 等于在视图里再按字段分支 |
| 按扩展名判定类型 | 截图工具产出的文件、下载的文件扩展名不可靠；现有的 `_is_likely_binary` 就是按扩展名，才会把图片说成二进制 |

## 【改动账本】

**精简**

| 项 | 来源 | 预估 |
|---|---|---|
| `tools/tool_handler/file/read_image.py` | 被取代 | −168 |
| `tools/tool_models/read_image_args.py` | 被取代 | −21 |
| `tests/test_read_image_tool.py` | 并入读文件测试 | −151 |
| 常量、预设、注册、导出里的 `read_image` | 被取代 | 约 −15 |
| `image-read-view.tsx` 的失败列表、`tool-result-signals.ts` 的分支、`image-read-display.ts` 的数组解析 | 没有部分失败了 | 约 −35 |
| `read-file-view.tsx` 的截断文案与死分支；`filesystem_display.py` 的 `truncated` / `status_hint` | 与事实不符、不可达 | 约 −12 |
| `tool-catalog.ts` 的 `read_image` 条目 | 被取代 | −1 |

**新增**

| 项 | 预估 |
|---|---|
| `read_file_image.py`（图片读取，含错误提示表） | 约 +70 |
| `read_file.py` 的类型判定与分派（文本分页搬到 `read_file_text.py`，搬家不计） | 约 +40 |
| observe 的批次图片上限 | 约 +40 |
| 后端测试（类型判定、图片已读、批次上限） | 约 +140 |
| 前端视图调整与测试 | 约 +40 |

**净变化**：约 −70 行。交付后以 `git diff --stat` 对账。

**文件命名**

| 路径 | 变更 | 正向检索 | 反向读出 |
|---|---|---|---|
| `tools/tool_handler/file/read_file_text.py` | 新增（从 `read_file.py` 搬出） | 「读文件 分页」→ `file/` 下 `read_file_text` | 文件工具层，`read_file` 的文本读取 |
| `tools/tool_handler/file/read_file_image.py` | 新增 | 「读文件 图片」 | 文件工具层，`read_file` 的图片读取 |
| `tools/tool_handler/file/read_image.py` | 删除 | — | — |

`read_file.py` 不改名。不建 `read_file/` 子包：同名模块与包不能并存，而入口文件名要与工具名对上。

**同步**：`AGENTS.md:286` 的工具 kind 列表（去掉 `read_image` 一项与「一次多张」的说明）；`tool_ui_display_contract.md` 两行；`claude-code-tool-mapping.md:11-12, 45-61`；`docs/plan/anthropic-native-sdk.md` 里的工具数（34 → 33，基础 21 → 20）。

**发现的注释漂移**（按约定只报告；落在本次要重写的文件里的会随改动更正，其余不动）

| 位置 | 漂移 | 处理 |
|---|---|---|
| `read_file_args.py`、`read_image_args.py` 的参数描述 | 写「`~` 不展开」，实际会展开 | 随本次更正（这是给模型看的契约） |
| `read_file.py:178` | 引用契约「3.1 节」，契约没有这一节 | 随本次更正 |
| `read_image.py:167` | 一行没有对应字段的注释 | 文件删除 |
| `core/tool/results/tool_success.py` 的 docstring | 只提 `save_image`，没提 `import_image` | 不在本次范围，只报告 |
| `tool_ui_display_contract.md:89` | 分页形状与 `:70-71` 及实际投影矛盾 | 不在本次范围，只报告 |

## 【刻意不做】

| 事项 | 理由 |
|---|---|
| 支持 GIF / WebP / BMP | 格式规则在附件规范化里只有一份，用户上传也用它（`config/constant.py:194`）；放开要同时决定上传入口、文件选择器和各模型供应方接不接受，是附件规则的独立改动。本次只把报错说清楚。这是个真缺口：现在这三种格式两个工具都读不了，值得单独立项 |
| 读 PDF | 现有约定是经 Skill 或脚本（`system_prompt_builder.py:382`），与本次无关 |
| 灯箱里显示路径、加「在文件面板打开」 | 灯箱是用户消息图片、截图、MCP 图片共用的组件，改它影响面超出这次合并；读图的调用行已经有了「打开」 |
| 浏览器截图与 MCP 图片的 alt、底面不一致 | 调研时看到的同类粗糙处，属于那两个视图，不是这次碰到的 |
| MCP 自己的单次调用图片上限 | 它在存储之前拦，目的是不落盘多余的图，和 observe 那一步守的不是同一件事 |
| 重复读取同一文件的拦截 | AGENTS.md 待办里已有，本次不改变现状 |

## 需要你决定的一件事

**一次调用读一个文件，还是保留一次读多个。**

我推荐一个：多个文件就在同一批里发多次调用，各自成败，结果形状最简单。代价是读 10 张图要 10 次调用而不是 1 次，调用行也会是 10 行（工具组摘要里仍会合并成「读取文件 10 次」并上浮缩略图）。如果你更看重「一次看一组图」的体验，就要保留列表参数和部分失败，上面被否方案第二条的问题需要另想办法。

## 实施记录（2026-11-30）

按「一次调用读一个文件」实施，未提交。

**验证**

| 项 | 结果 |
|---|---|
| 后端全量测试 | 3257 通过，23 跳过，1 预期失败 |
| 前端类型检查、lint | 通过 |
| 前端单测 | 173 个文件、1335 个用例通过 |
| 无头 E2E（`activity-row-outputs`、`long-text-overflow`、`manual-fork-history`） | 14 个通过 |
| 调用行截图 | 用临时无头用例看过：读文本显示行范围，读图片显示尺寸与「打开」，读图失败显示具体原因 |
| 真实后端端到端（`tests/e2e/real-backend-read-file.spec.ts`，新增） | 通过。生产入口拉起的真实后端加脚本模型、无头页面：读文本、读一张扩展名不是图片的 PNG、读一张 GIF。模型请求里只有 `read_file`；读到图片后的下一次请求带着 `data:image/png;base64` 的 user 消息；GIF 报「只支持 JPEG 和 PNG」；页面三行各自正确；图片被改后下一次请求里出现变更通知 |
| 真实大模型 | **没有跑**。脚本模型不会看图，「模型能正确描述图片内容」没有验证；验证到的是图片确实送进了模型请求 |

**与方案的偏差**

- 类型判定没有直接用「Pillow 能打开就算图片」，而是只认常见位图格式（PNG、JPEG、GIF、WebP、BMP、TIFF、ICO）：PPM 这类文本型图片格式会把以 `P3` 开头的普通文本认成图片。
- 文件头残缺到 Pillow 认不出的图片不会走图片分支，按二进制文件报错。
- 「文件不存在」「是目录」两种错误的卡片提示从笼统的「无法读取」改成了「文件不存在」「不是文件」，方案里没列。
- `withMore` 还有四个使用方（`web_fetch`、`ask_user` 等），没有删。
- `tests/file_knowledge_support.py` 的 `with_workspace_reads` 改为跳过图片：它把工作区里每个文件都读一遍来模拟「模型读过」，合并后读到仓库里的图片会去发布附件，而那些文件编辑用例不搭附件存储。
- `tool_ui_display_contract.md` 第 17 行的「图片失败」一项随 `image-read` 的失败列表一起删了。
- 真实后端夹具 `real-conversation-backend.ts` 加了 `supportsImage` 选项（默认假，现有用例不受影响），供端到端用例声明模型能看图。
