# 「等用户决定」统一改造方案

> 目标：提问、审批以及以后的 MCP 审批只走一条链路；子 Agent 不直接找用户，越权调用一律拒绝并让它写进汇报。
> 本文行号取自 2026-12-11 的工作区，后端路径省略 `apps/backend/app/`，前端省略 `apps/desktop/`。

## 【任务类型】

功能改造为主（审批的等待与作答方式改变），附带结构重构（删掉第二套链路）与三处缺陷修复（见【问题清单】）。

### 目标链路

```text
工具 handler 返回「等待占位」 → 占位写入上下文（pending）→ Run 挂起
        ↓ 用户作答（同一个接口）→ DecisionBody 入队 → 叫醒
prepare_input 按工具声明分两路：
   回答型（user_decision=True，提问）  → 答案作为消息交给 Agent
   执行型（其余）                     → 占位推到 running → 系统照原参数执行原调用 → 结果追加成消息
```

要不要审批由 handler 在这一次调用里判断、直接返回占位，所以新增一种审批不用改调度，也不用登记。

### 行为：保持 / 改变 / 删除

| | 内容 |
|---|---|
| 保持 | 提问的全部行为；批准只对这一条命令有效；执行前重新检查权限、沙箱与工作目录；拒绝即不执行；命令最多执行一次 |
| 改变 | 审批等待时 Run 为挂起（原为运行中）；重启后审批卡保留（原作废）；卡片画在命令原位置（原固定在底部）；同批调用停在第一个等决定的调用，前面的结果保留、后面的不执行；侧栏「待审批 / 待回答」合成一种「待你处理」 |
| 删除 | 子 Agent 的审批与跨会话显示；主会话发消息时停掉子 Agent；「让位」这种停止原因；审批专用的接口、快照字段、计数与命令槽位 |

## 【链路复用】

**直接复用**

- 决定入口与并发校验：`service/conversation/tool_decision_service.py:28`，接口 `/tool-calls/{id}/decision`。
- 等待占位与挂起：`core/tool/results/tool_awaiting_decision.py:17`，`prepare_input` 的挂起判定。
- 作废规则（发新消息、停止、失败、重启）：`core/workflow/user_decision/decision_expiry.py:130` 一族。
- 等待计数：`SessionContextRecord.awaits_user` 与对应 SQL，侧栏不用再合并第二个来源。
- 卡片就地变身：`components/conversation/tools/call-row.tsx` 的 `awaiting` 视图。

**已有、目前没有生产调用方或用不满的零件，重新接上**

- `RunMailbox.take_first`（`core/workflow/execution_state/run_mailbox.py:79`）：说明里就写着给「绕过模型直接执行的决定」用，现在只有测试调用。
- `claimed_decisions` 与 `running` 占位的中断收尾（`service/conversation/session_context_service.py:74`、`core/workflow/run_driver.py:129`）：执行到一半失败或崩溃时，卡片由它落定。

**改造后复用**

- `BackgroundResultBody`（`core/workflow/message_queue/message_bodies/background_result.py:26`）：含义从「后台工作的结论」放宽为「调用闭合之后才到的结果」。渲染、转义、读取证据、分叉与撤回都已支持，不新增消息种类。
- `expire_decisions`：再次提问只作废同一个提问工具的旧等待。现在会作废全部等待，合并后会误伤并存的审批。
- `RunOpener` 增加 `DECISION` 并计入主人；汇报规则只认 `USER`，不受影响。

## 【选定路线】

恢复执行型决定，并入现有提问链路。历史上 `user_decision` 有 `execute` / `reply` 两种，执行型在 2026-11-19（`a77a33d9`、`1fcf0e24`）随最后一个使用者删除，终端审批 2026-11-22 另写了一套。

| 被否方案 | 理由 |
|---|---|
| 只统一界面与接口，底层保留两套等待 | 线程占用、重启丢失、两处计数都还在，规则仍有两份 |
| 批准后让 Agent 重新发一次命令 | 批准的与实际执行的不保证是同一条，还多一轮模型请求 |
| 批准后覆盖原来的工具结果行 | 等待期间 Agent 可能已被别的消息叫醒，改写历史会让请求前缀分叉，它也看不到新结果 |
| 批准后走后台命令登记表 | 只适用于终端，MCP 审批接不进来 |
| 恢复 `execute` / `reply` 声明字段 | 现有布尔值已够区分：整个工具就是提问的是回答型，其余返回占位的都是没执行的操作 |

### 落点

| 职责 | 位置 |
|---|---|
| 批准后认领与结算、子 Agent 拒绝的文字 | 新增 `core/workflow/user_decision/held_call.py`，节点只调用 |
| 路由到执行 | `core/workflow/nodes/prepare_input_node.py:51` |
| 停在等决定的调用、批准的调用不给新消息让位、子 Agent 收口为拒绝 | `core/workflow/nodes/tools_node.py` |
| 要不要审批 | `tools/tool_handler/terminal/execute_terminal.py:364` 改为返回占位 |
| 等待中的调用单独成块 | `assistant_transport/projection/reply_composition.py:209`，条件加上 `awaitingUser` |
| 审批卡 | `call-view-registry.ts` 登记 `terminal-approval`，复用 `AwaitingFrame` |

### 给模型的话

- 子 Agent 被拒：这里批不了、没有执行、不要重试或换写法；做完能做的，把原调用和理由写进最终回复，由上级执行。
- 终端权限通知（`core/workflow/notices/request_notices.py:126`）：对子 Agent 直接说明不能申请提权，免得先撞一次。
- `session_send` 的说明（`core/tool/session_management/session_send.py:69`）要求「自己被拒的事不要托别的会话做，去告诉用户」，对子 Agent 补上「写进汇报」，避免两处打架。
- 作废通知里的「Your question」改成同时适用于提问与审批的说法，并写明没有执行。

## 【问题清单】

| 现象 | 证据 | 成因 | 置信度 |
|---|---|---|---|
| 等审批的会话达到线程池上限后，整个后端不再响应 | 完整后端实测：本机 19 个在等时，第 20 个会话发消息超时 | 每个等待占一个 `asyncio.to_thread` 线程，批准、停止、发送用的是同一个池 | 高，已复现 |
| 连续自动运行 8 次后，回答提问不会让 Agent 继续 | `dispatch_policy.py:81` + `pending_messages.py:91`，规则函数实测 | 主人判定只认输入类消息 | 高（规则层） |
| 重启后待审批的命令直接丢失 | 完整后端实测：卡片数 0，Run 为 cancelled | 审批只在内存里 | 高，已复现 |

## 原型结果

在临时副本里改了后端，用仓库自带的 `tests/e2e_real`（真实后端进程、真实 Terminal Worker、假模型）跑同一组场景：

| 场景 | 改前 | 改后 |
|---|---|---|
| 批准后恰好执行一次；实时画面与冷重建一致 | 通过 | 通过 |
| 拒绝、发新消息：不执行 | 通过 | 通过 |
| 同批调用里夹着一条审批 | 通过 | 通过 |
| 子 Agent 越权：不弹卡、被拒、上级收到汇报 | 弹卡 | 通过 |
| 重启后卡片还在，批准后执行一次 | 丢失 | 通过 |
| 21 个会话同时等审批 | 卡死 | 0.22 秒内处理 |
| 批准后立刻发消息；批准后台命令；等待中停止；执行中停止；执行中崩溃不重跑 | 未测 | 通过 |

后端业务代码 **+216 / −726，净减 510 行**。原型没有包含前端、测试、文档，也没有按上面的落点拆出 `held_call.py`，最终数字会有出入。

## 【协作与验收】

一个实现方负责前后端与文档，另派一个独立测试方，只给需求、不变量和真实入口。修正最多两轮，仍不过由主 Agent 接管。

| 不变量 | 场景 | 验证 |
|---|---|---|
| 批准前不执行，批准后至多一次 | 批准、重复批准、执行中崩溃 | `e2e_real` + 单测 |
| 执行的就是批准的那条 | 参数取自原调用；批准时权限已变 | 单测 |
| 新消息、停止、撤回、删除都让等待作废 | 四种入口各一条 | `e2e_real` + 现有撤回测试 |
| 提问与审批并存互不误伤 | 先提问、被汇报叫醒、再申请审批 | 新增单测 |
| 子 Agent 从不产生等待 | 一层、两层子 Agent | `e2e_real` |
| 等待不占线程 | 数量超过线程池 | `e2e_real` 常驻一条 |
| 用户作答总能推进 | 额度用完后回答 | `test_dispatch_policy` |
| 两种协议的请求都合法 | 占位之后夹着别的消息再来结果 | 消息转换单测；真实模型各跑一次 |
| 界面 | 卡片就地出现、决定后归回过程、刷新一致 | 前端单测 + 无窗口 e2e |

测试同步：`test_terminal_approval_input.py`（360 行）整份退出，仍成立的场景改写到通用决定测试；`test_hitl_decision.py` 里两条「整批退回」改为新规则；桌面 e2e 的审批用例改用新契约。守卫 `test_tools_awaiting_a_user_decision_are_standalone` 的前提不再成立，换成「等待中的调用必定单独成块」。

通过标准：上表全过，后端全量、前端单测与构建通过，仓库里搜不到 `terminal_approval`、`yielded_to_user`、`awaitingApprovals`。

未覆盖：真实模型收到拒绝后会不会老实写进汇报，只能抽样看。

## 【权限与依赖】

- **重建本机数据库**：`ck_runs_opened_by`（`storage/model/run_model.py:39`）是建表时写死的约束，旧库写不进新值。开工时把现有库改名备份再新建，**本机现有会话不会出现在新库里**。
- **先等当前工作区的改动落定**：回复编排与卡片那批改动正在改 `turn-layout.ts`、`reply_composition.py`、`snapshot-validation.ts`、`tool_observation_projection.py`，与本方案重叠。
- 真实模型验证会产生少量调用费用。
- 桌面 e2e 只跑不弹窗口的。

## 【改动账本】

- **删除**：`core/tool/terminal_approval/` 整个目录；`decide_terminal` 与审批接口；快照 `terminal.approvals` 及两端校验；`awaitingApprovals`；`cancel_drive` 与 `yielded`；`DerivedReport._for_yield`；`_reject_mixed_decision_batch`；前端 `terminal-approval-calls.ts` 与贯穿回合布局的 `approvals` 参数。
- **新增**：`held_call.py`、`ToolBatch.approved`、`ToolExecutionContext.user_approved`、`RunOpener.DECISION`、`StopCause.AWAITING_DECISION`、`terminal-approval` 卡片视图。
- **规模与方向**：精简，中等。
- **目录**：「等用户决定」的规则全部在 `core/workflow/user_decision/`，工具目录里不再有专属某个工具的审批。
- **同步**：`AGENTS.md`（终端权限、重启恢复、命令与响应、应用级状态、输入与推进）、`docs/development/terminal-permissions.md`、`tool_ui_display_contract.md`、提示词地图、`TODO.md` 的安全条目；以及源码里「决定不重放原调用」「不能据此给 HITL 增加重放执行阶段」这类已不成立的说明。

## 【刻意不做】

- **MCP 审批**：只保证接得进来，工具的「允许 / 询问 / 禁止」配置属于安全整体设计。
- **提议卡并入**：开新会话、改配置都不挡 Agent 干活，没有等待可统一。
- **子会话还有审批没决定时，汇报仍标「最终」**：提问原本就这样。它名下确实没有在跑的工作，用户决定之后会再汇报一次；为此给汇报加第四种结局不值得。
- **「以后都允许」**：是权限策略，与等待方式无关。
- **拒绝时附理由**：用户直接发消息就能说明，效果相同。
- **前台长命令占线程**：同样占用线程池，但有时限、会自己结束，不是本次的根因。

## 实施中补上的规则

实测与独立测试后补充，均有回归用例：

- 等待作废时，队列里对它的作答一并撤掉：否则「允许」与「停止」几乎同时点，刚停下的会话会自己再跑一轮（修复前 24 次重启里 17 次，修复后 0 次）。
- 判定作废与写入消息看同一批：判完才到的用户输入留到下一步，否则它取代的审批还挂着、还能点。
- 用户作答了、只是来不及生效时，如实告诉模型，不说成「没有决定」；卡片写「已失效」。
- 后端崩溃时已批准、正在执行的调用，重启通知点名说明它可能执行了一部分。
