# 接入 Anthropic 原生 SDK：全面适配方案

> 状态：阶段 1 到 5 已全部实施并验证，未提交；与方案的偏差、验证结果与遗留问题见文末「十、实施记录」，正文里与实现不一致的几处已按实现更正并标注。独立测试计划见 `anthropic-native-sdk-test-plan.md`。
> 后端路径以 `apps/backend/app/` 为根，前端以 `apps/desktop/` 为根。Anthropic 的事实来自 `claude-api` skill 与官方文档，并经实测（累计约 1.6 美元，Opus 5.5 为主、Fable 5.2 复核）。标「已实测」的有本仓观测，标「未抽查」的只来自子 Agent 报告。

## 一、要做成什么

**用户要的**：在系统配置里选「Anthropic」、贴上 Key，模型和它们的能力自动列出来；回到对话选 Claude、选推理强度，像用现有模型一样长时间干活——读写文件、跑终端、用浏览器和 MCP、委派子 Agent、分叉、撤回——都不出错；用量和上下文占用显示是对的；提示词缓存在起作用。

**最不想看到的**：会话跑到一半 400 卡死；配置页要用户猜「这个模型支不支持思考」；用量数字悄悄错了；换成 Claude 后一半工具用不了。

**产品上的三个判断**

1. **协议是连接的事实，不是模型的。** 一个连接 = 协议 + 地址 + Key。建好之后协议不能改（改协议等于换一个连接）。
2. **能力谁知道谁说。** Anthropic 的模型列表接口直接给出上下文窗口、是否支持图片、支持哪几档强度（已实测），用户不该再手填。OpenAI 兼容接口给不出，才由用户声明，而且只声明它真给不出的那两项。
3. **推理强度是「有哪几档」，不是「支不支持」。** 不同模型档位不同（Opus 5.5 五档，Sonnet 4.6 四档），用一个布尔开关表达不了。

## 二、调研结论：现有结构哪里容不下

### 模型能力这一组开关是个陷阱（独立于 Anthropic，本来就该改）

| 字段 | 实际作用 | 证据 | 结论 |
|---|---|---|---|
| `supports_thinking` | 只决定实时流里发不发「思考中」这个阶段。请求照样带 `thinking: enabled`，推理原文照样落库、照样回传；前端没有任何地方读它 | `core/workflow/workflow.py:51`、`core/llm_provider/model_factory.py:41`、`message_codec.py:71-73`；前端 `lib/model/catalog.ts:37-47` 不映射 | 删除 |
| `supports_reasoning_effort` | 不勾的话，主 Agent 每次运行必然失败：主 Agent 固定偏好 `high`，`resolve_chat_model` 见到「有强度但模型不支持」直接抛 `ValueError`，Run 以 `workflow_graph_failed` 落定。而且不勾时发给模型的强度是写死的 `max`，并不是「不发」 | `core/agents/define_agents.py:107`、`core/agents/resolved_model.py:67`、`model_factory.py:40, 91-92`；子 Agent 在进程内复现过，无测试覆盖 | 换成「有哪几档」 |
| `supports_image` | 新输入带图时拦截、工具图片换成说明 | `assistant_transport/service/user_input_service.py:65`、`core/workflow/node_helper/tool_observation_projection.py` | 保留 |
| `context_window_k` | 只用于显示上下文占用，没有任何超限判断 | `core/workflow/run_ledger.py:69` | 保留 |

配置页上这三个开关默认全不勾、没有任何说明（`components/configuration/models/model-capability-fields.tsx:7-18`）。按默认值添加一个模型，测试能通过、能保存，然后一发消息就失败。这正是你说的「去掉可选的是否开启思考」要解决的问题，而且比预想的更该删。

### 模型边界把 OpenAI SDK 当成了内部契约

`RuntimeContext.model` 标注为 `OpenAIChatModel`，`model_node` 直接读 OpenAI 流事件的 `delta.model_extra`，assistant 行的用量存的是 `openai.types.CompletionUsage`（`core/workflow/execution_state/runtime_context.py:62`、`core/workflow/nodes/model_node.py:101-121`、`models/message_context/message_metadata/assistant_message_metadata.py:14`）。第二个协议进来，要么冒充 OpenAI 事件，要么先把边界改对。

### 其余顺带查到、本次一并处理的

| 现象 | 证据 | 处理 |
|---|---|---|
| `ModelSettings.drop_params`、`stream` 没有任何读取方 | `core/agents/resolved_model.py:65-66` 只复制 | 删除 |
| `temperature`、`top_p`、`seed`、`reasoning_effort` 为空时以 JSON `null` 显式发出 | `model_factory.py:47-53`；子 Agent 用 MockTransport 实测 | 没设置就不发 |
| Run 失败只会归成「超时」「网络错误」两类，其余十个模型错误种类及其文案没有生产方 | `core/llm_provider/model_failure.py:108-132`、`models/enums/error_kind.py:6-27`、`core/workflow/run_failure.py:30-57` | 归类搬到各协议实现里，把这些种类用起来 |
| 模型发现失败一律返回空列表，界面显示「接口没有返回模型列表」，其实是鉴权失败或网络不通 | `service/model_config/model_discovery_service.py:22-88`；前端 `components/configuration/models/use-model-discovery.ts:33-39` | 发现失败带上原因 |
| 分叉会改写切点前已发给模型的 tool 结果正文 | `service/session/fork_source.py:232-240`；已实测会 400 | 阶段 3 |
| 两处缓存命中率算法不同 | `components/conversation-runtime/usage-display.tsx:65-67` 与 `components/session-observer/message-model.ts:215-235` | 用量归一后只留一种 |

## 三、终态

### 配置契约

```text
ModelConnectionEntry
  id, name
  protocol: "openai" | "anthropic"        新增，建好后不可改
  base_url                                Anthropic 可留空（用官方地址）
  api_key
  models: ModelEntry[]

ModelEntry
  model_name
  context_window_k
  effort_levels: ["low", "medium", "high", "xhigh", "max"] 的子集   取代 supports_reasoning_effort
  supports_image
  （supports_thinking 删除）
```

- 推理强度从三档扩到五档：`low` 低、`medium` 中、`high` 高、`xhigh` 超高、`max` 最高。
- `effort_levels` 的来源：Anthropic 连接来自模型列表接口，界面不可编辑；OpenAI 连接固定写入 `low / high / max`（与今天实际发出的一致），界面不提供开关。
- 强度的取值规则只在一处：用户在输入框选的强度不在模型档位里 → 发送时拒绝（现有 `REASONING_EFFORT_UNSUPPORTED`）；Agent 配置里的偏好不在档位里 → 取模型档位中最接近的一档，不让 Run 失败。主 Agent 的 `ValueError` 陷阱随之消失。

### 模型边界

```text
core/llm_provider/
  chat_model.py           基类 ChatModel：stream / complete_json / close，以及各协议自己的事实
                          （发现模型、失败归类、默认地址、支持的采样参数）；流帧与归一响应
  openai_model.py         OpenAIChatModel
  anthropic_model.py      AnthropicChatModel
  anthropic_messages.py   规范消息 ⇄ Anthropic 请求（合并 user 消息、工具声明、缓存断点）
  model_usage.py          归一用量
  model_factory.py        只按连接的 protocol 分派
```

流帧是 cosir 自己的形状，SDK 类型不出这个目录：

```text
ModelStreamFrame   text_delta / reasoning(是否在思考) / tool_delta / response(累计)
ModelResponse      message(规范 assistant 消息) / completion_id / model
                   stop: end | tool_use | truncated | refusal | context_full
                   stop_reason(厂商原值) / stop_detail(厂商的说明) / usage(归一)
```

规范对话格式不变，仍是 OpenAI chat 消息（一行一条消息，tool 结果各占一行）。Anthropic 的回放状态存在 assistant 行正文的新键 `anthropic_content`（原生块列表原文，含签名），只有 Anthropic 实现读写，分叉按行复制时自然带走。

### 界面

**添加连接**（`components/configuration/models/`）

```text
┌ 添加连接 ─────────────────────────────────────────────────────┐
│ 接口协议   ( OpenAI 兼容 )  ( Anthropic )                      │
│ 连接名称   [ Anthropic                    ]                    │
│ API 地址   [ 留空使用官方地址              ]   ← Anthropic 可空 │
│ API Key    [ ••••••••••••            👁 ]                      │
├───────────────────────────────┬───────────────────────────────┤
│ 可选模型（来自接口）           │ 已选 2 个模型                  │
│ ☑ Claude Opus 5.5             │ Claude Opus 5.5                │
│ ☑ Claude Sonnet 5.5           │   1M · 图片 · 强度 5 档         │
│ ☐ Claude Fable 5.2            │ Claude Sonnet 5.5              │
│ ☐ Claude Haiku 5.5            │   1M · 图片 · 强度 5 档         │
│                               │                               │
│ 获取失败时在这里写明原因：      │ OpenAI 兼容时每行可编辑：       │
│ 「鉴权失败，请检查 API Key」    │   上下文 [128] K  ☐ 图片输入    │
├───────────────────────────────┴───────────────────────────────┤
│                                   [取消] [测试并保存 2 个模型]  │
└───────────────────────────────────────────────────────────────┘
```

| 位置 | 现状 | 终态 |
|---|---|---|
| 协议 | 没有 | 添加时第一项选择；保存后在连接卡标题旁显示，不可改 |
| 模型能力 | 三个无说明的复选框加上下文窗口，对所有模型一样 | Anthropic：只读摘要，来自接口。OpenAI 兼容：上下文窗口 +「图片输入」一个复选框，带一句说明 |
| 手动输入模型名 | 始终可用 | 只对 OpenAI 兼容保留；Anthropic 的能力必须来自接口，不能手填 |
| 发现失败 | 一律「接口没有返回模型列表」 | 写明原因（鉴权失败 / 地址不对 / 网络不通） |
| 测试失败 | 一句受控文案 | 受控文案之下再给一行厂商原话（如「此模型要求开启 30 天数据保留」），只在配置页显示 |
| 「端点不存在」文案 | 写死「OpenAI 兼容接口（通常形如 /v1）」 | 按协议给不同提示 |

**输入框的模型选择**（`components/composer/composer-model-selector.tsx`）

- 强度单选按所选模型的档位渲染：两到五个选项，`低 / 中 / 高 / 超高 / 最高`。换模型时原强度仍在新模型档位里就保留，否则回到 `高`（没有 `高` 就取最接近的）。
- 用词统一成「推理强度」（现在同一概念有「推理」「思考」「推理强度」三种叫法）。

**子 Agent 配置**（`components/configuration/agents/agent-configuration-form.tsx`）

- 推理强度下拉列出五档加「跟随默认」，旁注「所选模型没有这一档时取最接近的」。
- 温度、Top P 旁注「仅 OpenAI 兼容模型生效」（Claude 5.x 发了就 400，所以 Anthropic 实现不发）。

**用量**

- 回合脚注的用量弹层多一行「缓存写入」；观测页的用量页签同样加上，并补上它一直缺的「推理」。
- 上下文占用环不改，口径仍是「最近一次请求的输入总量 ÷ 窗口」。

### Anthropic 侧的请求

| 项 | 做法 | 依据 |
|---|---|---|
| 思考 | `thinking: {type: "adaptive", display: "updates"}`（beta）；不可关。推理原文不回传，有文字的思考块是工具调用之间的进度说明，并进正文作旁白 | 文档；实测 |
| 强度 | `output_config.effort`，始终显式发送（各模型默认档不同） | 文档 |
| 采样参数 | 不发 | 5.x 上 400 |
| 最大输出 | 未配置时 64000 | 文档建议；思考也计入 |
| 系统提示词 | 顶层 `system` 一个文本块，带缓存断点 | 文档 |
| 消息 | 连续的 tool 行与 user 行并成一条 user 消息，`tool_result` 块在前、文本与图片在后 | 已实测（T2、T12） |
| 工具 | `{name, description, input_schema}`，`ToolDefinition.strict` 为真的加 `strict: true` | 已实测 |
| 内置延迟工具 | 一并放进 `tools`，带 `defer_loading: true`，不 strict；`tool_search` 的结果文字不变 | 已实测 |
| MCP 工具 | 在加载它的那一批结果之后、下一条 assistant 之前追加一条 `role: system` 消息，用 `tool_addition` 按值给出定义（beta `inline-tools-2026-09-15`）；定义取加载时的快照，同名工具的定义变了才再追加 | 已实测：能调用，思考块仍有效；system 消息后面再跟 user 消息会 400 |
| 历史编辑检查 | 显式 `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`（beta），响应里非空的 `input_transformations` 记日志：换模型或换账号是预期（info），其余是历史被改写（error） | 已实测；同一模型下不应触发，触发即 bug |
| 缓存 | `system` 上一个显式断点 + 顶层自动缓存；支线在最后一条历史块上放断点 | 已实测（T6、T9） |

**结束原因**

| 厂商原值 | 归一 | 处理 |
|---|---|---|
| `end_turn` | `end` | Run 完成 |
| `tool_use` | `tool_use` | 进工具分支 |
| `max_tokens` | `truncated` | 有调用则由执行层对残缺参数给失败观察；没有则完成但不算最终回复 |
| `refusal` | `refusal` | 响应不进上下文，Run 以「模型拒绝」失败（错误种类 `MODEL_CONTENT_BLOCKED` 已存在） |
| `model_context_window_exceeded` | `context_full` | Run 以「上下文已满」失败（`MODEL_CONTEXT_WINDOW_EXCEEDED` 已存在） |

**用量归一**（已实测原始形状）

| cosir 字段 | OpenAI | Anthropic |
|---|---|---|
| `input_tokens` | `prompt_tokens` | `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`（它的 `input_tokens` 只是没走缓存的余量，常常是个位数） |
| `cache_hit_tokens` | `cached_tokens` | `cache_read_input_tokens` |
| `cache_write_tokens`（新增） | 无 | `cache_creation_input_tokens` |
| `cache_miss_tokens` | 输入减命中 | 同一推导 |
| `output_tokens` | `completion_tokens` | `output_tokens` |
| `reasoning_tokens` | `reasoning_tokens` | `output_tokens_details.thinking_tokens` |
| `total_tokens` | `total_tokens` | 输入总量加输出 |

流式下以最后一个 `message_delta` 的用量为准（它带累计全量），只读 `message_start` 会把输出记成个位数。

## 四、〔功能改造〕

### 行为账

**不变**

- 规范对话格式、`session_contexts` 行模型、回合、撤回、HITL、后台结算、配置变化通知。
- OpenAI 兼容连接的请求内容（除了空值不再以 `null` 发出）、流式表现、用量口径。
- 工具 schema 的形状与 strict 的集合（已落地）。

**有意改变**

- 模型不再有「思考」「推理强度」两个开关；所有模型都能选强度，档位由模型决定。
- 推理强度五档；现有的 `low / high / max` 语义不变。
- 「思考中」的状态按厂商是否真的发来思考增量显示，不再看配置。
- 模型错误归类变细：鉴权、限流、额度、请求被拒、模型不存在、服务异常、被拒绝回答、上下文已满各有文案，不再全是「运行失败」。
- 分叉：未继承的调用不再改写 tool 正文，改由分支的身份通知说明。
- 用量多一项缓存写入；两处缓存命中率统一成一种算法。
- `models.json`、数据库、前端本地保存的模型选择都是破坏性变更，旧数据删除。
- Claude 模型下工具调用之间的旁白来自思考块里的进度说明（阶段 5 已做）；代价是推理摘要不再回传，观测页里 Claude 行的「思考内容」只有这些说明。

### 消费方

**后端**

| 消费方 | 怎么跟着改 |
|---|---|
| `models/model_config_file.py`、`model_config_record.py` | 加 `protocol`、`effort_levels`，删两个开关 |
| `models/enums/reasoning_effort.py`、`storage/model/run_model.py:31-36` 的 CHECK 约束 | 五档 |
| `service/model_config/model_config_service.py:86-110`（`check_launch_config`）| 按档位校验 |
| `core/agents/resolved_model.py`、`model_settings.py` | 带上协议与档位；强度取值规则落在这里；删 `drop_params`、`stream` |
| `core/agents/define_agents.py:107`、`service/configuration/agents/builtin_agents.py:184` | 去掉 `stream=True` |
| `service/model_config/model_discovery_service.py`、`core/llm_provider/model_probe.py` | 发现与失败归类下沉到各协议实现；服务只编排 |
| `api/configuration/models.py` 与请求响应 schema | 发现接口带协议、返回能力与失败原因；测试结果带厂商原话；`openapi.json` 重新生成 |
| `core/workflow/workflow.py:49-61`、`execution_state/runtime_context.py:62` | 标注改基类；删 `thinking_channel` |
| `core/workflow/nodes/model_node.py`、`node_helper/model_stream_state_machine.py` | 读流帧；按归一的结束语义分支 |
| `core/context/runtime_message_context_manager.py:470-549` | 直接收规范消息；id 改名走 `message_codec` 统一入口（同时改原生块） |
| `core/workflow/branch/session_title.py`、`nodes/structured_output_node.py` | `complete_json` 返回归一响应 |
| `core/workflow/run_driver.py:163-174`、`core/llm_provider/model_failure.py` | 失败归类问模型实现 |
| `core/workflow/execution_state/run_usage_stats.py`、`models/run/run_usage.py`、`assistant_transport/state/` 的用量、`assistant_metadata.usage` | 加 `cache_write_tokens`；行级用量换成归一结构 |
| `api/schemas/response/SessionObservationResponse.py:73-87` | 推理文本经 `message_codec` 的读取入口取；用量直接读 |
| `core/tool/schemas/request_tools.py`、`RuntimeContext.request_tools` | 把整个 `RequestTools` 交给模型实现，并给出「哪次 `tool_search` 加载了哪些外部定义」 |
| `service/session/fork_source.py:225-245, 286-314` | 只复制；身份通知带未继承的调用 |
| `utils/http_proxy.py` | 多出一个给 Anthropic 用的 `httpx2` 客户端构造，代理规则共用 |
| `pyproject.toml`、`apps/desktop/scripts/stage-backend.mjs` | 加 `anthropic` 依赖；打包后做一次启动冒烟确认依赖被收进去 |

**前端**

| 消费方 | 怎么跟着改 |
|---|---|
| `lib/api/model-connections.ts` | 类型跟随契约 |
| `components/configuration/models/` 下 `connection-fields`、`add-models-editor`、`model-picker`、`model-draft-list`、`model-capability-fields`、`model-capabilities-editor`、`model-connection-card`、`use-model-discovery`、`test-model-drafts` | 见「界面」 |
| `lib/model/reasoning-effort.ts`、`catalog.ts`、`model-selection-store.ts`、`components/model/model-selector.tsx` | 五档；目录带每个模型的档位；选择按档位收敛 |
| `components/composer/composer-model-selector.tsx` | 强度选项来自所选模型 |
| `components/configuration/agents/agent-configuration-form.tsx`、`lib/agent-editor/model-settings-form.ts` | 五档；删 `drop_params`、`stream`；两处旁注 |
| `lib/assistant/contract.ts:126-134`、`snapshot-validation.ts`、`components/conversation-runtime/usage-display.tsx` | 加缓存写入 |
| `components/session-observer/message-detail.tsx`、`message-model.ts` | 读归一用量；命中率用同一个函数 |
| `tests/e2e/test-server.mjs:960-976`、`real-conversation-backend.ts`、`model-config-panel.spec.ts` 等 | 夹具跟随契约 |

只用到消息类型的二十多个后端文件（`message_bodies/*`、`tool_call_closure.py`、`snapshot_rebuild.py` 等）不动：规范格式没变。

### 分阶段

| 阶段 | 做什么 | 怎么验证 | 删什么 |
|---|---|---|---|
| 0 已完成 | 实测；合并读文件工具；strict 按工具声明 | 见第七节 | — |
| 1 能力与强度 | 删两个开关、`effort_levels`、五档、强度取值规则、删死字段、空值不发；配置页与选择器跟改 | 后端与前端测试全绿；用现有的 OpenAI 兼容模型真实跑一次；新增测试：按默认值添加的模型能正常开 Run | `supports_thinking`、`supports_reasoning_effort`、`drop_params`、`stream`、`thinking_channel` |
| 2 模型边界 | 基类、流帧、归一用量（含缓存写入一路到界面）、失败归类与发现下沉 | 现有测试全绿；真实 OpenAI 兼容模型冒烟；用量弹层数字与改前一致 | `model_probe._classify` 的硬编码、`usage_from_response`、`complete` 的 `response_format` 参数 |
| 3 历史只追加 | 分叉不再改写 tool 正文 | 单测断言分支的请求消息以来源那次请求为前缀；真实模型看分叉后缓存命中不归零 | 对已有 tool 行的正文替换 |
| 4 接入 Anthropic | `protocol`、`AnthropicChatModel`、消息转换、思考回放、延迟工具、缓存、拒绝、发现与测试；配置页的协议选择；清理提示词里要求模型写出推理的措辞 | 单测：消息转换确定（同一批行转两次相同，追加行后旧部分不变）。真实会话：多轮工具、浏览器、MCP、委派、撤回、分叉、换模型，`input_transformations` 全程为空，缓存读取逐轮增长。打包后启动冒烟 | — |
| 5 进度旁白 | `display: "updates"`（beta），把非空思考块投影成旁白 | 真实会话里工具之间出现旁白，回传后仍无丢弃 | — |

阶段 1 到 3 与 Anthropic 无关，每一步都能单独验证、单独带来好处。阶段 4 的真实验证预计花费 2 到 3 美元。

## 五、【链路复用】

**直接复用**

- 系统提示词固化与配置变化通知（`session_runtime/session_runtime_space.py`、`core/workflow/notices/request_notices.py:36-63`）——正是 Anthropic 要的「历史只追加」形状。
- 工具 schema 导出与 strict 声明（`core/tool/schemas/model_tool_schema.py`、`tool_definition.py`，已落地并实测）。
- 延迟工具目录与加载事实（`core/tool/handler/deferred/deferred_catalog.py`、`handler/tool_search.py:94-104`）。
- 附件解析（`core/context/vision_input.py:14-41`）、工具图片通道（已实测形状被接受）。
- 残缺工具参数的失败观察（`core/llm_provider/message_codec.py:82`）。
- 模型错误种类与文案（`models/enums/error_kind.py`、`core/workflow/run_failure.py:30-57`）——现成的，只是没人产出。
- 连接测试入口（`probe_chat_model` 发一次流式请求、读到第一帧即成功）与失败文案目录（`service/model_config/probe_failure_messages.py`）。
- 配置页的整体流程：左右两栏选模型、逐个测试、只保存通过的。

**改造后复用**

- `OpenAIChatModel`：成为基类的一个实现。原调用方不再拿到 SDK 事件；没有靠参数或标志位换复用。
- `message_codec`：成为规范消息唯一的编解码处，多出 id 改名与推理文本读取两个入口。
- `RequestTools`：从「只给基础 schema」变成整个交给模型实现，由各协议决定怎么发。OpenAI 仍只发基础 schema，行为不变。
- `ForkSource.identity_notice`：多承载「哪些调用没继承到结果」。

**无可复用**：Anthropic 的请求与流事件转换。查过的相近能力只有 `openai_model.py` 与 `message_codec.py`。SDK 自带的 `anthropic.transform_schema` 查过，strict 的导出已经自己做了同样的事且不依赖 SDK，不用它。

## 六、【选定路线】与【刻意不做】

**路线**：结构化改造。先把「能力」「模型边界」「历史只追加」三处改对（各自都有独立价值），再加一个协议实现。

**被否的方案**

| 方案 | 否决理由 |
|---|---|
| 走 Anthropic 的 OpenAI 兼容端点 | 固定参数 400；拿不到缓存、强度、思考回放、拒绝 |
| 内部格式改成 Anthropic 块格式或自造中立格式 | tool 结果要并进 user 消息，与「一行一条 tool 结果、原位结算」的存储冲突；签名思考块换成什么格式都是不透明载荷，只是把二十多个文件的类型名换一遍 |
| Anthropic 实现冒充 OpenAI 流事件 | 块顺序与签名无处安放；下次加协议还得再冒充 |
| 保留 `supports_reasoning_effort` 布尔值，Anthropic 另加档位 | 同一事实两种表达；陷阱还在 |
| 给 Anthropic 也让用户手填能力 | 接口明明给得出，手填只会填错 |
| 不开 strict 的工具导出成可选参数可省略的形状 | 有本地默认值的参数（如 `intent`）会被模型省掉（已在测试里暴露） |

**刻意不做**

| 事项 | 理由 |
|---|---|
| 第三方的 Anthropic 兼容网关 | 思考回放、延迟工具都依赖 beta 头，这些网关是否接受无从保证；模型列表接口也未必给能力。第一版只保证官方接口：能力必须来自接口，拿不到就不能添加。地址仍可填，想试可以试 |
| 拒绝回答时自动换模型重试（服务端 `fallbacks`） | Anthropic 建议默认开启。但 cosir 的 Run 冻结了模型，换模型应答会让「这个 Run 用的是哪个模型」与事实不符，要先设计怎么呈现。第一版如实报告拒绝 |
| 上下文压缩 | cosir 对任何模型都没有压缩，是独立能力；1M 窗口下不是接入的前提 |
| 每条消息单独调强度、1 小时缓存、空闲保活 | 进一步的缓存优化，要先有阶段 4 的真实用量 |
| 自动探测 OpenAI 兼容模型是否支持图片 | 可以在测试时发一张小图来探测，但有些厂商会接受后忽略图片，探测结果不可靠；保留一个带说明的复选框 |
| 输入框里提前拦截「这个模型不支持图片」 | 现有缺口（目录映射了但没人用），与本次无关 |
| 结构化输出节点改用 Anthropic 原生的 schema 约束 | 现有的指令加校验加重试对两个协议都成立 |
| 重新拉取已添加模型的能力 | 能力在添加时取一次；厂商改动已发布模型的窗口大小极少见，真遇到删掉重加即可 |
| Bedrock / Vertex / Foundry | 各有独立 client，将来各是一个协议取值 |
| API Key 明文回传前端 | 现有行为，属于安全与权限那一批 |

## 七、已实测的事实（阶段 0 摘要）

逐请求日志与脚本在 scratchpad，不在仓库。

**思考回放**

| 用例 | 结果 |
|---|---|
| 账号是否强制 | 改了历史再回传思考块，不带任何 beta 头也是 400。Opus 5.5 与 Fable 5.2 都如此 |
| 落库往返 | 响应以 JSON 存取后回传，签名有效 |
| 通知追加、连续多条 user 消息 | 高强度下工具之间有思考块，全程通过 |
| 撤回回合 | 去掉末尾回合、保留夹在其中的 user 行、再追加，通过 |
| 分叉，前缀一致 | 来源与分支各自继续，通过 |
| 分叉，改写前缀里的 tool 结果 | 400（`drop_block` 下是丢弃其后的思考块） |
| 换模型 | Opus 5.5 的块发给 Sonnet 5.5 被丢弃、请求成功；换回后原块仍可读 |
| 跨协议历史 | 前面是无思考的回合、`call_` 形状的 id，或含未声明工具的调用，Claude 都能接着跑 |
| 思考块不是每次都有 | 低强度下常直接发工具调用；转换与测试不能假设回合以思考块开头 |

**工具**

| 用例 | 结果 |
|---|---|
| 调用未在 `tools` 声明的工具 | 做不到：模型想调，实际只能再调一次 `tool_search` |
| `defer_loading` 声明 + 文字结果 | 能调用，参数正确 |
| `tool_addition` 按值追加（MCP） | 能调用，下一回合仍可用 |
| strict 的上限 | 20 个工具、16 个联合类型参数、24 个可选参数，另有语法体积上限；延迟工具同样占名额；不接受数值范围与数组长度约束 |
| 仓库当前导出 | 5 个 strict + 15 个非 strict + 13 个延迟工具整体通过，五次真实调用参数正确 |

**其余**

| 用例 | 结果 |
|---|---|
| 缓存 | 第二次请求起读到 system、tools 与全部历史，只写新增部分；`tool_choice: none` 不影响缓存 |
| 工具图片 | `tool_result` 后同一条 user 消息里跟文本与图片，被接受 |
| 截断 | `max_tokens` 截断时能拿到残缺的原始参数串 |
| 拒绝 | 提示词里写「每次调用前仔细推理」触发了一次 `reasoning_extraction` 拒绝，内容为空 |
| 模型列表接口 | 每个模型给出上下文窗口、最大输出、是否支持图片、各档强度、支持的思考方式；不计费 |

**阶段 0 时还没验证的**：延迟工具两种形状下思考块是否仍有效、真实大模型对图片内容的理解——两项都已在实施中实测通过（见实施记录）；第三方网关仍未验证。

## 八、改动账本

**精简**

| 项 | 预估 |
|---|---|
| `supports_thinking`、`supports_reasoning_effort` 及其全部传递（配置、解析、API、前端表单与摘要） | 约 −90 |
| `drop_params`、`stream`、`thinking_channel` | 约 −30 |
| `build_chat_model` 的参数拼装搬进实现类；`model_probe._classify`、`usage_from_response` 被取代 | 约 −70 |
| 分叉里对已有 tool 行的替换 | 约 −15 |
| 前端三个无说明的能力复选框与「统一设置」里对应的部分 | 约 −40 |

**新增**

| 项 | 预估 |
|---|---|
| `core/llm_provider/chat_model.py` | 约 +120 |
| `core/llm_provider/anthropic_model.py` | 约 +260 |
| `core/llm_provider/anthropic_messages.py` | 约 +240 |
| `core/llm_provider/model_usage.py` | 约 +50 |
| `models/enums/model_protocol.py` | 约 +10 |
| 现有后端文件跟改 | 约 +200 |
| 前端（协议选择、能力摘要、档位、用量） | 约 +220 |
| 测试 | 约 +500 |

**净变化**：约 +1350 行。交付后以 `git diff --stat` 对账。

**文件命名**

| 路径 | 正向检索 | 反向读出 |
|---|---|---|
| `core/llm_provider/chat_model.py` | 「模型接口」 | 供应方层，聊天模型的契约 |
| `core/llm_provider/anthropic_model.py` | 「Anthropic 调用」，与 `openai_model.py` 并列 | 供应方层，Anthropic 协议的实现 |
| `core/llm_provider/anthropic_messages.py` | 「Anthropic 消息转换」 | 供应方层，Anthropic 的消息形状 |
| `core/llm_provider/model_usage.py` | 「用量归一」 | 供应方层，模型用量 |
| `models/enums/model_protocol.py` | 「模型协议」，与 `reasoning_effort.py` 并列 | 跨层枚举 |
| `service/model_config/model_discovery_service.py` | 不改名 | 仍是「发现模型」的用例编排，只是不再自己发请求 |

**同步**：`AGENTS.md`（拓扑图里的「OpenAI SDK」、后端架构里模型配置与上下文格式两条、延迟工具那一句）；`apps/backend/api/openapi.json`；`pyproject.toml`。

## 九、需要你决定的一件事

**是否按这个方案从阶段 1 开工。**

阶段 1 只改「能力与强度」，不碰 Anthropic，改完现有模型就能受益（不再有那个按默认值添加模型就必然失败的陷阱）。另有两处我替你定了默认、你可以推翻：第一版只保证官方 Anthropic 接口；模型拒绝回答时如实报告、不自动换模型。

## 十、实施记录

阶段 1 到 5 全部完成，未提交。真实 Anthropic 请求累计花费约 1.64 美元（预算 5 美元），凭据用本机登录，没有读取或落盘任何 Key。

### 与方案的偏差（原路线 → 新路线及理由）

| 处 | 原路线 | 新路线 | 理由 |
|---|---|---|---|
| OpenAI 连接的档位 | 添加时固定写入 `low / high / max` | `ModelEntry.effort_levels` 字段的默认值，请求不带、手写配置可省略 | 同一个事实只留一处；手写配置不必知道这个常量 |
| 归一的结束原因 | `max_tokens / incomplete` | `truncated / context_full` | 厂商给的不认识的原因也要有归处（归 `truncated`，不误判成最终回复）；`context_full` 比 `incomplete` 直白 |
| 模型工厂 | 保留 `ResolvedChatModel` | 删除，`build_chat_model` 直接返回 `ChatModel` | 只剩 workflow 读它的 `.model` |
| 探活失败种类 | 保留 `ModelProbeFailureKind` | 并入 `ErrorKind`（新增 `MODEL_INVALID_RESPONSE`） | Run 失败与连接测试是同一类事实，不该有两套词表 |
| 归一响应 | 无厂商说明 | 多 `stop_detail`；Run 失败文案是「受控文案（厂商原话）」 | 拒绝作答时只有厂商说得清原因；只给英文原话用户不知道下一步做什么 |
| Anthropic 的 Key | 必填 | 实施时曾改成可留空（用本机凭据），交付后改回必填 | 留空时空表单就算填完整、立刻去拉模型；多数用户没有本机登录，只会得到一次注定失败的请求；凭据还可能悄悄来自登录 shell 的环境变量，配置页上看不出来。显式传 Key 后 SDK 不再读任何凭据环境变量 |
| 地址留空 | 交给 SDK 默认值 | 显式传官方地址 | SDK 默认会改读环境变量 `ANTHROPIC_BASE_URL`，用户填的 Key 可能被发到界面没写的地方 |
| MCP 追加定义的位置 | 紧跟加载它的那条结果，其余内容拆在后面 | 放在这一批内容之后、下一条 assistant 之前 | 实测：`system` 消息后面再跟 `user` 消息服务端 400 |
| 同名 MCP 工具 | 只声明第一次 | 定义变了再追加一次 | 实测服务端接受重复声明，模型按最新定义调用 |
| 思考展示 | 阶段 4 用 `summarized`，阶段 5 再换 | 阶段 5 完成后统一为 `updates` | 实测列出的全部模型都接受；代价是推理摘要不再回传 |
| 旁白范围 | 全部有文字的思考块 | 只取第一个工具调用之前的 | 并行调用之间的说明并进正文后，实时流与落库重建的排布对不上 |
| 请求 schema 文件 | 未列 | 新增 `api/schemas/request/ModelEndpointRequest.py` | 新建连接、发现、测试三个请求共用「协议 + 地址 + Key」，规则只有一条 |

### 顺带修掉的缺陷

| 缺陷 | 位置 |
|---|---|
| 流的首个分片没有 `choices` 时崩溃 | `core/llm_provider/openai_model.py` |
| 端点返回网页或结构不对的 JSON 时归不到「无效响应」 | 新增 `InvalidModelResponse`，发现改为直接读目录 JSON |
| 流读到一半断开的传输错误归成通用失败 | `model_factory.classify_model_failure` 按异常类型归类 |
| 请求校验器抛 `ValueError` 时接口返回 500 | `api/middleware/validation_error.py` |

### 验证结果

| 类别 | 结果 |
|---|---|
| 后端全量 pytest | 3474 通过，23 跳过，1 预期失败 |
| 后端 ruff | 本次改动的文件无新增问题；仓库既有问题未动 |
| 前端 tsc | 通过 |
| 前端单测 | 1353 通过 |
| 前端无头 E2E（内存测试服务） | 417 通过，1 条偶发失败（`background-surfaces.spec.ts:50`，单独重跑三次过两次，未查到根因） |
| 真实后端无头 E2E（脚本模型） | 54 通过 |
| OpenAI 兼容模型真实冒烟（DeepSeek） | 阶段 1、阶段 2 各一次，通过 |
| 真实后端 + 真实 Anthropic API | 五组场景，通过（见下） |
| 打包冒烟 | 冻结后的后端启动、Anthropic 发现与连接测试通过（在阶段 5 之前打的包，之后没有新增依赖） |

真实 Anthropic 场景（真实后端子进程，Opus 5.5 为主）：

| 场景 | 结果 |
|---|---|
| 多轮工具（并行读文件、终端、改文件） | 缓存命中逐请求增长（0 → 23672 → … → 24505），没有思考块被丢弃 |
| 内置延迟工具 | 检索后调用成功 |
| MCP 工具 | 加载、调用、下一回合再调用、与其他工具同批，都成功；追加定义之后的思考块回放有效 |
| 委派 | 全新委派与带上下文的委派都成功；带上下文的子会话首个请求缓存命中 25300 / 26454 |
| 撤回、分叉 | 之后各自继续，无丢弃；分支首个请求缓存命中 27268 / 27536 |
| 中途停止后继续、后端重启后继续 | 无丢弃，缓存照常命中 |
| 换模型 | Opus → Sonnet → Opus：Sonnet 下旧思考块被丢是预期（info 日志），换回后正常 |
| 跨协议（模型级） | Claude → DeepSeek → Claude 双向通过 |
| 工具图片 | Claude 正确读出图片里的文字 |
| 工具间旁白 | 11 次带调用的响应里 6 次有旁白，回传后无丢弃 |
| 截断的工具调用 | 结束原因 `truncated`，半截参数交执行层，回放后模型重试成功 |
| 配置路由 | 发现带能力；坏 Key、不存在的模型各有归类与厂商原话 |

没有真实验证的：模型拒绝作答（只用替身覆盖，没有去真实触发）、限流与额度不足（没有对应账号状态，只有替身）、第三方 Anthropic 兼容网关、超长会话的稳定性。

### 实测到的事实（方案里没有）

- 切换推理强度会让消息部分的缓存退回到上一次同强度的断点，系统提示词与工具声明仍命中。
- 输出到上限时，被截断的调用块照样会收到收尾事件，参数只有半截。
- 只剩一个思考块的 assistant 消息可以回放。
- 模型列表里只有 Haiku 4.5 不支持自适应思考，发现时不列出。

### 已知问题（未处理）

| 问题 | 说明 |
|---|---|
| 图片上限按 OpenAI 一侧定 | 单张 20MB、最长边 8192，Anthropic 的限制更紧；长时间用浏览器的会话累积截图后可能超限，而图片已在历史里无法摘除 |
| 拒绝之后容易再被拒 | 被拒的响应不进上下文，但触发它的输入还在；要撤回那条输入才行 |
| 旧数据不兼容 | 旧 `models.json`、带 `stream` 字段的 Agent 文件、旧数据库都要迁移或删除（绿地约定），代码里没有提示 |
| 支线用量覆盖 Run 用量 | 结构化输出支线的请求会成为 Run 的用量快照（改造前就有） |
| Claude 的行交给别的 OpenAI 兼容厂商 | 没有 `reasoning_content`；DeepSeek 实测可接受，其他厂商未测 |
| 失败的工具结果没有 `is_error` | 模型只能从文字判断调用没成 |

### 改动对账

| 范围 | 实际 | 方案预估 |
|---|---|---|
| 后端既有生产文件（46 个） | +1015 / −975 | 精简约 −245，跟改约 +200 |
| 后端新增生产文件（6 个） | +874 | 约 +680 |
| 前端既有文件（27 个） | +635 / −381 | 约 +220 |
| 前端新增文件（5 个） | +157 | — |

后端新增比预估多约 200 行，主要是 Anthropic 实现里的流事件累计、失败归类表与评审后补上的几条回放规则。测试的增量与同一工作区里此前的读文件合并混在一起，没有单独统计。
