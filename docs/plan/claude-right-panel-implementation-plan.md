# 右侧内容面板：实现方案与测试验收方案

> 2026-12-04。需求文档 `docs/plan/claude-right-panel-requirements.md` 只作参考。本文是**一次交付**的完整方案，**尚未实施**。
> 路径默认相对 `apps/desktop/`。截图像素都是 @2x，文中尺寸写的是 CSS px（像素值 ÷ 2）。
> 证据来自 5 个只读调研方向（布局外壳、浏览器、文件、后台任务与提议、测试设施），关键论断已抽查原文。

## 0. 一句话方案

右侧现在有两层「选哪个」：停靠区在浏览器、文件、工作台三者里选一个；工作台里再有一条二级标签条。两层合成一条**按会话存放的顶层标签条**。

- 标签只是**定位器**，内容事实各回各的主人：网页归宿主，文件归工作区，看板阅读状态归会话，提议编辑态归草稿。
- 当前会话已开的内容**常驻挂载、按可见性隐藏**。「是否可见」由停靠区一处推导，经 context 交给内容；内容自己在几何读数处做 DOM 自检。
- 外壳只写**一份**，视觉按 Claude 截图复刻。「工作台」这个概念整体删除。

---

## 1. 设计决定

| # | 决定 | 为什么（体验 / 工程） |
|---|---|---|
| D1 | **每个网页就是一个顶层标签**，取消浏览器面板内的网页标签条 | 少一层点击。关网页标签就是关网页，不会「关了入口网页还在」。网页标签从宿主镜像**投影**出来，不复制 |
| D2 | **标签组按会话（聚焦的对话 Session）存放**；开合与铺满全局，宽度是全局偏好 | 网页、看板、提议本来只属于一个会话，按会话存放就不会在别的会话留下失效入口。文件标签只是入口，内容仍按工作区 |
| D3 | **面板只在对话页显示**；去配置页、观测页时隐藏，状态保留 | 面板里的东西都属于会话。现在浏览器在配置页也显示、文件却不显示（`components/layout/use-dock-panels.ts:43-47`），两套规则并存 |
| D4 | 页头入口改为：**终端、会话侧栏、面板开关**；文件夹、工作台与地球按钮删除 | 多标签后，「打开某一种内容」的开关和「收起面板」互相冲突。网页已是面板里的标签，地球只是重复入口，它的「Agent 在用浏览器」提醒一并删除：面板展开时标签图标已说明，收起时不打扰。面板开着时，页头开关不渲染，面板自己的收起按钮在同一位置、同一图标 |
| D5 | 菜单里「浏览器」= 新开空白页（已有未导航的空白页时激活它）；「文件」「后台任务」已开则激活 | 已有的网页本来就在标签条上，用户不需要一个「去浏览器」的动作 |
| D6 | 切换标签、收起再展开、铺满再还原、去配置页再回来：**内容不重建**；铺满在切换标签时保持；关掉最后一个标签显示选择页 | 现在这四种操作都会整块卸载（`components/layout/app-layout.tsx:439-450`），阅读状态全部丢失 |
| D7 | 网页「打开」按钮只在该网页属于本会话的标签条时出现（`displaySessionId === 聚焦会话`） | 分叉继承历史里的卡片可能指向来源会话的网页；不能悄悄把面板切到别处 |
| D8 | **跨会话切换时**：标签组、激活项、看板处在列表还是哪个子会话详情、文件阅读位置都恢复；**看板列表与子会话详情的像素滚动位置不跨会话恢复** | 同一会话内常驻挂载，滚动位置精确保留。跨会话时，会话页本身就会重挂（主对话同样回到底部、没有滚动恢复）；子会话快照重新订阅后窗口会重新划定（`transport-frame-store.ts:376-381`），像素位置不可靠。阅读锚点应和主对话一起设计一次，见【刻意不做】 |

## 2. 用户路径（终态）

| # | 动作 | 结果 |
|---|---|---|
| 1 | 面板收起时点页头最右的面板开关，或按 `toggleDock` | 展开，显示本会话上次的激活标签；本会话没有标签时显示选择页 |
| 2 | 选择页点「文件」 | 出现「文件」标签并激活 |
| 3 | 点 `+` | 弹出菜单：浏览器、文件；分隔线；后台任务。已开的项再选只激活 |
| 4 | 菜单选「浏览器」 | 新开空白页并成为顶层标签「新标签页」，焦点在地址栏 |
| 5 | 在标签之间切换 | 不重建。网页画面在宿主里；文件树、预览、PDF 页、表格滚动、看板列表滚动与开合、子会话详情及其滚动都保持 |
| 6 | 关「文件」或「后台任务」标签 | 只移除入口；再打开时阅读状态还在（文件状态在工作区 store，看板视图在看板视图 store） |
| 7 | 关网页标签（悬停出现的 ×，或中键） | 关闭这个网页（宿主 `close`）。关掉的是 Agent 开的网页时，宿主照旧把「用户关闭」记进标签日志（`electron/main/browser/browser-host.ts:336-341`） |
| 8 | 关掉最后一个标签 | 回到选择页，面板不收起 |
| 9 | 点面板右上角收起 | 面板隐藏（内容仍挂着）；页头出现面板开关 |
| 10 | 点铺满（有标签或在选择页都能点） | 面板占满对话列，左侧栏保留；对话主体（含底部终端）`hidden`、不卸载；铺满按钮变成「显示会话」。铺满时关掉最后一个标签或切到没有标签的会话（路径 8、13），面板保持铺满、「显示会话」仍在 |
| 11 | 铺满且侧栏收起 | 面板头部左端出现侧栏开关与新会话（与页头同位置），mac 上给红绿灯让位。这同时修掉现有缺陷：铺满后侧栏开关消失、mac 头部压在红绿灯下 |
| 12 | 拖动面板左边线 | 调宽度，所有内容共用一个宽度 |
| 13 | 侧栏切到同工作区另一会话 | 面板开合与铺满不变，显示那个会话的标签组，没有就显示选择页。两个会话都开着「文件」时，文件内容不重挂（按工作区共用一个实例） |
| 14 | 切回原会话 | 标签组、激活项恢复；看板回到原来的列表或子会话详情（滚动见 D8） |
| 15 | 切到另一个工作区 | 同 13；「文件」显示该工作区的文件 |
| 16 | 看板点子 Agent 行 | 进入只读子会话详情，返回行为「‹ 标题」 |
| 17 | 详情点 ‹ | 回列表，列表滚动保持（列表常驻） |
| 18 | 看板点命令行 | 在列表内展开 |
| 19 | 停在详情时任务继续更新或结束 | 实时更新，不跳走 |
| 20 | 从侧栏摘要卡、时间线调用行、「打开子 Agent」等进入 | 展开面板，激活「后台任务」，进入对应详情或定位对应行 |
| 21 | 提议卡点「在面板中审阅」 | 打开或激活该提议的顶层标签（标题「配置变更 · …」） |
| 22 | 正在看的子会话或提议所属会话被删 | 详情回列表；提议标签移除 |
| 23 | Agent 新开网页（本会话或它委派的子 Agent） | 标签条末尾出现，**不激活、不展开**，页头不提醒；子 Agent 的网页标签带 Agent 标记 |
| 24 | 网页里弹出新窗口（`openerId` 指向当前激活网页） | 跟到新标签；关掉它回到来源。只有来源正被看着时才跟（不抢焦点） |
| 25 | 去配置页或观测页 | 面板隐藏，回来原样 |
| 26 | 底部终端 | 行为不变，不进菜单、不进标签条 |

## 3. UI 逐图对照与落地

### 3.0 全局外壳

| 要素 | Claude | Cosir 现状 | 落地 |
|---|---|---|---|
| 形态 | 贴边到窗口顶，与对话区之间只有 1px 竖线；无圆角、无阴影、无外边距 | 浮动卡片 `dock-panel`（`styles/globals.css:253-257`），外留 8px（`components/ui/panel-dock.tsx:43-44`） | 新外壳 `<aside>`：`bg-background border-l border-border`，不用 `dock-panel`、不经 `PanelDock`（底部终端继续用 `PanelDock`） |
| 拖宽 | 竖线可拖 | 缝里的手柄 | 复用 `PanelResizeHandle`。绝对定位在左边线上，**只向对话区一侧伸出 6px**（原生网页视图叠在 DOM 上，热区伸进面板一侧会被网页吃掉指针），**从标题栏一行之下（`top-14`）开始**（标题栏一行被拖动区占用，按下会变成拖窗口）。悬停时竖线换成 `--ring` 色 |
| 头部 | 约 48px，底线贯穿；与对话页头同一行 | `PANEL_HEADER_CLASS` 为 h-11 无底线（`components/ui/panel-tokens.ts:9`）；页头 h-14（`components/layout/page-header.tsx:34`） | 新 token `DOCK_HEADER_CLASS = "app-drag-region flex h-14 shrink-0 items-center gap-1 border-b"`。**56px 是有意偏离 Claude**（另一处见 §3.2 选择页的头部）：这样两侧底线对齐，mac 红绿灯（`electron/main/window.ts:39` y=22）居中也成立。左内边距 12px，铺满且侧栏不可见时为 `max(1rem, --titlebar-inset-left)`；右内边距 `max(1rem, --titlebar-inset-right)`，与页头同值，收起按钮因此与页头开关精确重合 |
| 选中标签 | 白底、1px 边框、极淡阴影，圆角约 8，高约 36，左右约 12，图标 16，图文间距 8，文字 14 | `panelTabClass`：h-8、text-xs，选中只换 `bg-muted` | 新增 `dockTabClass`：`h-9 rounded-lg px-3 gap-2 text-sm border`。选中 `bg-background border-border shadow-xs text-foreground`；未选中 `border-transparent text-muted-foreground`；悬停 `bg-muted/60 text-foreground`。`panelTabClass` 保留给终端标签（`components/terminal/terminal-tab-bar.tsx:80`；文件阅读标签已删除，文件浏览器一次只看一个文件） |
| 标签间距 | 约 4px | — | `gap-1` |
| 关闭 | 截图里没有常驻 × | 常驻 × | 悬停或键盘聚焦时，× 出现在标签右端，压在渐隐的文字上，标签宽度不变；支持中键关闭；`Delete` 键关闭聚焦的标签 |
| 截断 | 文字右端渐隐 | 省略号 | 最大宽度 224px，`mask-image` 右端渐隐 |
| 网页标签图标 | 地球 | — | 弹窗待答 > Agent 正在操作 > 加载中 > 站点图标（沿用 `components/browser/browser-panel.tsx:80-86` 的优先级）。子 Agent 的网页另加小 Bot 角标，悬停提示「由〈子 Agent 名〉打开」 |
| `+` | 紧跟最后一个标签，图标 16，热区约 32 | — | `size-8 rounded-md`，菜单打开时 `bg-muted` |
| 右侧按钮 | 内容动作、铺满 ⤢、收起（PanelRight） | 各面板各写一份 | 内容动作插槽（本期只有网页的「在系统浏览器中打开」，若已有；没有就空）、铺满、收起。`size-8`，图标 16 |
| 铺满态 | 「⤡ 显示会话」文字按钮 | 图标 | `Button variant="ghost" size="sm"`，`Minimize2Icon` 加文字 |
| 标签溢出 | — | — | 标签条横向滚动，激活项自动 `scrollIntoView`。Windows 下最窄时：最小宽 360 − 138 = 222px |
| 颜色 | 浅色 | token 齐全（`globals.css:128-225`） | 只用 token，暗色自动得到 |

### 3.1 图 1（红框）：后台任务 · 子 Agent 详情

| 要素 | Claude | 落地 |
|---|---|---|
| 返回行 | 「‹」加标题，约 44px，左约 20px，15px 常规字重，无底线 | 现在是 `h-10 border-b`、`text-sm font-medium`（`components/workbench/background-tasks/background-tasks-surface.tsx:198-207`）。改为 `h-11 px-3`，去掉底线，‹ 用 ghost `size-7`，标题 `text-[15px]`；「只读 · 属于其他会话」与停止按钮放右端 |
| 正文 | 独立滚动，左右约 20px | 仍是 `ReadonlyThread`；只把内容列左右内边距对齐到 20px，消息样式不改 |
| 滚动 | 切走再回来保持 | 同一会话内常驻挂载即保持（D8） |

### 3.2 选择页

| 要素 | Claude | 落地 |
|---|---|---|
| 头部 | 只有 `+` 与收起 | `+`、铺满、收起。**铺满与收起是有意偏离 Claude**：它们是停靠区的常驻控件，只随开合与铺满变、不随有没有标签变。铺满跨标签、跨会话保持（D2、路径 13），按标签显隐会凑出「面板铺满、对话区藏着、却没有还原入口」 |
| 列表 | 一列居中，行约 44，图标 18，文字 15，快捷键右对齐灰色 | `DockContentPicker`：`w-72 mx-auto`，在内容区垂直居中略偏下（`mt-[30vh]` 量级，按截图调到列表首行 y≈52% 处）；行 `h-11 gap-3 rounded-lg px-3 text-[15px]`，悬停 `bg-muted/60`；快捷键用 `Kbd`（`components/ui/kbd.tsx`）与 `shortcutLabel` |
| 条目 | Claude 有 7 项 | 浏览器、文件、后台任务。浏览器在没有桌面宿主时置灰，悬停提示说明原因 |

### 3.3 `+` 菜单

Radix `DropdownMenu`，经 Portal 挂到 `#root` 之外。这样能自动 no-drag（`globals.css:341-344`），浏览器原生画面也会因此冻结帧（`lib/browser/overlay-watch.ts`）。

- 容器：`MENU_CONTENT_CLASS` 加 `rounded-2xl p-1.5`。
- 行：`MENU_ITEM_CLASS` 加 `h-8 gap-3`，快捷键右对齐。
- 分组：「浏览器、文件」一组，分隔线，「后台任务」。
- 选择页与菜单共用一份内容目录 `components/dock/dock-content-catalog.tsx`。

### 3.4 网页

工具行沿用 `BrowserView` 的后退、前进、刷新、地址栏（`components/browser/browser-view.tsx:112-131`）。
- 工具行改为 `h-10 border-b px-2`；地址栏 `h-8 rounded-lg bg-muted`，聚焦时 `ring` 描边。
- 选元素、开发服务器、⋯ 不做。
- `NewTabPrompt` 删除：没有网页就没有网页标签，空白页的地址栏承担这个职责。

### 3.5 文件

原头部（目录开关、预览标签条）降为面板内第二行工具行，`h-10 border-b`。树仍在左，这是内容的内部布局，不属于外壳。

### 3.6 后台任务列表

分段标题对齐：`text-sm`、灰字、失败数用 destructive 色、行高 36px。垃圾桶不做（Cosir 没有「清除已结束」这个事实）。

### 3.7 铺满

同一个 `<aside>` 节点只切换宽度样式（`flex-1`），不换外壳，内容不重挂。`main` 加 `hidden`（`app-layout.tsx:327-328` 的现有做法）。

---

## 4.0 路径与术语（铁律二）

### 4.0.1 现状的术语冲突（证据）

| 词 | 现在指 | 冲突 |
|---|---|---|
| 工作台 / workbench | ① 右侧「后台任务 + 配置变更」容器（`components/workbench/`、`lib/workbench/`）② 底部终端（`components/terminal/terminal-workbench.tsx`、`lib/terminal/terminal-workbench-store.ts`、aria「终端工作台」、后端 `app/service/terminal/terminal_workbench_service.py`） | 一个词两个概念。底部终端自己又同时叫「panel」（`TERMINAL_PANEL_HEIGHT`、`use-terminal-panel-height.ts`），一个概念两个词 |
| dock | ① 右侧停靠区（`lib/layout/dock-store.ts`、`dock-frame.tsx`）② 任意边的布局槽（`components/ui/panel-dock.tsx`，右侧与底部终端都在用） | 改造后右侧不再用 `PanelDock`，它只剩底部终端一个使用者，名字却说是「dock」 |
| panel | 浏览器面板、文件面板、工作台、终端面板、会话侧栏面板、配置页的各个 panel | 改造后浏览器和文件不再是独立面板，`browser-panel.tsx`、`workspace-files-panel.tsx`、`lib/browser/panel-store.ts` 的名字就说错了 |
| tab | 停靠区标签、浏览器宿主标签（`BrowserTab`）、文件阅读标签、终端标签 | 本身不冲突，但「网页」在宿主契约里一律叫 browser tab，新代码不能再起「web page」第三个名字 |

### 4.0.2 术语表（改造后，全仓同一概念同一个词）

| 中文（文档、文案） | 代码词 | 指什么 | 不再用 |
|---|---|---|---|
| 停靠区（界面文案「右侧面板」） | `dock` | 右侧整块：头部（标签条、`+`、铺满、收起）加内容 | 工作台、`DockFrame` |
| 停靠区标签 | `DockTab` / `DockKey` | 顶层标签，只是定位器 | 工作台标签 |
| 浏览器标签（文案「网页」） | `browser tab` | 宿主的一个网页；在停靠区里就是一个停靠区标签 | web page、浏览器面板 |
| 文件浏览器（标签文字「文件」） | `workspace-files` | 文件浏览与阅读；沿用仓里已有的说法（`file-browser.json`、浏览器忽略设置） | 文件面板 |
| 后台任务看板 | `background-tasks` / `board` | 会话交出去的工作列表及子会话详情 | 工作台看板 |
| 配置提议审阅 | `configuration-proposal-review` | 一次配置提议的深度审阅 | 工作台「配置变更」 |
| 终端面板 | `terminal panel` | 底部终端 | 终端工作台、`TerminalWorkbench` |
| 会话侧栏 | `conversation aside` | 对话画布上的摘要卡 | （不变） |
| 侧栏 | `sidebar` | 最左侧会话列表 | （不变） |
| 工作台 | — | **删除**（README 的产品品牌用语除外） | — |

### 4.0.3 终态目录（新增 ＋、改名 →、删除 −；只列本次涉及的）

```text
apps/desktop/lib/
  dock/                                          ＋ 停靠区状态层
    dock-store.ts                                ← lib/layout/dock-store.ts（重写）：开合、铺满、按会话的标签组
    dock-tab.ts                                  ＋ DockKey 与停靠区标签类型
    dock-tab-projection.ts                       ＋ 纯规则：浏览器标签投影、物化、关闭后的激活项
    dock-actions-context.tsx                     ← lib/workbench/workbench-context.tsx：绑定聚焦会话的打开动作
    dock-content-visibility.tsx                  ＋ 「这块内容此刻是否可见」的 context
  browser/
    browser-tab-follow.ts                        ← panel-store.ts：弹出页跟随、关闭回来源（纯规则）
    browser-badge.ts / host-state-store.ts / open-tab.ts / overlay-watch.ts   删除 / 保留
  background-tasks/
    board-view-store.ts                          ＋ 看板看哪个子会话、一次性定位意图（按所属会话）
    background-tasks-store.ts / board-items.ts   保留
  terminal/
    terminal-panel-store.ts                      ← terminal-workbench-store.ts
  layout/
    preferences.ts                               改：dockWidths → dockWidth
    dock-store.ts                                − 
  workbench/                                     − 整个目录

apps/desktop/components/
  dock/                                          ＋ 停靠区界面
    dock.tsx                                     ＋ 外壳：<aside>、边线拖宽、头部、内容（取代 DockFrame 与 Workbench 外框）
    dock-header.tsx                              ＋ 头部：侧栏开关（铺满时）、标签条、+、内容动作、铺满、收起
    dock-tab-strip.tsx                           ＋ 顶层标签条
    dock-add-menu.tsx                            ＋ + 菜单
    dock-content-picker.tsx                      ＋ 空选择页
    dock-content-catalog.tsx                     ＋ 可添加内容的目录（菜单与选择页共用，含图标与快捷键）
    dock-contents.tsx                            ＋ 按标签挂载、常驻、隐藏，每块内容各一层崩溃边界
    dock-toggle-button.tsx                       ＋ 页头的停靠区开关
    dock-tokens.ts                               ＋ 头部与标签的样式 token
    use-dock-layout.ts                           ← components/layout/use-dock-panels.ts（重写）：宽度、可见性、快捷键
  browser/
    browser-tab-content.tsx                      ← browser-panel.tsx：一个浏览器标签的工具行、弹窗条、视图、下载条
    browser-view.tsx / dialog-banner.tsx / download-bar.tsx / agent-activity-bar.tsx   保留（view 加 visible）
  workspace-files/
    workspace-files-surface.tsx                  改：外框与头部按钮删除，原头部降为工具行
    workspace-files-panel.tsx                    − （懒加载并入 dock-contents.tsx）
  background-tasks/
    board-row.tsx                                保留
    background-tasks-board.tsx                   ← workbench/background-tasks/background-tasks-surface.tsx 的列表部分
    board-child-session.tsx                      ← 同文件的 ChildSessionView：子会话详情与返回行
    board-session-thread.tsx                     ← workbench/background-tasks/agent-run-surface.tsx
  configuration-proposal-review/                 ← workbench/configuration-proposal/（4 个文件原名搬入）
  terminal/
    terminal-panel.tsx                           ← terminal-workbench.tsx
    terminal-panel-slot.tsx                      ← components/ui/panel-dock.tsx（只剩底部一个使用者，去掉右侧分支）
    use-terminal-panel-height.ts                 保留
  layout/
    dock-frame.tsx                               −
    use-dock-panels.ts                           −
  workbench/                                     − 整个目录

apps/backend/app/
  service/terminal/user_terminal_service.py      ← terminal_workbench_service.py（UserTerminalService：
                                                   用户新建、关闭终端的 HTTP 用例；AGENTS.md 称这类为「用户终端」）
  core/context/system_prompt_builder.py          改：模型可见文字 workbench → background tasks panel
apps/backend/tests/test_user_terminal_api.py     ← test_terminal_workbench_api.py
apps/backend/app/api/schemas/response/TerminalSessionsResponse.py ← TerminalWorkbenchResponse.py（与 terminal_sessions_api 同名）
```

### 4.0.4 每条新增与改名的两向检查

| 路径 | 正向检索（只凭需求词能找到） | 反向读出（只看路径能说出做什么、在哪层） |
|---|---|---|
| `lib/dock/dock-store.ts` | 「停靠区状态」→ lib 下 dock | 停靠区的状态 store |
| `lib/dock/dock-tab-projection.ts` | 「标签条里有哪些标签」→ dock 下 tab | 停靠区标签的投影规则 |
| `lib/dock/dock-content-visibility.tsx` | 「内容隐藏时暂停」→ dock 下 visibility | 停靠区内容的可见性 |
| `lib/browser/browser-tab-follow.ts` | 「弹出页跟过去」→ browser 下 tab follow | 浏览器标签的跟随规则 |
| `lib/background-tasks/board-view-store.ts` | 「看板在看哪个子会话」→ background-tasks 下 board view | 看板的视图状态 |
| `components/dock/dock-add-menu.tsx` | 「+ 菜单」→ dock 下 add menu | 停靠区的添加菜单 |
| `components/dock/dock-content-picker.tsx` | 「空面板选择页」→ dock 下 picker | 停靠区的内容选择页 |
| `components/dock/dock-contents.tsx` | 「切标签不重建」→ dock 下 contents | 停靠区各标签内容的挂载 |
| `components/browser/browser-tab-content.tsx` | 「网页标签里显示什么」→ browser 下 tab content | 一个浏览器标签的内容 |
| `components/background-tasks/board-child-session.tsx` | 「看板里的子 Agent 详情」→ background-tasks 下 child session | 看板中的子会话详情 |
| `components/background-tasks/board-session-thread.tsx` | 「子会话只读线程」→ background-tasks 下 session thread | 看板中订阅并显示一个会话的线程 |
| `components/configuration-proposal-review/` | 「审阅配置提议」→ configuration-proposal-review | 配置提议的审阅界面（对话里的卡片仍在 `conversation/tools/configuration-proposal/`） |
| `components/terminal/terminal-panel.tsx` | 「底部终端」→ terminal 下 panel | 底部终端面板 |
| `components/terminal/terminal-panel-slot.tsx` | 「终端面板拖高」→ terminal 下 slot | 终端面板的可调高度槽位 |
| `app/service/terminal/user_terminal_service.py` | 「用户新建终端」→ service/terminal 下 user terminal | 用户终端的用例层 |

### 4.0.5 跟着改名的标识（全仓 grep 后一次改完，不留别名）

- 快捷键 id：`toggleWorkbench` → `toggleDock`；新增 `openWorkspaceFiles`、`newBrowserTab`。
- 停靠区标签键：`browser-tab:<tabId>`、`workspace-files`、`background-tasks`、`configuration-proposal:<toolCallId>`。
- 会话订阅的 surface 取值：`"workbench"` → `"background-tasks"`。日志字段与 `tests/e2e/frontend-logs.ts` 同步。
- 日志事件：
  - `workbench_tab_closed` → `dock_tab_closed`
  - `workbench_board_opened` → `dock_background_tasks_opened`
  - `workbench_proposal_opened` → `dock_proposal_review_opened`
  - `terminal_workbench_request_rejected` → `user_terminal_request_rejected`
- 无障碍名：
  - `complementary「工作台」「文件」「浏览器」` → 一个 `complementary「停靠区」`
  - 「终端工作台」→「终端面板」
- 偏好：`dockWidths` → `dockWidth`。绿地项目，不兼容旧值。
- 测试文件：
  - `workbench-store.test` → `dock-store.test`
  - `browser-panel-store.test` → `browser-tab-follow.test`
  - `terminal-workbench-store.test` → `terminal-panel-store.test`
  - `workbench-boundaries.spec` → `dock-boundaries.spec`
  - `workbench-subagent.spec` → `background-tasks-detail.spec`
  - `workbench-agent-status.spec` → `background-tasks-agent-status.spec`
  - `browser-panel.spec` → `browser-tabs.spec`
  - `terminal-workbench.spec` → `terminal-panel.spec`
- 交付时跑一遍守卫：`git grep -i "workbench\|工作台" -- apps ':!README.md'` 必须为空。终端模块的命名统一后，这条才成立。

## 4. 实现方案（按 AGENTS.md 交付模板）

```text
【任务类型】功能改造（停靠区三选一 + 工作台二级标签 → 按会话的顶层标签条；外壳视觉重做；取消「工作台」概念）

〔功能改造〕
  现状 → 终态：
    现状
    - 停靠区三选一：lib/layout/dock-store.ts:13-29，只挂载一个面板，切换即卸载（app-layout.tsx:439-450）
    - 三套外框：DockFrame 给浏览器和文件用（components/layout/dock-frame.tsx:22-54）；Workbench 自己再拼一份
      PanelDock + Tabs（components/workbench/workbench.tsx:71-134），内部只挂激活标签（:128）
    - 工作台按工作区分桶（lib/workbench/workbench-store.ts:23），看板与提议的数据却只对聚焦会话存在：
      镜像由会话页写入、离开即清空（assistant.tsx:61-63、session-page.tsx:110-115）
    - 浏览器面板可以「钉」到子会话（lib/browser/panel-store.ts:19-36），钉上后父会话的网页看不见
    - 宽度按面板各记一份（lib/layout/preferences.ts:19-31）
    终态：事实与职责
    - 停靠区 store（lib/dock/dock-store.ts）：全局 {open, maximized}，加按会话的 {order: DockKey[], active}。
      标签只是定位器：
        browser-tab:<tabId>
        workspace-files
        background-tasks
        configuration-proposal:<toolCallId>
    - 网页标签的存在性只来自宿主镜像：order 只记顺序，渲染时由纯函数 projectDockTabs(order, browserTabs) 投影；
      新出现、还没进 order 的网页追加在末尾，每次写入时一并物化进 order。
      所以不存在「第二份网页列表」，也不会出现幽灵标签
    - 看板阅读状态（看哪个子会话、一次性定位意图）：lib/background-tasks/board-view-store.ts，按所属会话存放
    - 外壳只有一个：components/dock/dock.tsx。内容按标签挂载、常驻、隐藏（components/dock/dock-contents.tsx）
    - 内容是否可见：由停靠区一处推导，经 DockContentVisibleContext 下发
        条件：面板展开 && 这是激活标签 && 当前是对话页
    动机：消除两层选择与三套外框；修复「切换即丢状态」；让会话的东西按会话存放

  行为账：
    不变
    - 宿主拥有网页、下载、弹窗；同一时刻只挂一个原生视图（browser-host.ts:291-307）
    - 文件状态按工作区（workspace-files-store）；提议编辑态在 proposal-draft-store；命令展开在 disclosure store
    - 看板数据来源（board-items.ts:89-99）；子会话只读规则与停止权限
    - 铺满时 main hidden 不卸载；底部终端的入口、快捷键、行为
    - 链接解析与打开规则（use-open-link.ts）；本机地址进内置浏览器；工作区路径进文件
    - 「用户关闭了 Agent 的网页」进标签日志；Agent 开网页不展开面板
    - 删除会话或工作区时清理对应入口
    有意改变
    - 顶层标签条取代三选一与工作台标签条；网页成为顶层标签；钉会话概念删除
    - 标签组按会话存放（原按工作区）；面板只在对话页显示（原浏览器、工作台在配置页也显示）
    - 切换标签、收起、去配置页不卸载内容；铺满跨标签保持（原 dock-store.ts:25-26 会复位）
    - 关掉最后一个标签显示选择页（原 use-dock-panels.ts:45 会让面板整块消失）
    - 页头删掉文件夹、工作台按钮，新增面板开关；地球按钮与它的提醒删除，打开网页只经面板的 `+`、内容选择与快捷键
    - 一个宽度（原三份）；外壳贴边、带分隔线（原浮动卡片、不画线：panel-tokens.ts:5-9、app-layout.tsx:278）
    - 子 Agent 的网页显示在父会话标签条上（按 displaySessionId）
    - 下载按显示会话聚合（宿主给下载加 displaySessionId）
    - 「在工作台中审阅」→「在面板中审阅」；「工作台尚未就绪」提示删除（面板总能打开）
    - 模型可见文字里的 workbench 改为 background tasks panel
    - 铺满且侧栏不可见时，面板头部渲染侧栏开关（修复现有缺陷）

  消费方（全部）及改法：
    停靠区入口
    - use-open-workspace-path.ts:60 show("files") → dock.openWorkspaceFiles(sessionId)；调用者 use-open-link.ts:53、
      workspace-path-link.tsx:31、reference-chip.tsx:29、open-workspace-file-button.tsx:13、
      workspace-files-surface.tsx:58，接口不变
    - lib/workspace-files/navigation.ts:12-14（panel 一变就作废导航）→ 订阅 selectFilesVisible 由真变假
    - lib/browser/panel-store.ts（整文件删除）：
      · revealBrowserTab → dock.revealBrowserTab(tabId)，调用者 open-tab.ts:20、browser-page-view.tsx:34；
        后者另加 D7 条件
      · followTabChanges → lib/browser/browser-tab-follow.ts，纯规则：输入「当前激活的网页、前后两份列表」，
        输出应激活的网页；由 dock store 订阅 onBrowserTabsChange（host-state-store.ts:54-61）后调用
      · displayedTab 删除
    - lib/workbench/workbench-context.tsx（删除）→ lib/dock/dock-actions-context.tsx（useDockActions，
      绑定到聚焦会话）。使用者：
        background-tasks-card.tsx:74-91
        call-row.tsx:81、:132-142
        proposal-card.tsx:109、:199-202（文案改）
        use-open-session.ts:20-42（删掉「工作台尚未就绪」分支；委派会话 → openBackgroundTasks({focus})）
    - use-open-session.ts:28 setMaximized(false) → dock.restore()
    - use-workspace-actions.ts:179、:192（forgetSessions / forgetWorkspace）→ dock.forgetSessions、
      boardView.forgetSessions；工作区删除时 deletedSessionIds 已含其下会话
    布局
    - app-layout.tsx：
      · :37、:39-40、:50 的 import
      · :119-120、:156 workbenchWorkspace 只留给文件和 ReferenceBridge，改名 focusedWorkspace
      · :277、:463 WorkbenchProvider → DockActionsProvider
      · :320-326 has-[[data-dock-panel]]：只有展开的外壳带这个属性
      · :348-388 页头入口（D4）
      · :431-451 停靠区 → <DockPanel>
    - use-dock-panels.ts（删除）→ components/dock/use-dock-layout.ts（宽度、可见性、快捷键）
    - lib/layout/preferences.ts:16-31：DockPanel、DOCK_PANEL_WIDTH、dockWidths → dockWidth 一项
      {min 360, default 640, max 1600}；绿地项目，直接换字段
    - lib/keyboard/shortcuts.ts:104 toggleWorkbench → toggleDock（键位不变：mac mod+alt+b，other ctrl+shift+b）；
      新增 openWorkspaceFiles（mod+shift+f）、newBrowserTab（mac mod+shift+b，other 另选），最终键位以冲突单测为准
    浏览器
    - components/browser/browser-panel.tsx → components/browser/browser-tab-content.tsx：
      只渲染一个网页的工具行、弹窗条、未知操作提示、Agent 操作条、视图、下载条；
      agentRunning 改用 tab.sessionId 的运行状态（原用面板会话，:49）
    - browser-view.tsx：新增 visible 参数。不可见时 place(null)，并停掉 ResizeObserver 与弹层观察；
      可见时重新摆放（宿主保证乱序的旧 place(null) 不会误摘新视图：browser-host.ts:292-296）
    - lib/browser/browser-badge.ts、hooks/use-lingering.ts、components/ui/status-line.tsx：随页头提醒删除
    - lib/browser/host-state-store.ts:64-76 选择器：标签条用 useDisplayedBrowserTabs；注释改
    - 宿主：
      · electron/shared/host-contract.ts:104-121 BrowserDownload 加 displaySessionId
      · browser-host.ts:267 downloads.accept 从标签取值
      · host-contract.ts:128-131 与 apps/backend/app/tools/browser_runtime/tab_context.py:36-37 的注释改
        （删掉「面板显示仍按 sessionId」）
    文件
    - workspace-files-panel.tsx：去掉 DockFrame fallback，只留 Suspense
    - workspace-files-surface.tsx：
      · :116-147 外框与头部 → 第二行工具行
      · FileReadingTabs 的 Root 改为 surface 根元素（不再 display:contents）
      · useBrowserVisibility(id, visible)（:53）
      · useWatchedPaths 在不可见时不登记（:81-84）
    - hooks/use-element-size.ts:21-24：measure 里加 `if (!element.checkVisibility()) return`，隐藏时保留上次读数。
      它一处修好 surface 宽窄翻转、目录子树卸载、file-tree.tsx:271 的 height>0 卸载。
      其他调用方回归：conversation-aside、observer-results、workspace-tree
    - readonly-text-viewer.tsx:163-165 scroll 回调与 :201-207 kept：scrollDOM 不可见时不读 DOM，沿用 store 里的
      anchor（顺带修掉窄模式下阅读位置被写成第 1 行的现存问题）
    - lib/reading/rendered-anchor.ts:56-60：rAF 回调里自检可见性
    - pdf-preview.tsx:170-172：clientWidth > 0 才设 page-width
    - selection-toolbar.tsx:52：热键 enabled 加 visible；不可见时关闭浮条
    - media-preview.tsx：不可见时暂停播放
    看板与提议
    - components/workbench/background-tasks/* → components/background-tasks/
        background-tasks-board.tsx（列表与详情的切换、列表）
        board-child-session.tsx（子会话详情与返回行）
        board-session-thread.tsx（由 agent-run-surface.tsx 改名：订阅并渲染只读线程）
      focus 与 reveal 读 board-view-store；workspaceId 改为取聚焦会话的工作区（agent-run-surface.tsx:40-41）
    - components/workbench/configuration-proposal/* → components/configuration-proposal-review/；
      AwayFromSession 文案改为「正在载入」与「不在已载入的历史里，在对话中向上翻到它」两种
    - lib/assistant/transport/session-transport-connection.ts:38 surface "workbench" → "background-tasks"（取值与目录同词）；
      日志字段、tests/e2e/frontend-logs.ts:25-34 同步
    - 删除：lib/workbench/*、components/workbench/*、components/layout/dock-frame.tsx、lib/layout/dock-store.ts
    后端（模型可见文字）
    - apps/backend/app/core/context/system_prompt_builder.py:254、:260（docstring :244）「in the workbench」
      → 「in the background tasks panel」；若后端测试断言这段文字，同步修改
    文档
    - AGENTS.md:267 整条重写（停靠区）；:216 browser 一条删掉「面板」相关旧说法；
      :285「整行点击进后台任务面板」；:287「卡片或面板里的配置变更」
    - 前端注释中约 40 处「工作台」（调研清单在本文附录 A），随文件改动同步

【链路复用】
  直接复用
  - PanelResizeHandle（指针捕获、键盘、aria）用作边线热区
  - MENU_CONTENT_CLASS / MENU_ITEM_CLASS、TooltipIconButton、TitlebarAction、Kbd、shortcutLabel / withShortcut、
    useAppHotkey 登记
  - BrowserView 的摆放与冻结帧、overlay-watch；宿主 place 的乱序安全
  - host-state-store 的 useDisplayedBrowserTabs 与 onBrowserTabsChange（首份镜像 previous=null，不会误判为新标签）
  - followTabChanges 的规则（弹窗跟随、关闭回来源、显式选择优先）原样迁出为纯函数
  - workbench-store 的 openTab / withoutTabs（关闭后激活相邻）/ leaveDeletedFocus 规则迁入 dock-store 与 board-view-store
  - 看板、子会话视图、提议审阅三块 UI 原样搬家
  - 文件监听与可见性轮询的现成开关（useWatchedPaths 传 null；useBrowserVisibility 的 enabled）
  - DOM 可见性自检的先例：lib/virtual/measure-rendered-element.ts:27-30
  - 「hidden 不卸载」的先例：main 铺满（app-layout.tsx:328）、终端收起（terminal-workbench.tsx:154）
  改造后复用
  - DockFrame 与 Workbench 外框 → DockPanel。原调用方不再自带外框和头部按钮，只交出内容（和可选的头部动作）
  - BrowserPanel → BrowserTabContent，一页网页的内容，不再管标签与外框
  - useElementSize 加可见性自检：对所有调用方意味着「隐藏时尺寸冻结在上次读数」，
    比现在的 0 更符合各调用方的假设
  无可复用
  - 顶层标签条与选择页。查过四条标签条（浏览器、文件、工作台、终端），只共用 panelTabClass 样式，没有共用组件；
    视觉也与 Claude 不同

【问题清单】
  1. 原生网页画面不受 CSS 隐藏控制
     现象：BrowserView 只在卸载、或被弹层盖住时摘下画面（browser-view.tsx:65-94）；宿主只看矩形尺寸
     根因层级：契约。置信度：高
     解法：BrowserView 接收显式 visible 参数；非激活的网页根本不挂载 BrowserTabContent（它的状态只有地址栏草稿和冻结帧）
  2. 页头让位判据会误中隐藏的面板
     证据：app-layout.tsx:323 的 :has 匹配 display:none 的元素
     根因层级：局部。置信度：高
     解法：只有展开的外壳带 data-dock-panel
  3. 隐藏后尺寸变 0 的连锁反应（文件）
     a. 宽窄翻转导致目录子树卸载
     b. file-tree 卸掉 Tree
     c. CodeMirror 的 IntersectionObserver 触发 scroll 回调，把第 1 行写进阅读位置
     d. PDF 算出负比例
     根因层级：设计缺口（组件假设「挂载即可见」）。置信度：高（a、b、d）；中（c 依赖 CodeMirror 内部，
     node_modules/@codemirror/view/dist/index.js:7214-7233）
     解法：在几何读数处做 DOM 自检（见消费方「文件」）
  4. 隐藏期间后台工作与全局热键仍在
     - 文件监听：e2e workspace-files-integration.spec.ts:98-107 要求收起后订阅归零
     - 15 秒轮询（lib/workspace-files/visibility.ts:24）
     - 选区热键会把隐藏文件里的选区加进对话（selection-toolbar.tsx:52）
     根因层级：设计缺口。置信度：高
     解法：DockContentVisibleContext 交给这几个 hook
  5. 文件导航作废依赖 panel 字段
     证据：navigation.ts:12-14
     根因层级：契约。置信度：高
     解法：订阅 selectFilesVisible
  6. 单一崩溃边界会连带全部内容
     证据：app-layout.tsx:431-438
     根因层级：结构。置信度：高
     解法：外壳在边界外；每个内容各包一层 IsolatedRegion
  7. 铺满且侧栏不可见时侧栏开关丢失、mac 头部压在红绿灯下
     证据：app-layout.tsx:328 隐藏 main 后 SidebarControls 跟着消失；PanelDock 的 pl-2 小于红绿灯宽度
     根因层级：现存缺陷。置信度：高
     解法：面板头部在这种情形渲染 SidebarControls，并用安全区内边距
  8. 侧栏调宽手柄整高跨过标题栏一行，在 Electron 里顶部一段按下可能变成拖窗口
     证据：app-layout.tsx:296
     根因层级：同类出现点。置信度：中（推断，Playwright 测不到）
     处理：新面板热区从 top-14 开始；侧栏手柄同法修（同一根因，一并处理）
  9. 空白页判定有竞争
     现象：openUserTab 先 open 后 navigate（open-tab.ts:19-25）
     置信度：中
     解法：判定为 createdBy==="user" && !loading && url ∈ {"", "about:blank"}。两次点击之间的短暂空窗可接受
  10. 下载只按 sessionId
     现象：子 Agent 网页触发的下载在父会话看不到（host-contract.ts:104-121）
     根因层级：契约。置信度：高
     解法：宿主给下载加 displaySessionId

【选定路线】
  结构化改造。停靠区一个 store、一个外壳；标签是定位器；内容常驻并按可见性隐藏；
  网页由宿主镜像投影；看板视图状态归看板。
  被否
  - 在 Workbench 里加「浏览器」「文件」两种标签（补丁）：仍然是两层选择、三套外框，宽度、铺满、可用性要各写特例
  - 标签组按工作区存放（沿用工作台）：看板与提议的数据只对聚焦会话存在，按工作区存会出现指向别的会话的失效入口
  - 浏览器保留内层网页标签条：两层标签条、三行头部；关闭语义有歧义
  - 停靠区 store 只记非网页标签、网页整体排在后面（零对账）：顺序不能交错；Agent 网页与用户内容
    混在一起时顺序不符合打开顺序。投影加按需物化同样不存第二份存在性，代价只多一个纯函数
  - React 19.2 <Activity mode="hidden"> 做常驻：隐藏会跑 effect 清理，销毁 CodeMirror 与 PDF 实例
    （readonly-text-viewer.tsx:102-200、pdf-preview.tsx:112-184），违背 D6
  - 在 store 记像素 scrollTop 跨会话恢复：窗口重新划定、估高修正、assistant-ui 初始化会追到底
    （useThreadViewportAutoScroll.js:12），不可靠
  - 跨会话常驻子会话订阅：订阅数随看过的会话增长，违背 session-transport-connections.ts:13-15

【改动账本】
  精简（约 −900）
  - lib/layout/dock-store.ts −29
  - lib/workbench/ 三个文件 −230
  - components/workbench/workbench.tsx、workbench-surface.tsx −165
  - components/layout/dock-frame.tsx −54；use-dock-panels.ts −96
  - lib/browser/panel-store.ts −96（规则迁出约 +40，计在新增里）
  - browser-panel.tsx 网页标签条、外框、NewTabPrompt −100
  - workspace-files-panel.tsx fallback 外框 −20；surface 外框与铺满、收起按钮 −40
  - preferences.ts 分面板宽度 −20；browser-badge.ts、use-lingering.ts、status-line.tsx 整文件删除 −170
  - 测试中被取代的工作台用例（另计）
  新增（约 +1350）
  - lib/dock/dock-store.ts +150
  - lib/dock/dock-tab.ts（DockKey 与标签类型）+40
  - lib/dock/dock-tab-projection.ts（投影、物化、关闭后的激活项）+80
  - lib/dock/dock-actions-context.tsx +80
  - lib/dock/dock-content-visibility.tsx +25
  - lib/browser/browser-tab-follow.ts +50
  - lib/background-tasks/board-view-store.ts +70
  - components/dock/
      dock.tsx +110
      dock-header.tsx +60
      dock-tokens.ts +20
      dock-toggle-button.tsx +40
      dock-tab-strip.tsx +160
      dock-add-menu.tsx +60
      dock-content-picker.tsx +60
      dock-content-catalog.tsx +50
      dock-contents.tsx +130
      use-dock-layout.ts +90
  - components/browser/browser-tab-content.tsx +80（由 browser-panel 改名改写，净增少）
  - 可见性自检与暂停（use-element-size、readonly-text-viewer、rendered-anchor、pdf、selection、media、watch）+50
  - 宿主下载 displaySessionId +10
  净变化：约 +450（不含测试）；交付后用 git diff --stat 对账，偏差超过 30% 时说明原因
  目录或文件命名：逐条见 §4.0（术语表、终态目录、每条的正向检索与反向读出）
  术语统一的额外改名（同一根因：「工作台」「面板」「dock」各有两种含义），约 ±0 行，纯改名搬家：
  - 底部终端 terminal-workbench → terminal-panel（前端 6 个文件、后端 1 个 service 与 1 个测试，见 §4.0）
  - components/ui/panel-dock.tsx → components/terminal/terminal-panel-slot.tsx，并删除 side="right" 分支（约 −15）
  同步：见第 5 节测试清单；AGENTS.md 四处，另加一张术语表；需求文档在末尾加一行指向本文

【刻意不做】
  - 活动概览、Changes、Side chat、iOS Simulator，以及终端进菜单：不在范围，或 Cosir 没有这个能力
  - 浏览器的选元素、开发服务器列表、⋯；后台任务的垃圾桶：Cosir 没有对应事实
  - 跨会话恢复看板列表与子会话详情的像素滚动（D8）：主对话切回也不恢复、总是落到底部（无任何恢复实现）。
    「对话线程阅读锚点」应一次设计、主对话与子会话共用；可以复用 use-thread-history-paging 的 {消息 id, delta} 锚点。
    建议另开一项
  - 孙会话的逐级返回：在子会话详情里再打开孙会话会替换 focus，返回直接回列表（现状如此）
  - 底部终端与会话侧栏的卡片外观：会和贴边的右侧面板并存两种视觉，建议后续统一
  - 标签拖拽排序与跨重启持久化：网页随宿主退出消失，持久化其余入口意义不大
  - 页头高度改为 48px 以完全贴合 Claude：牵动全部页面
  - 文件树左右位置：属于内容内部布局
  - README「Cosir 工作台」品牌用语：不是本功能的概念，不动
```

### 4.1 关键机制细节

**停靠区 store（`lib/dock/dock-store.ts`）**

```ts
type DockKey = `browser-tab:${string}` | "workspace-files" | "background-tasks" | `configuration-proposal:${string}`;
type SessionDock = { order: DockKey[]; active: DockKey | null };
type DockState = {
  open: boolean;
  maximized: boolean;
  bySession: Record<number, SessionDock>;
  // 动作只表达用户意图；网页存在性每次由镜像投影，不在这里判断
  openTab(sessionId: number, key: DockKey): void;   // 追加或激活，并展开面板
  activate(sessionId: number, key: DockKey): void;
  closeTab(sessionId: number, key: DockKey): void;  // 网页 key 只移除入口；真正的「关网页」由动作层调用宿主
  toggle(): void;
  restore(): void;
  setMaximized(value: boolean): void;
  forgetSessions(ids: readonly number[]): void;
};
```

- `projectDockTabs(order, browserTabs)` 是纯函数，返回可见标签序列：
  - order 中已不存在的网页键略过；
  - 镜像里有、order 里没有的网页按宿主创建顺序追加到末尾；
  - 所有写动作先物化再写入。
- 激活项指向的标签消失时：网页由 `browser-tab-follow` 规则决定（有来源回来源，否则相邻）；其他标签回落到相邻项（沿用 `workbench-store.ts:62-70`）。
- 新出现的网页**从不**自动成为激活项。唯一例外是 D5、D23、D24 中用户动作引起的情形：用户新开、用户点「打开」、当前激活网页开出的弹窗。

**可见性（`lib/dock/dock-content-visibility.tsx`）**

`visible = section === conversation && open && active === 这个标签`。

- 由 `DockContents` 给每个内容槽提供，槽本身用 `hidden`。
- 槽首次显示时才挂载，避免首帧尺寸为 0。
- 网页槽只挂当前激活的那一个。
- 文件槽按工作区 key 挂载，本会话标签组里有「文件」时才挂。
- 看板槽按会话挂载；提议槽按会话加调用挂载。
- 切换会话时，旧会话的看板槽与提议槽卸载；文件槽在同一工作区内保持。

**外壳布局（`components/dock/dock.tsx`）**

挂载在 `app-layout.tsx` 的共同容器里、`main` 之后，始终是同一个 `<aside>` 节点：
- 收起：`hidden`；
- 展开：固定宽；
- 铺满：`flex-1`。

宽度上限 = 可用宽 − 400 − 1。头部各种情形的让位：

| 情形 | 头部左内边距 | 头部左端 | 右内边距 |
|---|---|---|---|
| 展开 | 12px | 标签条 | `max(1rem, inset-right)` |
| 铺满且侧栏停靠 | 12px | 标签条 | 同上 |
| 铺满且侧栏收起或窄屏 | `max(1rem, inset-left)` | `SidebarControls`，然后标签条 | 同上 |

---

## 5. 测试与验收方案

### 5.1 单测（vitest，node 环境，静态渲染加纯函数）

| 文件 | 覆盖 |
|---|---|
| `tests/unit/dock-store.test.ts`（新，取代 workbench-store.test.ts） | 按会话分组；打开即激活、不重复；关闭后激活相邻；关掉最后一个时 active 为 null（显示选择页）；铺满跨标签保持；`toggle` 与 `restore`；`forgetSessions`；提议键只按调用 id |
| `tests/unit/dock-tab-projection.test.ts`（新） | 新网页追加在末尾且不激活；物化后顺序稳定；网页消失时略过；激活网页关闭时有来源回来源、否则回相邻；首份镜像（previous=null）不触发跟随 |
| `tests/unit/browser-tab-follow.test.ts`（由 browser-panel-store.test.ts 的 7 例迁来） | 只有来源正被看着时才跟随弹窗；显式选择优先 |
| `tests/unit/board-view-store.test.ts`（新） | 按所属会话的 focus 与 reveal；删除会话退出详情 |
| `browser-badge.test.ts`（删） | 随页头提醒删除 |
| `background-tasks.test.tsx`、`board-entry-routing.test.tsx`、`call-row.test.tsx`、`open-link.test.tsx`、`browser-open-tab.test.ts`、`workspace-files.test.ts`、`layout-preferences.test.ts`、`keyboard-shortcuts.test.ts`（改） | 改用新 API、新文案、新键位；open-link 的「收起后作废迟到的打开」改为订阅可见性 |
| `tests/unit/use-element-size-visibility.test.ts`（新，纯函数层） | 不可见时保留上次读数 |
| 宿主 `browser-host.test.ts`（改） | 下载带 displaySessionId |
| 后端 `uv run pytest` 中提示词相关测试（若有断言） | workbench 文案 |

### 5.2 E2E（Playwright 加 Vite 加内存服务，无头）

**新增 `tests/e2e/dock-tabs.spec.ts`，覆盖第 2 节的路径 1–25**（网页部分用扩展后的假宿主）。关键断言：
- 切换标签、收起展开、去配置页再回来：用 `data-mount-probe` 断言不重挂（沿用 `workspace-files.spec.ts:212-222` 的做法）；文件树 `scrollTop`、表格 `scrollTop`、看板列表 `scrollTop` 前后相等。
- 看板子会话详情：切到文件再切回，`openedSubscriptionCount(surface:"background-tasks")` 不增加，详情 `scrollTop` 不变；返回列表后再进入，计数加一（保持「返回即释放」）。
- 跨会话：标签组与激活项恢复；看板回到原来的详情（focus 恢复）。
- Agent 新开网页（`pushBrowserState`）：出现在末尾、不激活；面板收起时不展开。
- 弹窗跟随：来源被看着时才跟。
- 去配置页面板隐藏，回来原样。
- 关闭最后一个标签显示选择页。
- 选择页也有铺满与还原：在选择页点铺满同样占满对话列；铺满时关掉最后一个标签或切到没有标签的会话，「显示会话」仍在。
- 铺满且侧栏收起时，面板头部有侧栏开关，位置与页头相同（沿用 `workbench-boundaries.spec.ts:90-104` 的 `dragRowOf`，新增 `dock-header` 分支）。
- 键盘：Tab 依次到标签、`+`、铺满、收起，都有名称；`Delete` 关闭聚焦的标签。

**新增 `tests/e2e/dock-layout-metrics.spec.ts`**：第 5.4 节测量项的常规断言，每次跑 e2e 都执行。

**改写现有 spec（按调研清单）**
- `workbench-boundaries` → `dock-boundaries`：宽度、窗口变化、快捷键；删掉按工作区分桶的两例，按会话重写。
- `workbench-subagent` → `background-tasks-detail`。
- `workbench-agent-status` → `background-tasks-agent-status`。
- `browser-panel` → `browser-tabs`：:125、:179 语义反转后重写。
- 只改选择器与文案的：`background-surfaces`、`configuration-proposal:115`、`call-row-rules`、`tool-intent-activity`、`conversation-aside`、`session-layout-isolation`、`workspace-files*`、`real-backend-*`。
  - 其中断言「收起后 surface 数为 0」的改为 `toBeHidden`。
  - 监听订阅归零的断言保留，由暂停监听来满足。

**夹具**
- `fake-desktop-host.ts`：`open`、`close`、`navigate` 真正修改并推送状态（新增 `browser.live` 选项）；新增构造器，带 Agent 开的、子 Agent 开的（`displaySessionId` 指向父会话）网页。
- 新增 `tests/e2e/dock-fixtures.ts`：
  - 种入带命令的看板：运行中、已结束、失败；
  - 两个子 Agent，其中一个的子会话快照有 60 条消息的长内容；
  - 一个配置提议；
  - 第二个空会话。
  - 时间戳全部固定。

### 5.3 桌面 E2E（真实 Electron，隐藏窗口，`hidden-windows.cjs`）

**新增 `tests/desktop-e2e/dock-browser-placement.spec.ts`**：照 `browser-corners.spec.ts:38-57` 的 `nativeViews()` 写法。
- 激活网页标签：原生视图 bounds 等于槽位。
- 切到「文件」、收起面板、去配置页、切到别的会话：`nativeViews()` 为 `[]`。
- 切回来：同一个 webContents id，bounds 等于槽位。
- 铺满与还原：bounds 跟随。
- 打开 `+` 菜单：冻结帧出现，原生视图摘下。

**改写**
- `browser-corners`：删掉 corner-shape 与底部 14px 留白的断言，改为贴边断言。
- `browser-header-badge` → `dock-agent-browser-tab`：Agent 经工具开的网页进到标签条，不展开面板、不激活。

两者加进 `.github/workflows/desktop-host.yml:254` 的列表。

### 5.4 视觉验收

**方案：截图对照册、布局测量、确认后的基线，三者结合。**

1. 新增 `tests/e2e/dock-claude-parity.visual.spec.ts`，照 `anthropic-ui-screenshots.visual.spec.ts:14-61` 的稳定化做法：
   - blur、鼠标移到 (0,0)、`animations:"disabled"`、`caret:"hide"`；
   - init script 写 `cosir:theme`，并断言 html 的 `dark` class；
   - `test.use({ viewport: { width: 1512, height: 1000 }, deviceScaleFactor: 2 })`；
   - init script 写 `cosir:layout.dockWidth = 757`，让面板与 Claude 截图同宽。
2. 每张 Claude 图生成一张同态 Cosir 图，与 Claude 图并排的对照页一起输出到 `test-results/slot-N-visual/dock-parity/`；设 `COSIR_WRITE_PARITY=1` 时写入 `docs/plan/assets/claude-side-panel/cosir-after-*.png`：

   | Claude | Cosir 状态 |
   |---|---|
   | claude-background-task-detail（第一张红框） | 看板 → 子 Agent 长内容详情（面板 740 宽） |
   | claude-panel-picker | 空会话展开面板 |
   | claude-new-tab-menu | 「文件」已开，`+` 菜单打开 |
   | claude-browser | 「文件」加空白网页标签，地址栏聚焦 |
   | claude-files | 网页加「文件」激活，树展开、无打开文件 |
   | claude-background-tasks | 网页、文件、后台任务（只有已结束分组）激活 |
   | claude-expanded | 上一状态铺满，整窗截图 |
   | claude-session-picker | 切到空会话，整窗截图 |

   另截三组：暗色（选择页、详情、铺满）；悬停未选中标签（× 出现）；键盘焦点环。
3. 布局测量（容差 ±2px，同时放进 `dock-layout-metrics.spec.ts` 常规跑）：
   1. 面板头部底线与对话页头底线 y 相同；头部高 56
   2. 选中标签高 36、圆角 8、边框 1px；未选中边框透明
   3. 标签图标 16、图文间距 8、标签间距 4、`+` 与最后一个标签间距 4
   4. 头部右侧按钮热区 32、图标 16；收起按钮与页头面板开关中心点相同（切换前后各量一次）
   5. 面板左边框 1px，`box-shadow: none`，`border-radius: 0`；面板顶端 y = 0
   6. 子会话返回行高 44，`border-bottom-width: 0`，标题字号 15
   7. 选择页行高 44、列宽 288、水平居中（左右留白差 ≤ 2）
   8. 菜单行高 32、菜单圆角 16
   9. 拖宽热区不进入面板矩形，且 top ≥ 56
4. 你签字确认对照图后，把同一组状态录成 `toHaveScreenshot` 基线（`tests/e2e/__visual__/`，只在 macOS 上比对，`maxDiffPixelRatio 0.002`），之后防回退。

**只能人工对照的部分**（明早的验收清单）
- 整体观感：灰阶、阴影浓淡、字重与字形。字体栈不同，以测量项为准。
- 推断的交互态：悬停 ×、`+` 按下、边线悬停变色、地址栏聚焦描边。Claude 没有对应截图。
- 真实网页画面：无头 E2E 是假宿主。原生视图摆放由 5.3 自动验证。
- Electron 拖动区：Playwright 不认拖动区，需在 `npm run dev` 的桌面应用里手点：标签条、`+`、铺满后头部的侧栏开关、边线顶部、侧栏手柄顶部。
- Windows 右侧 138px 让位：只能在 Windows 宿主上看；CI 的 window-frame 冒烟只能部分覆盖。

### 5.5 交付前必须全绿

```bash
cd apps/desktop && npx tsc --noEmit && npx tsc -p electron --noEmit && npm run lint && npm run knip && npm run test:unit
```

```bash
cd apps/desktop && npm run test:e2e
```

```bash
cd apps/desktop && npm run test:e2e:visual -- dock-claude-parity
```

```bash
cd apps/desktop && npm run test:e2e:desktop -- dock-browser-placement browser-corners dock-agent-browser-tab desktop-smoke
```

```bash
cd apps/backend && uv run pytest -q
```

桌面 E2E 全程用隐藏窗口，不弹可见窗口。

---

## 6. 实施组织（一次交付）

不分阶段交付，但有构建顺序：所有内容都依赖停靠区的 API，所以先由主 Agent 定下契约，再并行。

1. **主 Agent**：
   - `lib/dock/*`（store、标签类型、投影、动作 context、可见性 context）与它们的单测；
   - `components/dock/*` 外壳、标签条、菜单、选择页；
   - `app-layout.tsx`、页头、快捷键、偏好；
   - 删除 dock-store、use-dock-panels、dock-frame。
   - 终端模块改名（terminal-workbench → terminal-panel，前后端，含 `panel-dock.tsx` 搬入终端），先于并行完成，避免与其他子 Agent 的文件交叉。
2. **契约定稿后并行，4 个子 Agent，文件互不重叠，都在本工作区写、都不提交**：
   - 浏览器：`browser-tab-content`、`browser-view` 的 visible、`browser-tab-follow`、badge、宿主下载 displaySessionId、对应单测与 `browser-tabs.spec`。
   - 文件：surface 工具行、可见性自检与暂停（use-element-size、text-viewer、rendered-anchor、pdf、selection、media、watch、轮询）、navigation、对应测试。
   - 看板与提议：搬目录、board-view-store、返回行样式、transport surface 改名、后端提示词文案、AGENTS.md、对应测试。
   - 测试设施：假宿主扩展、`dock-fixtures`、`dock-tabs.spec`、`dock-layout-metrics.spec`、`dock-claude-parity.visual.spec`、`dock-browser-placement` 桌面用例。
3. **主 Agent 集成**：
   - 跑 5.5 全部命令；
   - 生成对照图（`COSIR_WRITE_PARITY=1`），自己逐张比对 Claude 图，调到测量项全过；
   - 用 `git diff --stat` 对账改动账本；
   - 写验收说明：对照图路径、测量结果、人工清单、偏离项。

## 附录 A：需同步的「工作台」注释位置（调研清单，随文件改动一并处理）

- `components/ui/panel-tokens.ts:4,12`
- `agent-configuration-form.tsx:132-143`、`mcp-server-fields.tsx:14`、`board-row.tsx:17`
- `session-status-indicator.tsx:11,25`
- `use-unsaved-route-guard.ts:7`、`use-workspace-actions.ts:133`
- `app-layout.tsx:79,118,155,274,316`、`page-header.tsx:63`
- `use-session-deliverable-watch.ts:31`、`isolated-region.tsx:29`、`call-view.ts:29`、`child-session-views.tsx:52`
- `reply-selection.tsx:12`、`browser-page-view.tsx:30`、`conversation-aside.tsx:16`
- `configuration-proposal` 下各文件：`secret-slot`、`proposal-outcome`、`proposal-item-row`、`proposal-draft-store`、`proposal-commands`、`proposal-card-state`、`line-diff`、`proposal-session-mirror`
- `command-request-store.ts:8`、`session-status-store.ts:18-22`、`agent-editor-session.ts:63`
- `styles/globals.css:162,248,325`、`lib/unsaved-changes.ts:10`、`transport-history-context.ts:5`
- 后端注释：
  - `tool_ui_display_contract.md:81`、`models/configuration_proposal.py:41`
  - `item_payload.py:3`、`configuration_proposal_service.py:175`
  - `reporting.py:17`、`progress.py:77`、`session_feed.py:1`、`configuration_service.py:126`
