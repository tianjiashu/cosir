# 停止原因与旁路事件如实告知 Agent

起因：用户在卡片上停掉一条后台 `sleep`，模型只读到 `{"end_reason": "cancelled", ...}`，以为出了故障并重跑（会话 1 上下文第 84–86 行）。由点及面查下来约 20 处同类缺口，归为四类根因，本方案四步一起规划、分阶段交付。

**文案总约束**：给模型的文字不膨胀。一件事一句短语，按「阶段 + 原因」组合，用替换与合并现有句子抵消新增；每阶段交付时列出删掉与新增的模型可见句子。

```text
【任务类型】缺陷修复 → 功能改造：根因在契约（停止请求不带原因、通知与规则不同源、归属事后猜），不是单点文案

〔功能改造〕
  现状 → 终态：
    A 停止原因：入口知道「谁、为什么」，往下传的接口只有 停/不停（request_cancel、mark_cancelled、
      should_stop_call、Operation.stop）。终态：停止原因 StopCause 从入口原样传到产出文字的地方，
      「原因 → 给模型的话」只在一处定义。
    B 通知：「用户已停止」写死「后台工作照常」，与 StopPolicy.recalls_work 矛盾；恢复、失败不告知；
      失败汇报用给用户的中文报错。终态：通知从同一份事实推导，Run 结局给模型的英文表只有一张。
    C 文件归属：命令结束时拿「最近读到的版本」比，把命令前别人的改动也算给命令并登记成本会话写的。
      终态：命令启动时拍基线，只报命令期间的变化。
    D 旁路路径：重启只叫醒被收敛的会话与直接派生方；撤回后提议方仍收汇报；浏览器用户关标签、
      空闲时导航不告知。终态：叫醒范围复用 OutstandingWork 口径，汇报前核对提议方还认这次调用，
      用户在浏览器上的动作与「页面自关」「用户答弹窗」同一种备注写法。
  行为账：见各阶段「有意改变 / 不变」
  消费方：见各阶段
  分阶段：1 → 2 → 3 → 4，每阶段独立可验证；被取代的旧文案与旧签名在本阶段删除
```

---

## 阶段 1：停止原因契约（A 类，覆盖本次现象）——已完成

### 落地的契约

`app/core/workflow/cancel/stop_cause.py`：

- `StopCause`（StrEnum）：`user_stopped_call`、`user_message`、`user_message_elsewhere`、`agent_stopped`、`user_stopped_session`、`deriver_recalled`、`turn_withdrawn`（只进日志）、`session_deleted`、`shutdown`；`of_session(CancelReason)` 把 Session 级信号映射过来。
- `StopPhase`：`not_started` / `in_flight` / `partial` / `cut_short`（只读工作，如搜索）。
- `StopCause.describe(phase)`：一句话 = 原因短语 + 阶段短语 + 按原因的下一步（用户发起的「不要自己重做」，插话的「先回应新消息」）。宿主（浏览器）的停止原因由宿主在 `CANCELLED` 说明里给出，后端只补阶段短语。

### 与方案的出入

- 停止原因记在 `CommandJob` 上（`cancel(cause)` 记第一个），作业把它写进取消结论的 `result["stopped"]`；前台、后台、拒收三条路都读这一句。`command_results._Entry` 仍只有 `stop_requested`，不另存原因（避免第二个事实源）。
- 浏览器：`Operation.stop(reason)`，地址栏导航与关标签各给一句；`browser_act` 的 `CANCELLED` 建议改为「先观察页面，不要自己重做」。标签被关是谁关的留给阶段 4（宿主备注）。
- `terminal_read` 读到被停下的命令仍显示 `ended · cancelled`：同一步里后台结论紧接着到、带着谁停的那句，不在两处重复。
- 让位：Session 级 `CancelReason` 新增 `yielded`（强度 让位 < 用户 < 上游），落库 `yielded_to_user`；派生方收到「让位暂停、可用 session_send 接着来」（`DerivedReport._for_yield`），子会话不再收到「用户已停止」。

### 删掉的模型文字

`_CANCELLED_REASON`、`_APPROVAL_CANCELLED` 五句、`STOPPED_IN_FLIGHT_REASON`、`_NOT_STARTED_REASON`、搜索两句、`"The command was cancelled before launch."`、`terminal_write` 启动中被停的错误句；新增一张原因表（9 条短语）+ 四条阶段短语 + 三条下一步，`decision_expiry` 新增 `run_recalled` 一句、`progress` 与汇报各新增一句让位说明。

### 验证

`tests/test_stop_cause.py`（文案、映射、点名优先、原因只升不降、结论带原因）；`test_execute_terminal_background` 断言用户停止前台命令时的说法；`test_host_link` 区分后端与宿主停下；`test_reporting` 覆盖让位不被说成用户停止；`test_terminal_approval_input` 断言子 Agent 让位原因。

---

## 阶段 2：通知与汇报从事实推导（B 类）——已完成

- `drive_notices`：「用户已停止」泛化为回合级通知 `previous_run_ended`（种类改名）。用户停止时按 `StopPolicy.recalls_work` 说后台工作还在 / 已一起停下；上一个 Run 失败时说 `Your previous run <原因>.`；恢复同一个 Run 时补「The user asked you to continue from where it stopped.」。上游停止、让位、重启不说（各有交代处）。
- 新模块 `app/core/workflow/run_outcome_for_model.py`：结束原因 → 给模型的英文短语，配置类错误说明「重试无用」、临时故障说明「重试可能有效」，未登记的 code 不外泄。`session_read` 进度、派生失败汇报、`session_send` 被扣住时的原因三处都读它；`progress._END_REASONS` 与汇报里的中文 `error.message` 删除。
- 重启的结束原因收进 `Constant.Run.RUN_END_REASON_RUNTIME_RESTARTED`（原为 `recover_service` 的模块私有常量）。
- 汇报：失败的最终汇报用 `FAILED_FINAL_FOLLOW_UP`（按原因决定重试或告诉用户），不再说「接着做它解锁的步骤」。

与方案的出入：**收回时作废派生方消息的条数不再写进停止通知**。条数产生在收回时（actor 的停止路径），通知在 Run 落定时由 `reporting` 另行构造，要把条数跨时机带过去得在 actor 上加一份暂存状态，只为一个罕见情形；派生方已从同一条通知得知「它不会再汇报」，丢掉的消息不影响它的下一步。

验证：`test_runtime_notice`（结束方式 × 撤回、后台工作去留、失败原因、恢复）、`test_run_outcome_for_model`、`test_agent_message`（失败最终汇报的下一步）、`test_session_management`（进度结束原因）。

---

## 阶段 3：文件归属在命令启动时拍基线（C 类）——已完成

- `FileKnowledge.on_disk()`：读过的路径此刻的磁盘版本；`changed_since(baseline)`：与基线比。`stale()` 改为复用 `on_disk()`。
- `execute_terminal`：命令启动前记下 `reads_at_start`，结束时只报与它不同的路径，`record_command` 也只登记这些；`_read_files_changed` 的 docstring 改为实际的比对起点。
- `FileWriter.describe(writer, reader_session_id=, running=)`：「谁改的」措辞一处定义，读后变更通知与写前拒绝共用（原 `ReadChanges._writer` 删除）；读者自己的会话说成「by your own earlier edit / likely by one of your own commands」，不再说「by session N」。
- `write_policy`：「the file changed after you last read it」后面带上修改者。

验证：`test_execute_terminal_background` 新增「启动前的改动不算在命令头上、也不登记」，并断言写前拒绝说出修改者；全量后端测试通过。

---

## 阶段 4：旁路路径补齐（D 类）——已完成

- 重启：先写测试复现了「子会话空闲（交过中间汇报、名下命令还在跑），派生方挂在 wait_messages 上，重启后永远挂着」。`RecoverService._waiting_ancestors` 沿派生链把当前 Run 挂起的祖先都加进通知名单；投给派生方的重启通知点名被中断的子会话，并说「它们还在，用 session_send 续上，不要重新委派」。
- 撤回：提议方上下文里已没有那次 `start_session`（回合被撤回，`DerivedReport._proposal_withdrawn`，`ContextStore.call_in_context`）时，开出的会话落定不交汇报、不开提议方的新 Run，只投一条不唤醒的通知 `withdrawn_proposal_settled`（来由 + 用得上再 `session_read`，不带结果正文）。理由：撤回多半是改了说法重发，完全不说会让提议方把同一件事再做一遍；照常汇报又会让它在用户撤回后自己动起来、读一份不记得来由的报告。`test_start_session` 原先断言「撤回后仍汇报」，按新规则改写。
- 浏览器（宿主备注，写进 `TabLog`，Agent 下一次看页面时读到）：用户关掉 Agent 开的标签 →「tab X was closed by the user」写到当前标签并转交未读备注（与页面自关共用 `handOver`）；Agent 空闲时用户在地址栏导航 →「the user navigated this tab (<地址>)」；用户在页面上打字 → 每次观察之间至多一条「the user typed on this page since your last look」（`TabLog.noteSinceLastLook`）。
- `terminal_write` 二次填入被拒：按 `prompt_input` 说「the user is typing at this prompt」或「you already filled a command at this prompt」。

与方案的出入：**分叉身份声明不改**。核实发现 `ForkSource.require_settled` 在切点之前还有后台命令或子会话在跑时直接拒绝分叉，继承来的历史里不会有「可能仍在来源运行」的后台占位，调查报告里这一条不成立。

---

```text
【链路复用】
  直接复用：cancellation_registry.reason()（run_cancellation_registry.py:44）；StopPolicy.recalls_work
    （stop_policy.py:36）；OutstandingWork（core/orchestration/outstanding_work）；write_attribution 与
    ReadChanges 修改者措辞（read_changes.py:65）；TabLog 备注与 gone() 转交（browser-host.ts:534）
  改造后复用：tool_call_cancellation_registry 与 command_results 的停止接口带原因（全部调用方同步改，
    不留无原因的旧签名）；terminal_approval 的 CancelCause 并入 StopCause；Operation.stop 带原因
  无可复用：Run 结局的英文表（现有 progress 与 reporting 各一份，合并为一）

【问题清单】
  1 后台单停不带原因 / command_results.py:186、execute_terminal.py:693 / 契约 / 高（已核）
  2 前台取消「the user or the run」/ execute_terminal.py:145 / 契约 / 高
  3 上游停止被说成用户：提问作废 session_actor.py:624（已核）、在途 cancellable_wait.py:28、
    未开始 tool_executor.py:37、搜索 / 契约 / 高
  4 审批 call_cancelled 无原因无下一步 / execute_terminal.py:186 / 契约 / 高
  5 子 Agent 审批被父页输入取代落库为用户停止 / yielding.py:84、session_execution.py:99 / 契约 /
    中 / 待验证：派生方确实收到「连同后台工作一起停止」
  6 用户导航打断浏览器操作被说成「停止」并建议重试 / operation.ts:178、errors.py:103 / 契约 / 中高
  7 「用户已停止」与收回规则矛盾 / drive_notices.py:36、stop_policy.py:36 / 结构 / 高（已核）
  8 恢复不告知、失败恢复无通知 / drive_notices.py:62 / 结构 / 中高
  9 失败汇报用中文用户文案 / reporting.py:248 / 契约 / 高（已核）
  10 命令结束把他人改动算给命令 / execute_terminal.py:842、knowledge.py:95 / 结构 / 高（已核）
  11 重启后挂起的上级不被叫醒 / recover_service.py:73 / 结构 / 中 / 待验证
  12 撤回提议回合后仍向提议方汇报 / reporting.for_settled_run / 结构 / 中高
  13 浏览器用户关标签、空闲导航不告知 / browser-host.ts:328 / 结构 / 高

【选定路线】
  按根因改契约，入口声明原因、一处定义文案；四阶段依次交付。
  被否：① 系统提示词加「cancelled 多半是用户停的」——症状补丁，且猜错时更糟；② 每处文案各自补一句
  ——文案散落、继续各说各话、prompt 膨胀；③ 只做阶段 1——B/C 两类有「与事实相反」的文字，留着同样诱发幻觉。

【改动账本】（预估，交付以 git diff --stat 对账）
  精简：_CANCELLED_REASON、_APPROVAL_CANCELLED 五句、STOPPED_IN_FLIGHT_REASON、_NOT_STARTED_REASON、
    搜索两句、_EXPIRY_REASONS 的 run_stopped、progress._END_REASONS、reporting 中文拼接、
    FINAL_FOLLOW_UP 不分成败的那句、terminal_approval.CancelCause、_Entry.stop_requested，约 −120 行
  新增：stop_cause.py 约 +70；run_outcome_for_model.py 约 +40；各入口与登记表传参约 +80；
    通知分支约 +40；文件基线约 +25；重启叫醒范围约 +40；宿主备注与 stop(reason) 约 +60；
    测试约 +350
  净变化：生产代码约 +235，测试约 +350
  模型可见文字：取消类由约 7 处各自的长句（约 1.5k 字符）收为一张原因表 + 三条阶段短语（约 0.9k）；
    通知只改写不新增条目，新增 run_failed 一句
  命名：
    app/core/workflow/cancel/stop_cause.py —— 正向：找「停止原因」落在 cancel 目录；反向：后端 core
      的取消域、停止原因
    app/core/workflow/run_outcome_for_model.py —— 正向：找「Run 结局怎么告诉模型」；反向：Run 结局
      给模型的文字（与给用户的 run_failure.py 并列）
  同步：AGENTS.md「进程生命周期边界」的单停描述、「工具 UI」错误三通道不涉及；
    tool_ui_display_contract.md 不涉及

【刻意不做】
  - 撤回后外部副作用不回滚：已在 AGENTS.md 待办「撤回」。
  - 提议被 ✕ / 开出的会话被删除或停止不告知提议方：提议方不在等它们，告知只增加噪音。
  - 被扣下的消息并入时 time 取并入时刻：属于时间语义而非归属，单独处理。
  - 恢复后的委派子会话重复汇报：委派子会话对用户只读，先确认前端是否能恢复它，可达再处理。
  - 交互终端「填入的命令是否被用户执行」不告诉 Agent：现有设计有意如此。
  - 通知 PROMPT_GUIDE「不要回应」与单独唤醒的张力：置信度低，没有真实失败案例。
```
