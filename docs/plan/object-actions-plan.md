# 对象动作一致性改造方案

> 目标：应用里的「东西」（文件、图片、文字片段、网址、下载、终端输出、子 Agent 结果）在任何位置能做的事一致、入口一致，
> 并能与系统（访达、聊天软件、其他应用）互通。用户口语里的「复制下载、添加到对话、选中一段加进去」都是这一类问题的一角。

## 【任务类型】

功能改造 + 新增能力。现有能力（右键目标登记、文件条目动作、选区摘录、添加到对话桥、宿主文件出口）**已存在但各面各自装配**，
属于功能改造；宿主的复制文件、另存为、拖出、网页右键属于新增能力，现有结构（宿主控制面契约）能自然容纳。

## 〔功能改造〕

### 现状 → 终态

| 维度 | 现状（证据） | 终态 |
|---|---|---|
| 对象登记 | `lib/context-menu/context-targets.ts` 只被对话消息菜单消费（`message-context-menu.tsx:61`） | `lib/object-actions/object-targets.ts`：全应用的「对象」登记，任何内容面的右键、悬停「⋯」、拖动都从这里取对象 |
| 对象动作 | 文件有 `FileEntryActions`（`lib/files/file-entry-actions.ts:49`）；图片、网址动作写死在 `target-menu-items.tsx` | 一份按对象种类出动作的 `ObjectActions`（文件 / 图片 / 网址），右键菜单、下拉菜单、灯箱工具栏同一份 |
| 右键菜单 | 每条消息一个 radix 菜单；侧栏、灯箱、预览、输入框胶囊、下载条没有；Electron 无原生菜单 | 通用的对象右键菜单面（目标层 → 选区层 → 调用方层），消息菜单是它的一个用法；可编辑区与纯文字由宿主原生菜单兜底 |
| 添加到对话 | `ReferenceBridge`（`workspace-references/reference-bridge.tsx`）只收 file/ref/skill/quote；图片只能经输入框收 `File` 字节；不满足条件时浮条静默消失（`selection-toolbar.tsx:85`） | `components/add-to-conversation/` 一条通道：收胶囊与图片；用不了时入口不出现；所有入口叫「添加到对话」 |
| 选区 | 浮条只有「摘录」，右键选区只有「复制」；对话摘录不带来源；diff、读文件、网页、MCP 结果不可摘录 | 浮条「复制 · 摘录 ⌘L」；右键选区同两项；摘录带来源；工具结果正文均可摘录 |
| 与系统互通 | 宿主只有 reveal / openExternally / quickLook / thumbnail（`host-contract.ts`） | 新增 `files.copy`（文件本身进剪贴板）、`files.saveAs`（原生存储为）、`files.startDrag`（拖到访达/其他应用），网页右键菜单与 `browser.onPageQuote` |

### 行为账

- **不变**：点击打开的去处（`useOpenLink`）；文件出口的可运行文件确认；摘录 8000 字上限；工作区一致才可添加工作区引用；输入框胶囊的文本语法向后兼容（新增属性可选）。
- **有意改变**：
  1. 选中文字的动作叫「摘录」，浮条多一个「复制」，右键选区同两项。三个入口（浮条、⌘L、右键）都先弹批注框（可留空），回车连同批注加进输入框、光标随之进入；批注也能点开摘录条再改。
  2. 摘录或添加不了时这一项不出现，不置灰也不解释。摘录单条最多 8,000 字，一条消息合计最多 20,000 字，超了不收、不截断；用户已经动手却没加成时（批注写到一半摘录满了、粘贴进来放不下）才告知结果。选中什么就是什么：复制与摘录只取高亮的部分，不补没选的列名与整行，粗体、链接、公式、代码照样保留；浮条、⌘C 与右键的复制完全一样。图片与文字不混在一起：选中的内容里有图片时只有「复制」，复制回复只有文字。
  3. 所有图片（交付、工具结果、用户附件、回复正文、输入框、灯箱）同一组动作：查看 · 复制图片 · 另存为 · 作为图片添加到对话· 有对应文件时再给文件那一组。
  4. 所有文件形态（交付胶囊、产出侧栏、输入框与消息里的 `<file>` / `<ref>` 胶囊、下载条、预览、文件树、工具结果路径）同一组动作：打开 · 添加到对话 · 复制 ▸（文件本身 / 绝对路径 / 相对路径 / 文件名）· 另存为 · 打开方式 ▸ · 在 Finder 中显示；可拖到访达，拖进输入框即添加到对话。
  5. 添加到对话保留行号 / 页码。
  6. 摘录带来源：是什么（回复、用户消息、工具结果、终端输出、网页）与属于哪个会话（别的会话才写编号，如 `reply in session 501`），模型都看得到。来源由内容自己声明，不按消息气泡推断（`lib/text-selection/excerpt-origin.ts`）。界面只标来自别处的：本会话的回复、我的消息、工具结果不标，别的会话写它的名字；文件、网页、别的会话可点回原处。
  7. 内置浏览器：网页右键（复制、复制链接、复制图片、摘录、后退前进刷新）；下载条用文件动作。
  8. 交互终端：选中文字出浮条、⌘L；右键多「复制全部输出」「摘录」。
  9. 已发送用户消息：「再次编辑」（内容复制回输入框，不撤回）、「存为常用提示词」。
  10. 工具卡：diff、读文件、网页、MCP、子 Agent 结果可复制、可摘录；回合改动卡的路径可点、有菜单。

### 消费方

- 消息右键菜单（`components/conversation/context-menu/*`）改为对象右键菜单面的一个用法，`target-menu-items.tsx` 并入 `ObjectMenuItems` 后删除。
- 文件树、文件搜索、面包屑、交付胶囊「⋯」改用 `ObjectMenuItems`；`components/files/file-entry-menu-items.tsx` 被取代后删除。
- 所有 `useReferenceBridge` 调用方改为 `useAddToConversation`（已机械改名）。
- 选区来源（对话、文件阅读器、PDF、终端阅读器、交互终端）共用 `SelectionToolbar` 与 `activeSelection.startComment()`。
- 胶囊语法前后端（`lib/assistant/capsules/capsule.ts`、`apps/backend/app/models/message_context/capsules/grammar/`、`contract/capsule-grammar-cases.json`）同步加 `quote` 的来源属性。
- E2E 假宿主（`tests/e2e/fake-desktop-host.ts`）随契约补新方法。

## 【链路复用】

- 直接复用：`useOpenLink`（`components/links/use-open-link.ts`）打开；`writeClipboard` / 复制图片（`lib/clipboard.ts:27,41`）；`fileExits`（`lib/desktop-host/file-exits.ts:32`）；`FileScope.entryCapsule / copyablePaths`；`useTextSelection` + `SelectionToolbar`；`ComposerImageSink`（`components/composer/assistant-composer-attachments.ts`）；`recoverComposerDraft`（再次编辑）；`browser.freeze`（截图）；收藏提示词 store。
- 改造后复用：`ContextTarget` → `ObjectTarget`（已改名，加图片名等字段）；`FileEntryActions` 扩出复制文件、另存为、拖动路径，并与图片、网址动作合成 `ObjectActions`；`ReferenceBridge` → `AddToConversation`（已改名），`add` 接受图片项、`canAdd` 决定入口出不出现；`activeSelection` 记归属者的打开评论框入口（已加 `startComment`）。
- 无可复用：系统文件剪贴板、存储为对话框、系统拖动、网页右键菜单——宿主里查过 `electron/main/files/file-actions.ts`、`electron/main/browser/`，均无。

## 【选定路线】

结构化改造：先收口「对象 → 动作」这一个事实源，再让每个内容面只登记对象、不写菜单。

被否方案：
- 各面就地补按钮与菜单（补丁式）：同一动作写十几份，下一次加对象仍要各面同步，正是现状问题的来源。
- 全局单一右键监听（document 级）：对话消息层的事实（撤回、分叉）需要消息作用域，全局监听只能反向查 DOM，层次与作用域更难说清；采用「对象右键菜单面」组件，由各内容面包住自己的根元素。
- 拖进输入框另做应用内 HTML5 拖放协议：系统拖动（`startDrag`）落到自己的窗口同样得到带路径的 `File`，输入框现有的文件接纳就能处理；只需把工作区内路径换成 `<ref>`，不另造一套。

## 【协作与验收】

### 工作包（写入范围互不重叠；同一文件同一时刻只有一个负责人）

**第一批（地基，并行）**

| 包 | 职责 | 写入范围 |
|---|---|---|
| H 宿主 | `files.copy/saveAs/startDrag` 三平台实现与入参校验；主窗口原生编辑菜单；网页右键菜单与 `browserPageQuote` 推送；preload；`lib/desktop-host/` 渲染侧封装；假宿主 | `electron/**`、`lib/desktop-host/**`、`tests/e2e/fake-desktop-host.ts`、宿主相关单测 |
| O 对象动作 | `ObjectActions`、对象右键菜单面、`ObjectMenuItems`、悬停「⋯」、拖动 hook；迁移消息菜单、文件树、搜索、面包屑、交付胶囊与方块；添加到对话保留行号 | `lib/object-actions/**`、`components/object-actions/**`（新）、`lib/files/file-entry-actions.ts`、`components/files/**`、`components/conversation/context-menu/**`、`components/conversation/tools/reply-presentation/**`、相关单测与 e2e |
| I 添加到对话与选区 | `AddToConversation` 收图片；浮条「复制 · 摘录」与批注框；摘录来源（前后端语法）；文件摘录可点回；输入框接收拖入的工作区路径换 `<ref>`、接收图片项 | `components/add-to-conversation/**`、`components/text-selection/**`、`lib/text-selection/**`、`components/conversation/quotes/**`、`components/composer/**`（胶囊菜单除外，见 C）、`lib/assistant/capsules/**`、后端胶囊语法与用户输入服务、相关测试 |

**第二批（各内容面接入，并行，依赖第一批契约）**

| 包 | 职责 | 写入范围 |
|---|---|---|
| G 图片 | 灯箱工具栏与右键、回复正文本地图片（灯箱 + 对象）、用户消息图片、输入框图片卡动作 | `components/image/**`、`components/ui/image-lightbox.tsx`、`components/markdown/**`、`components/conversation/thread/user-message-images.tsx` 等图片组件 |
| T 工具卡 | diff / 读文件 / 网页 / MCP / 子 Agent 结果的复制与可摘录登记；回合改动卡路径；工具结果图片带文件 | `components/conversation/tools/**`（reply-presentation 除外）、`components/conversation/turn/**` |
| P 面板 | 产出侧栏、预览面板内容右键与图片预览、下载条、内置浏览器面板（`onPageQuote` 路由）、交互终端（浮条、复制全部）、文件树拖出 | `components/conversation-aside/**`、`components/outputs/**`、`components/workspace-files/**`、`components/local-files/**`、`components/browser/**`、`lib/browser/**`、`components/terminal/**`、`lib/terminal/**` |
| C 消息与胶囊 | 输入框与消息里的 `<file>`/`<ref>`/Skill 胶囊可打开、有菜单；已发送消息「再次编辑」「存为常用提示词」；消息里的引文块可摘录、来源可点 | `components/composer/token-chips.tsx`、`components/workspace-references/**`、`components/conversation/thread/**`（图片组件除外）、`components/conversation/context-menu/message-menu-items.tsx`（O 交付后） |

**第三批**：独立对抗测试（只写测试）→ 集成回归与视觉基线重录（主 Agent）→ 典型用户角色评审（只读走查 + 截图）→ 打磨。

### 覆盖

| 需求 / 不变量 | 链路与契约 | 测试或观测 |
|---|---|---|
| 同一对象处处同一组动作 | `ObjectActions` 单一来源；各面只登记 `ObjectTarget` | 单测：各对象种类的动作表；守卫：点击打开对象的组件必须登记对象（扩大现有 `object-target-registration-guard` 扫描范围） |
| 右键菜单分层 | 对象右键菜单面 | e2e：消息、侧栏、灯箱、预览、胶囊、下载条右键 |
| 添加到对话：图片、行号；摘录：批注、上限 | `AddToConversation.add/canAdd` → 输入框接收 | 单测 + e2e：各入口加入后输入框内容；用不了时不出现 |
| 摘录来源前后端一致 | 胶囊语法契约 json | 前端单测 + 后端 `pytest` 的跨语言用例 |
| 宿主新能力 | IPC 入参校验 → 平台实现 | 单测：入参校验、平台剪贴板格式；e2e：假宿主记录调用 |
| 视觉 | 菜单、浮条、灯箱工具栏、胶囊 | `npm run test:e2e:visual`，改动处重录基线并逐张审图 |

未覆盖：真实 Electron 窗口里的系统拖动、系统剪贴板粘贴到访达、原生菜单（本机不弹可见窗口，见用户约定）；由宿主单测覆盖参数与平台格式，交付时标为未实机验证。

### 收敛

每包完成证据：改动文件清单、`tsc` 与相关单测 / e2e 命令及结果。复核同一问题最多两轮，超出由主 Agent 接管。

## 【改动账本】

- 精简：`components/conversation/context-menu/target-menu-items.tsx`、`components/files/file-entry-menu-items.tsx` 并入对象菜单后删除；各面手写的图片 / 文件菜单项删除；浮条静默隐藏分支删除。
- 新增：`lib/object-actions/`、`components/object-actions/`、宿主三条文件通道与网页右键菜单、摘录来源属性。
- 目录与命名：`lib/context-menu/context-targets.ts` → `lib/object-actions/object-targets.ts`（对象登记与对象动作同一能力域）；`components/workspace-references/reference-bridge.tsx` → `components/add-to-conversation/add-to-conversation.tsx`（它是所有来源添加到对话的通道，不只工作区引用）。
- 规模与方向：中到大，新增为主。

## 【刻意不做】

- 往当前看不到的会话里静默插入：容易插错会话；网页右键加入对话时标签所属会话不在前台，提示用户切过去，不暗中写草稿。
- 用户的网页截图与「添加网址到对话」入口：用处不大，已去掉；Agent 的截图工具不受影响。
- 网页里的摘录不弹批注框：网页画面盖在应用界面之上，会把它挡住；文字直接进摘录条，点开可以写批注。
- 对外分享链接、对话内查找：与对象流转不是一件事。
- 真实桌面窗口的冒烟（desktop-smoke）：会弹出可见窗口，需用户在场时再跑。
- 输入框里待发图片的对象动作：那是用户刚放进来的素材，原件就在用户手里；「添加到对话」对它是重复动作，复制或另存几乎无需求。
- 读文件、MCP 文本结果的复制与摘录：读文件的展示契约按设计不带正文，「打开」后在文件阅读器里复制、摘录；MCP 文本当前不在展示契约里，界面根本不显示，先要决定是否把外部不可信内容展示给用户，属于工具结果展示议题，不在对象流转里顺手加。
- 文件预览里的图片不再套灯箱：预览本身就是放大查看，缩放、右键与「更多」已是完整动作。