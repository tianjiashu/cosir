# 调度与汇报改造：真实环境测试计划

对象：这次改造的调度与汇报规则。包括：
- 主人与自动续跑额度（`AutoRunBudget`）；
- 中间汇报不开 Run、新 Run 一并收下 Agent 消息；
- 用户停止委派子会话时收回下游；
- `session_stop` 空闲时也收回；
- 任务说明的 parent 标记；
- 扣下的消息进排队投影。

「真实环境」指的是：
- 启动真实的 `python -m app` 后端，用隔离的 `CODING_AGENT_DATA_DIR`、真实 SQLite、真实 Terminal Worker；
- 页面跑在 Vite 上，经 Playwright 无头驱动；
- 只把模型换成脚本化的 OpenAI 兼容服务，保证可复现。

不碰用户的 `~/.cosir`；不起 Electron 窗口（桌面 E2E 要先问）。

## 1. 要验证的规则与代码位置

| 规则 | 代码 |
|---|---|
| 调度判定：运行中投递、挂起时唤醒、空闲时开 Run | `core/workflow/dispatch_policy.py` `Action.decide`（70 运行中、72 挂起、76 能否开 Run、78 额度、85 选输入） |
| 额度：最近一个 Run 被停止或失败时为 0；从上一个主人开出的 Run 之后，连续自动 Run 满 8 个为 0 | `core/workflow/auto_run_budget.py` `AutoRunBudget.of` |
| 额度在空闲时读最近的 Run 现算；扣下时记日志 `session_auto_run_held` | `core/session_actor.py:266`、`:275` |
| 主人输入的判定；额度用完时只在主人输入里挑 | `pending_messages.py` `from_principal`（82）、`next_input`（39） |
| 新 Run 由一条输入开启，并收下全部 Agent 消息 | `pending_messages.py` `for_new_run`（65） |
| 中间汇报只唤醒活动的 Run | `message_bodies/agent_message.py` `wake_scope` |
| 后台结论能开 Run；单停回执只唤醒 | `message_bodies/background_result.py:51` |
| 「下游没了结」逐层判定，刚建好、还没开出 Run 的派生会话也算 | `orchestration/derived_report.py` `has_open_work`（210）、`_derived_open`（222） |
| 用户开出的 Run 不汇报；按 `opened_by` 判定 | `derived_report.py:68`、`session_management/progress.py` |
| 用户停止委派子会话时收回下游 | `session_actor.py` `_recalls_work`（479） |
| `session_stop` 空闲时也收回 | `session_management/session_stop.py:65` |
| 排队投影带上 Agent 消息，并入时移出 | `conversation_state_service.py:235`、`user_input_projection.py:135` |
| 任务说明带 `relation="parent"` | `agent_message.py` `assignment` |

## 2. 夹具要补的能力

现有的真实后端夹具是 `tests/e2e/real-conversation-backend.ts`，要补下面几项。前 5 项是测试基础设施；第 6 项是产品改动，记在第 5 节。

1. **Terminal Worker**：启动后端时注入 `CODING_AGENT_TERMINAL_WORKER=<repo>/target/debug/terminal-worker`。二进制不存在时，跳过依赖它的用例。后台命令做成可控的 `sleep N` 或 `until [ -f gate ]; do sleep 0.1; done`，用例 touch 一个文件就能放行。
2. **日志级别与数据保留**：
   - 可选把 `CODING_AGENT_LOG_LEVEL` 设为 `info`，断言能读到 `.cosir/logs/backend-*.log` 里的 `session_auto_run_held`、`derived_report_delivered`、`derived_report_dropped_recalled`；
   - 失败时保留数据根（已有 `COSIR_E2E_KEEP_DATA`）。
3. **同数据根重启**：新增 `restart()`，优雅停止后用同一个数据根再起后端，验证重启边界。
4. **模型故障注入**：脚本可以返回 `{ fail: 500 }`，让 Run 落到失败。还可以控制「这次请求在第几帧之后断开」。
5. **事实读取助手**：
   - `runs(sessionId)` 读 `GET /sessions/{id}/observation` 的 `runs`（状态、结局、状态迁移）；
   - `queue(sessionId)` 读快照的 `queued_messages`（attach 首帧）；
   - `requestsOf(marker)` 按会话特征（系统提示词、任务标记）给模型请求分组，数每个会话请求了几次模型。
6. **观测接口带上 `opened_by`**：`ObservedRunResponse` 加这个字段。观测页本就是诊断入口，排查「谁把会话拉起来的」需要它，断言也直接读它。

其他环境变量：
- 递归判定的用例设 `AGENT_MAX_DERIVATION_DEPTH=3`；
- 唤醒循环的用例把 `MAIN_AGENT_MAX_STEPS` 调小。

子 Agent 配置的 `allowed_tools` 要列出 `delegate_task`、`execute_terminal`、`wait_messages`、`session_send`，具体看用例需要。

## 3. 用例

每条都在真实后端上跑。断言优先读后端事实（Run 记录、队列、模型请求次数），再看界面。标 ★ 的是边界。

### A. 额度与主人

| ID | 场景 | 步骤 | 断言 |
|---|---|---|---|
| A1 | 两个侧栏会话互发消息，上限 | 用户先在 A、B 各发一句（B 要先有 Run 才有发起配置）。A 的脚本对每条 `PING n` 回 `session_send` 给 B，内容是 `PING n+1`，B 同理。 | ★ A、B 各自连续由 `agent` 开出的 Run 恰为 8 个；第 9 条消息留在队列里，日志有 `session_auto_run_held`。之后再不请求模型。两个会话都显示一行「来自 X」，没有说明文字，也没有编辑、删除按钮。 |
| A2 | 额度在主人开口时重置 | 接 A1，用户在 A 发一句。 | A 开出一个 `opened_by=user` 的 Run，模型这次请求里同时有扣下的那条 `<agent_message>` 和用户的话；A 的额度重置，来回又能跑 8 个。B 不受影响。 |
| A3 | 第 8 个与第 9 个 | 用脚本控制恰好 7 次和 8 次自动来回。 | ★ 第 8 次自动 Run 能开；第 9 次扣下。 |
| A4 | 父子互发 | 父会话收到汇报，就用 `session_send` 回一句给子会话；子会话每次都汇报。 | ★ 子会话的 Run 都是 `deriver` 开的，不计额度；父会话由汇报开出的 Run（`agent`）满 8 个后，汇报扣下。总的模型请求次数有上限。 |
| A5 | 汇报一条扣着、主人一条开 Run，选对输入 | 父会话额度用完、队列里有汇报，用户发消息。 | ★ 新 Run 由用户这条开启（`opened_by=user`），不是由排在前面的汇报开启。 |
| A6 | 停止前排着的用户消息不被借机开出 | 运行中用 ⌘回车排一条，再停止；随后让后台命令完成，结论到达。 | ★ 不开 Run，排着的消息和结论都留着；用户再发一条时，这条开出 Run 并收下结论，排着的那条等下一个 Run。 |
| A7 | 提议开出的会话：首个 Run 计入它自己的额度 | `start_session user_asked` 开出会话，任务完成后汇报给提议方。 | 开出的会话首个 Run 是 `agent`；提议方被汇报开出的 Run 是 `agent`，计入提议方的额度。 |

### B. 用户停止、失败、恢复

| ID | 场景 | 步骤 | 断言 |
|---|---|---|---|
| B1 | 停止父会话后，子会话汇报 | 父会话委派后停在模型里，用户点停止；放行子会话。 | 已覆盖：`real-backend-delegation.spec.ts` 第二个用例。补充断言：父会话的 Run 只有 1 个，状态 `cancelled` / `user_cancelled`。 |
| B2 | 停止后，后台终端结论 | 主会话起一条后台命令（`execute_terminal background`），用户停止；命令结束。 | 命令照常跑完（看板显示退出码）。结论扣在队列里，不开 Run；用户再开口时一并收下。**同时核实看板状态**：是否卡在「收尾中」（见 5.3）。 |
| B3 | 失败后同样扣着 | 父会话的模型注入 500，让父会话失败；子会话随后汇报。 | ★ 不开 Run；用户再开口时一并收下。 |
| B4 | 停止后恢复 | 停止后点「继续」（`POST /resume`），Run 完成；之后子会话汇报。 | ★ 恢复不经调度判定；恢复后最新的 Run 是完成状态，所以汇报照常开 Run。 |
| B5 | 挂起时唤醒不看额度 | 父会话额度用完前调 `wait_messages`；子会话交中间汇报，再交最终汇报。 | 同一个 Run 被唤醒两次（观测页 `changes` 里有 suspended → running），没有新 Run。 |
| B6 | 运行中到达 | 子会话汇报时，父会话还停在模型里。 | 汇报作为当前回复里的一段并入；排队投影先出现、再移出，没有残留。 |
| B7 | 用户停止委派子会话（三层） | 设 `AGENT_MAX_DERIVATION_DEPTH=3`；子会话委派孙会话，孙会话起后台命令。用户在委派行点 ■ 停止子会话。 | ★ 孙会话被收回（`parent_cancelled`），后台命令被撤销。父会话收到一条通知（文案提到下游一起停了），没有汇报，不开 Run。 |
| B8 | 侧栏会话停止不收回下游 | 同 B7，但停止的是父会话（侧栏会话）。 | 子会话和孙会话照常跑完；汇报扣在父会话里。 |

### C. 汇报节奏

| ID | 场景 | 步骤 | 断言 |
|---|---|---|---|
| C1 | 中间汇报不开 Run | 子会话起后台命令后答复（中间结果），之后命令结束，子会话再答复（最终）。 | 父会话只多 1 个 Run；这个 Run 的模型请求里两条汇报都在。 |
| C2 | 刚建好的孙会话也算没了结 | 子会话委派孙会话后立刻答复，孙会话的 Run 还没建起来。 | ★ 子会话的汇报标为 `intermediate`（读父会话模型请求里的 `report=`），父会话不被拉起。 |
| C3 | 递归到第三层 | 深度 3：曾孙会话还在跑，孙会话已经空闲。 | 子会话的汇报仍是 `intermediate`。 |
| C4 | 并发的两条最终汇报 | 两个子会话放行时间相隔很近。 | 父会话最多多 1 个 Run（第二条要么运行中并入，要么被同一个新 Run 收下）。 |
| C5 | 中间汇报扣着，子会话被删除 | C1 停在中间结果阶段，用户删除子会话。 | 父会话收到删除通知，不开 Run；扣着的中间汇报留到用户开口。 |

### D. `session_stop` 与收回

| ID | 场景 | 断言 |
|---|---|---|
| D1 | 子会话空闲、后台命令在跑，父会话调 `session_stop` | ★ 工具结果写着「was idle, with work still running below it」；命令被撤销，看板显示已停止；子会话不汇报。 |
| D2 | 子会话空闲、下游也都停了 | 结果是「nothing to stop」；什么都不发生。 |
| D3 | 收回后，派生方再发 `session_send` | 子会话的最近一个 Run 是 `parent_cancelled`，额度为 0；但派生方是主人，照常开出 Run。 |

### E. 任务说明与措辞

| ID | 场景 | 断言 |
|---|---|---|
| E1 | 提议开出的会话（全新 / 带上下文） | 首次模型请求里，任务说明带 `relation="parent"`；提议方之后的 `session_send` 不带。 |
| E2 | 带上下文委派的交接通知 | 包含「can open this conversation to read it but cannot reply」。 |
| E3 | `session_send` 的去向说明 | 见 5.1：收件方额度用完时，结果仍说「starts a new run」，**现在是错的**。 |

### F. 重启与持久化

| ID | 场景 | 断言 |
|---|---|---|
| F1 | 重启后扣着的消息还扣着 | A1 跑到扣下后重启后端：actor 拉起，水位从 0 开始，这条消息算新消息；额度仍为 0，不开 Run，队列还在。 |
| F2 | 重启收敛运行中的 Run | 父会话运行中重启（Run 被收敛为 `cancelled`），之后子会话汇报：扣着，等用户。 |
| F3 | 中间汇报扣着时重启 | 不开 Run；之后最终汇报照常开 Run。 |

### G. 撤回、删除、界面

| ID | 场景 | 断言 |
|---|---|---|
| G1 | 撤回收下了扣着汇报的那个用户回合 | 汇报在用户回合之前单独成一个回合；撤回用户回合后，汇报保留。 |
| G2 | 删除有扣着消息的会话 | 队列随会话删除，没有孤儿行。 |
| G3 | 扣着的行的界面 | 只有「来自 X」，没有说明文字；可以展开、复制、打开来源；不在排队条里；乐观发送的对账不受影响（`clientMessageId` 为 null）。 |
| G4 | 侧栏状态 | 消息扣着时，会话在侧栏不显示「进行中」。 |

## 4. 回归

- 后端全量（`uv run pytest -q`）、前端单测（`npm run test:unit`）、全量 E2E（`npx playwright test`）。
- 现有的真实后端用例：`real-backend-session-handoff`、`real-backend-delegation`、`manual-fork-history`。
- 已知在负载下偶发失败的用例：`timeline-disclosure`、`conversation-presentation`、`activity-row-timing`、`workbench-subagent`，单独重跑能通过。如果连续两轮失败，单独排查。

## 5. 调研中发现的问题

1～4 已修（2026-11-29）。

1. **`session_send` 的去向说明不认额度**（`session_send.py:148`）：收件方空闲时一律回「your message starts a new run」，而收件方额度用完时，消息其实被扣下了。发送方据此以为对方在干活，会去 `wait_messages`。修法：去向判定复用 `AutoRunBudget`，扣下时回「held until its user (or deriver) speaks」。置信度高。**已修**：`session_send` 改读收件方 actor 的判定（`SessionActor.preview`，与推进共用 `Action.decide`），删掉自抄的 `_effect`；E3 转为通过。
2. **`wait_messages` 看不到还没了结的子会话**（`wait_messages.py:52` → `open_derived_titles`）：只看子会话自己的 Run 是否在活动。两种情况都会返回「nothing to wait for」，模型就以为没东西可等：
   - 委派刚完成、子会话的 Run 还没建起来；
   - 子会话已经答完，只剩它的后台命令或下级会话在跑。**真实环境已复现**，用例「计划 5.2（已知缺陷）」。

   修法：两处改用同一个「派生会话没了结」判定（`outstanding_work._derived_open`）。置信度高。**已修**：口径收进 `core/tool/multi_agent/derived_work.py`，五处共用；委派子会话名下还有派生会话就停下时先被提醒一次（`finish_reminder`）；下级被用户停止的通知交给委派子会话时能开 Run 收尾，等它的上级不会一直挂着。用例 5.2 转为通过，新增 R1、R3。
3. **看板「收尾中」一直挂着**：用户停止后后台命令结束，结论扣在队列里，占位要等结论并入才落定，看板在这段时间显示 `settling`，看起来像卡住。**B2 已确认**，截图 `b2-background-result-held.png`。**已修**：Session 空闲时后台结论入队即按结论结算卡片（`command_results._enqueue_result`，与单停回执同一做法），有活动 Run 时仍随并入结算；B2 加看板断言。
4. **收回不清下级交上来的汇报**（`orchestration/recall.py` `_drop_deriver_messages`）：委派子会话被停止或收回时，只作废派生方交来的消息。孙会话在收回之前交上来的中间汇报会留在子会话队列里；之后派生方再给子会话发消息，子会话会读到一条已经收回的工作的旧汇报。影响小。B7 偶发看到。**已修**：收回截止与作废被收回子树已交来的汇报同一事务（`SessionService.mark_recalled`），撤回回合、`session_stop`、逐层收回、派生工具对账四个入口都经它；B7 收紧为子会话队列为空。

## 6. 执行顺序

1. 补夹具（第 2 节 1～5）和观测接口的 `opened_by`。
2. 先跑 A1、B2、C2、D1，覆盖四条主规则，同时验证第 5 节的 1、3 两个问题。
3. 其余用例按 A → G 补齐。新增的规格文件：`real-backend-auto-run-budget.spec.ts`（A、F）、`real-backend-report-cadence.spec.ts`（B、C、D）；E、G 并进已有的两个真实后端规格。
4. 跑全量回归，截图记录 A1、B2、B7、G3。

## 7. 执行结果（2026-11-29）

真实后端、真实 Terminal Worker、隔离数据根、无头浏览器。

| 规格 | 用例 | 结果 |
|---|---|---|
| `real-backend-auto-run-budget.spec.ts` | A1/A2/A3、A4、A6、A7/E1、E2、E3、F1/F2/F3、G1/G2 | 全部通过，连跑 2 轮；E3 的去向说明按 5.1 记为已知失败 |
| `real-backend-report-cadence.spec.ts` | B2、B3、B4、B5、B6、B7、C2、C3、C5、D1、D2、D3 | 全部通过，连跑 2～3 轮；5.2 记为已知失败 |
| `real-backend-delegation.spec.ts` | B1 | 通过 |

没有单独写成用例的：
- B8：B1 已覆盖，父会话停止后子会话照常跑完并交回汇报；
- C1：C2 与后端 `test_derived_report` 已覆盖；
- C4：并发时序做不到确定，「新 Run 一并收下」已由 C2、A2、B3 确定地覆盖；
- G3：A1 的界面断言已覆盖；
- G4：侧栏状态只读 Run 状态，已由各用例的 Run 断言覆盖。

执行中改的产品代码只有一处：会话观测接口带上 `opened_by`，观测页在 Run 的创建节点显示「由用户 / 派生方 / 其他会话的消息开出、由后台结论续跑」。
