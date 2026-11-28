# Agent 交出工作（start_session / 带上下文的委派）测试与回归计划

范围：`fork_session` / `agent_fork` 移除，`delegate_task(context="fork")`，`start_session` 提议卡，复制切点前移，
`fork.cut` 投影，可写根只归委派。路径相对仓库根。

## 1. 测试分层

| 层 | 跑什么 | 入口 | 证明什么 |
|---|---|---|---|
| 规则单测 | 纯函数、值对象、校验 | `apps/backend/tests/test_session_extra.py`、`test_session_tool_scope.py`、`apps/desktop/tests/unit/*` | 类型规则、准入名单、快照契约、卡片纯渲染 |
| 后端链路集成 | 真实 actor + ReAct + SQLite + 工具执行，模型为确定性替身 | `test_start_session.py`、`test_delegate_with_context.py`、`test_derived_report.py`、`test_session_fork.py` | 建会话、汇报、撤回、收回、复制切点、缓存前缀 |
| 前端模拟后端 E2E | Vite + 内存测试服务 | `apps/desktop/tests/e2e/session-proposal.spec.ts`、`manual-fork-history.spec.ts` | 卡片点击流程、409、重试、头部文案 |
| **真实集成 E2E（新增）** | 页面 → 生产入口 `python -m app`（完整 lifespan，临时数据根）→ OpenAI SDK 真实 HTTP → 测试进程内的脚本模型 | `apps/desktop/tests/e2e/real-backend-session-handoff.spec.ts`，夹具 `real-conversation-backend.ts` | 从用户点击到汇报回流的整条链路；顺带截图检查渲染 |

真实集成夹具不碰用户数据（`CODING_AGENT_DATA_DIR` 指向系统临时目录、结束即删；排查时设 `COSIR_E2E_KEEP_DATA=1` 保留
`.cosir/logs`），不弹窗（无头 Chromium，不启动 Electron）。

## 2. 覆盖矩阵

状态：✅ 已覆盖　🆕 本次新增　⚠️ 缺口（见第 4 节）

| # | 行为 | 覆盖 |
|---|---|---|
| 1 | 提议当场返回、不建会话 | ✅ `test_start_session` · 🆕 真实集成 |
| 2 | 点开始：带上下文 → `user_fork`、全新 → `user`；`started_by`；任务说明以提议方 Agent 消息投递 | ✅ `test_start_session`（fork/fresh） · 🆕 真实集成 |
| 3 | 重复开始幂等 | ✅ 顺序两次（后端） · 🆕 真实 HTTP 再按一次；⚠️ 并发两次未测 |
| 4 | 提议所在回合撤回后不可开（409 `PROPOSAL_UNAVAILABLE`） | ✅ 后端 · ✅ 模拟 E2E 卡片文案 |
| 5 | 撤回提议回合不收回已开出的会话，它照常跑完并汇报 | ✅ 后端 · 🆕 真实集成（撤回时它正停在模型里） |
| 6 | 开出的会话每次落定汇报给提议方；用户在其中开的 Run、被用户停止不汇报/不通知 | ✅ 汇报 · ⚠️ 后两者只有委派版本 |
| 7 | 提议方不能 `session_stop` 它、`wait_messages` 不等它；`session_send` 给它开的 Run 汇报回提议方 | ⚠️ 未测 |
| 8 | 删除提议方（带/不带 fork）后开出的会话存活与汇报 | ⚠️ 未测，且有缺陷（第 4 节 D2） |
| 9 | 删除开出的会话后提议卡状态 | ⚠️ 未测，且有缺陷（D1） |
| 10 | 带上下文的委派：只读、挂所有权子树、复制工具面与配置、需要用户界面的工具被准入拒绝、同批前缀逐字节相同 | ✅ `test_delegate_with_context`、`test_session_fork` · 🆕 真实集成（工作台头部、继承历史不展示、汇报回流） |
| 11 | 带上下文的委派被撤回/上游停止时收回、汇报作废 | ✅ 委派通用路径；⚠️ 未对 `context="fork"` 参数化 |
| 12 | 复制切点：到发起调用为止；同批其他调用按未继承闭合 | ✅ `test_session_fork` |
| 13 | `fork.cut` 投影（reply / call）与头部文案 | ✅ 后端快照 · ✅ 模拟 E2E · 🆕 真实集成 |
| 14 | 可写根只归委派 | ✅ `test_session_fork` 读取边界断言 |
| 15 | `started_sessions` 快照契约、实时与冷重建一致 | ✅ 契约 · ⚠️ 实时/冷重建对照未测（D1 会让二者分叉） |
| 16 | 开出后目录推送进侧栏、结果未读标记 | 🆕 真实集成（侧栏出现、未读圆点可见于截图）；⚠️ 后端未断言 |
| 17 | HTTP 路由 404 / 409 / 200 | 🆕 真实集成覆盖 200；⚠️ 404/409 只在模拟层 |
| 18 | 重启：任务说明已入队、actor 未拉起；开出的会话运行中重启 | ⚠️ 未测（中低风险，走通用恢复） |

## 3. 回归计划

每次改动这一块，按顺序跑，前一步不过不跑后一步：

```bash
cd apps/backend && uv run pytest -q tests/test_start_session.py tests/test_delegate_with_context.py tests/test_delegate_task_context_copy_tool.py tests/test_session_fork.py tests/test_derived_report.py tests/test_session_extra.py tests/test_session_tool_scope.py
```

```bash
cd apps/desktop && npx vitest run tests/unit && npx tsc --noEmit -p .
```

```bash
cd apps/desktop && npx playwright test tests/e2e/session-proposal.spec.ts tests/e2e/manual-fork-history.spec.ts tests/e2e/real-backend-session-handoff.spec.ts
```

合入前跑全量：后端 `uv run pytest -q`，前端 `npx vitest run tests/unit` 与 `npx playwright test --project=chromium`（无头）。
真实集成用例的截图在 `apps/desktop/test-results/slot-*/real-backend-session-handoff*/`，改了界面时人工过一遍。

## 4. 发现的缺陷

| # | 问题 | 证据 | 引入 | 建议 |
|---|---|---|---|---|
| D1 | 删除开出的会话后，提议方快照的 `started_sessions` 不刷新：卡片仍显示「打开」并跳到已删的会话；冷重建后又变回「开始」，再点会开出新的 | 只在开始与冷重建时刷新（`session_service.py` `start_proposed_session`、`conversation_state_service.py` `_rebuild`），删除路径不碰 | 本次 | 删除提交后按被删会话的 `started_by` 刷新提议方；加实时/冷重建对照测试 |
| D2 | 提议方被删后，开出的会话下一次落定走异常路径（`derived_report_failed` 带堆栈），而不是设计好的「发起方已删除、记录后放弃」 | `_deliver_report` 先 `require_current_run(deriver_id)`（`derived_report.py:143`），早于 `_deliver` 里接 `KeyError` 的分支 | 既有（Agent 分叉时代就有），本次更易触发 | 「目标已不存在」在汇报目标解析一处收口 |
| D3 | 主 Agent 默认偏好 `reasoning_effort="high"`；所选模型没声明支持推理强度时，**每个 Run 都失败** | `define_agents.py:109` + `model_factory.py:91`；真实集成首跑即复现 | 既有 | 偏好在能力不支持时不生效（只有用户显式选择才是硬要求） |
| D4 | Run 在消费输入前失败时界面没有任何错误：消息停在排队态，发送键变「继续运行」 | 截图 `09-run-failed-unsupported-reasoning.png` | 既有 | 活动失败且没有回复可挂时，在对话末尾给出失败原因 |
| D5 | Agent 来信行在发送方会话还没标题时显示空的「来自」 | `agent-message.tsx:34` 直接用 `source.name`，没走 `lib/session-title` 兜底；截图 08 | 既有 | 统一经 `sessionDisplayTitle` |
| D6 | 提议卡随过程折叠：回合正常完成后过程默认收起，卡片看不见，而回复里正说「点卡片上的开始」 | 截图 00 | 本次（新卡片沿用独立工具的折叠规则） | 需要用户动手的卡片与交付卡一样，过程收起时常显 |
| D7 | 提议记录的调用 id 指向的行已不进上下文时返回 404「session not found」而非 409 | `fork_source.py:160` 抛 `KeyError`，路由映射为 404 | 本次 | 低概率；`cut_before_call` 的「找不到调用」在开始用例里转成 `PROPOSAL_UNAVAILABLE` |
