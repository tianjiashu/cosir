/**
 * 后端 Assistant Transport 协议约定的 state 结构（传输契约类型）。
 *
 * 契约是 Session 视角：对话是按回合扁平排列的消息列表（每个回合：开启它的输入 + 一条回复），Run 只在
 * 后端承载状态，wire 上没有 Run 身份——前端只读 `activity`（最新 Run 的状态）、回复上的 `outcome`
 * 与各处的显式事实（`inherited`、`activity.turn`、`activity.resumable`）。后端先推 full 帧再按路径增量
 * 推送 mutation（路径从 `TransportState` 的顶层字段或组开始）。字段与后端
 * `apps/backend/app/assistant_transport/state/` 严格对齐，改动需前后端同步。
 *
 * 本文件为纯类型契约，不依赖 React，归位于 `lib/assistant/`，便于无 React 依赖的模块复用。
 */

import type { FileInfo } from "@/lib/api/workspace-files";
import type { TokenUsage } from "@/lib/model/token-usage";

/** 后端工具生命周期五态；非法输入由 Transport 边界拒绝。 */
export type TransportToolStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

/** 工具的通用展示数据；具体字段由 `kind` 决定，前端按 kind 选视图。 */
type GenericTransportToolData = {
  kind?: string;
  [key: string]: unknown;
};

export type TransportToolDisplayData = GenericTransportToolData;

/**
 * 文本 part：Transport 协议中的纯文本片段。
 *
 * 字段必须与后端 snapshot 投影出的 text part
 * 严格对齐：`text` 为正文，`status` 为 part 级运行态（`running` / `completed`）。
 */
export type TransportTextPart = {
  type: "text";
  text: string;
  sourceSequence?: number;
  finalReply?: boolean;
  /** 运行中为 "running"，结束为 "completed"。未知值保留给 converter 处理。 */
  status?: string;
};

/**
 * 工具调用 part：Transport 协议中的工具调用片段。
 *
 * 字段对齐后端 snapshot tool-call part：`toolCallId` / `toolName` /
 * `status` / `args`（解析后的参数对象）/ `error`（失败时的错误文本，成功或未完成时为
 * undefined）/ `displayData`（展示数据）。后端不产 `argsText` 原始 JSON 流，故本
 * 契约以 `args` 为权威参数通道；converter 在需要时从 `args` 派生 `argsText` 以贴合
 * assistant-ui 的 `ToolCallMessagePart`。
 */
export type TransportToolCallPart = {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  presentation: "activity" | "standalone" | "quiet";
  /**
   * 解析后的参数对象。参数不流式：排队（pending）时为空对象，进入 running 后才一次给全。
   * 后端不下发图标、动词或标题，前端按 `toolName` + `args` 查 `tool-catalog.ts`。
   */
  args?: Record<string, unknown> | null;
  /** 工具执行错误文本；成功时为空。 */
  error?: string | null;
  /** 后端工具调用生命周期状态，已由传输入口校验。 */
  status: TransportToolStatus;
  /**
   * 是否在等用户决定（HITL，如提问）。后端在投影工具结果时一处计算（占位行 `pending` 且不是后台
   * 占位）、每次显式写；前端据此把调用提进「等待用户」区，不从 `status === "pending"` 推断——
   * pending 同时也表示「排队待执行」。
   */
  awaitingUser: boolean;
  /** 后端治理后的 UI 展示数据，前端不得从 args 推导展示内容。 */
  displayData?: TransportToolDisplayData | null;
  /**
   * 后台工作的占位（结论稍后以 `background_result` 回投）上的工作记录。投影自占位行 metadata，只在是后台
   * 占位时出现，结算后保留；卡片只看它在不在（所有工具共用的「在后台」事实），后端看板从这些记录投影。
   * 卡片状态仍看 `status`。
   */
  background?: TransportBackgroundWork;
  /**
   * 交付记录（只有 `present_deliverables`）：投影自结果行 metadata，交付那一刻的观察。交付卡读它，
   * 去重只比较后端算好的 `key`。工作区内文件的现状（大小、是否还在）由卡片现读，不从这里取。
   */
  deliverables?: TransportDeliverable[];
  /**
   * 提议的用户结局（只有 `start_session`）：不要了，或已在提议所在的会话里做。投影自结果行 metadata；「已开始」不在
   * 这里，读快照的 `lineage.startedSessions`。
   */
  proposalOutcome?: "dismissed" | "done_here";
  /**
   * 配置提议的用户结局（只有 `propose_configuration`）：投影自结果行 metadata `configuration_outcome`，还没有结局时不出现。
   * 「应用中」是前端命令进行中的暂态，后端不持久化，不在这里。
   */
  configurationOutcome?: TransportConfigurationOutcome;
  /**
   * 需要登录的 MCP 服务（只有因需要登录而失败的 MCP 调用）：投影自结果行 metadata 的 `facts.mcp_sign_in`。回复下方的
   * 需要登录卡按回合收集它（`mcp-sign-in-layout`），按钮看服务此刻的状态，不看这里。
   */
  mcpSignIn?: TransportMCPSignIn;
  /** 进入 running 的时刻（ISO 8601，取自后端状态事件），其余时候为 null；调用行据此本地计时运行时长。 */
  startedAt?: string | null;
};

/** 用户图片 part：只携带后端生成的稳定 locator。 */
export type TransportImagePart = {
  type: "image";
  image: string;
};

/**
 * 回合途中到达的 Agent 消息：当前回复过程里的一段，不开新回合。开启回合的 Agent 消息见 `TransportMessage.source`。
 */
export type TransportAgentMessagePart = {
  type: "agent-message";
  id: string;
  text: string;
  source: TransportMessageSource;
};
/**
 * 单条 Transport 消息的内容 part。
 *
 * 用户消息只有 text 与 image：文件、引用、Skill 都是正文文本里的胶囊标签（`<file>` / `<ref>` /
 * `<skill>`），由展示侧解析成行内胶囊，不再有独立的 file part。
 */
export type TransportMessagePart =
  | TransportTextPart
  | TransportToolCallPart
  | TransportImagePart
  | TransportAgentMessagePart;

/**
 * 运行错误：与后端 `ConversationStateError` 对齐的稳定结构。
 *
 * 只有稳定 `code` 与 UI 展示 `message`；`retryable` 属于工具观察（仅面向模型），不在
 * Transport 错误契约内。模型 HTTP 失败时 `message` 可能直接来自响应体的 message 字段。
 */
type TransportError = {
  code: string;
  message: string;
};

/** Run 生命周期状态：与后端 `RunStatus` 的五个值一一对应。 */
export type TransportRunStatus = "running" | "suspended" | "completed" | "failed" | "cancelled";

/** Run 的终态（不会再产生运行中内容）。 */
export type TransportTerminalRunStatus = Extract<TransportRunStatus, "completed" | "failed" | "cancelled">;

/**
 * Run 冻结的发起配置（运行期锁定）：活动 Run 期间 composer 只读显示这份配置并以它发送。
 * `modelConfigId` 是「连接 id/模型名」；模型从配置文件删除后仍是原 id，在目录里查不到即视为已删除。
 */
export type TerminalPermissionMode = "request_approval" | "full_access";
/** 单条命令申请的提权档位：沙箱内加网络与工作区外写入，或这条命令不进沙箱。 */
export type TerminalEscalation = "in_sandbox" | "no_sandbox";
export type TerminalApproval = { id: string; originSessionId: number; originTitle: string; toolCallId: string; command: string; shell: string; cwd: string; intent: string; escalation: TerminalEscalation };

export type TransportRunLaunch = {
  modelConfigId: string | null;
  reasoningEffort: string | null;
};

/**
 * Run 的结局：Run 到终态时由后端写在该 Run 最后一条助手消息上（属于整个 Run），Run 被恢复时清空。
 * 历史回复的「已取消 / 失败 / 用量」与 fork 入口都只读它，不回查 Run。
 */
export type TransportOutcome = {
  status: TransportTerminalRunStatus;
  endReason: string | null;
  error: TransportError | null;
  usage: TokenUsage | null;
  /** 该 Run 冻结的窗口上限，与 `usage` 同属一个 Run：上下文占用的「已用 / 上限」只能成对取。 */
  contextWindowTotal: number | null;
  /** Run 从创建到终态的耗时（毫秒）；终态必有耗时。运行中的耗时由前端按 `activity.startedAt` 本地计时。 */
  durationMs: number;
};

/**
 * 派生 Session 的汇报：它的 Run 以什么结局落定，之后还会怎样。`interim`：名下工作回来后它会自己接着跑、再汇报；
 * `final`：这就是结论；`paused`：名下工作还在跑，但它不会自己继续，等派生方决定（后端 `ReportEnding`）。
 */
export type TransportAgentReport = {
  status: "completed" | "failed";
  ending: "interim" | "final" | "paused";
};

/**
 * Agent 消息的发送方：`sessionId` 用于跳到来源 Session，`name` 是发送时的显示名快照；`report` 非空即这条是它的汇报。
 */
export type TransportMessageSource = {
  sessionId: number;
  name: string;
  report: TransportAgentReport | null;
};

/** 单条 Transport 消息：Session 级扁平消息列表中的 canonical 消息。 */
export type TransportMessage = {
  id: string;
  role: "user" | "assistant";
  parts: TransportMessagePart[];
  /** 所在回合号：诊断与会话观测按它进入；回复 id 也由它编码（前端不解析 id）。 */
  turn: number;
  /** 来自分叉继承的历史：不可交互、不可撤回。 */
  inherited: boolean;
  /** Run 的结局，只挂在它最后一个可见回合的回复上（Run 终态后非空）；user 消息恒为 null。 */
  outcome: TransportOutcome | null;
  /**
   * 仅 Agent 消息（另一个 Agent 交来、开启回合的 user 消息：委派、追加消息、汇报）非空。
   * 它不是用户说的话：另行渲染、不可编辑，也不认领用户的乐观发送。
   */
  source: TransportMessageSource | null;
  /**
   * 发出这条输入的客户端给它起的身份（乐观消息的命令 id），只有用户从界面发送的输入非空。前端按它把
   * 乐观消息换成正式消息（`reconcilePending`），不按「新出现了几条」推断。
   */
  clientMessageId: string | null;
  /** 按提议开出的会话收到的任务说明（只在那条 Agent 消息上）：画成任务卡，不解析正文。 */
  task?: TransportSessionTask;
  /** 用户应用配置提议后发出的那条用户输入（只在它上面）：画成用户侧一行小卡，不解析正文。 */
  configurationApplied?: TransportConfigurationApplied;
};

/** 应用配置提议的消息绑定：对应哪次提议、标题与逐项结局的计数。 */
export type TransportConfigurationApplied = { toolCallId: string; title: string; applied: number; failed: number; needsLogin: number };

/** 配置提议一项的结局：`result` 是写入结果，`verification` 是写入后的验证（没验证的为 null）。 */
export type TransportConfigurationItemOutcome = {
  id: string;
  result: "applied" | "applied_edited" | "skipped" | "stale" | "failed";
  verification: "verified" | "needs_login" | "failed" | null;
  /** 可直接展示的结果说明（如「已连接 · 26 个工具」「命令不存在：npx」）。 */
  message: string | null;
  /** 用户改过的字段名（不含值）。 */
  edited_fields: string[];
};

/**
 * 配置提议的结局（后端 `configuration_outcome`）：`needs_login` 是已写入、还有条目等登录授权。
 */
export type TransportConfigurationOutcome = {
  state: "needs_login" | "applied" | "dismissed" | "superseded";
  items: TransportConfigurationItemOutcome[];
};

/** 任务卡：提议的标题、任务说明、带不带上下文，全新会话另有背景。 */
export type TransportSessionTask = { title: string; message: string; context: "fresh" | "fork"; background?: string };

/**
 * 当前活动：Session 最新 Run 的状态投影（事实源仍是后端 `RunModel.status`）。对话界面按
 * `status` 判断「运行中 / 已停下」，按 `turn` 认出当前回复，按 `resumable` 决定能否恢复，都不推断。
 */
export type TransportActivity = {
  /** 当前模型步的瞬时阶段；`startedAt` 是这一步开始的时刻（同一步内换阶段不变），「思考中」的计时只认它。 */
  modelActivity: { stepId: string; phase: "waiting" | "reasoning" | "responding" | "tool_call"; startedAt: string } | null;
  status: TransportRunStatus;
  /** 这个 Run 最后一个可见回合（还没有可见回合时为 null）：它的回复就是当前回复。 */
  turn: number | null;
  /** 后端判定能否恢复（cancelled / failed 且最后一个回合没被撤回）。 */
  resumable: boolean;
  endReason: string | null;
  error: TransportError | null;
  usage: TokenUsage | null;
  /** 创建 Run 时冻结的模型上下文窗口上限。 */
  contextWindowTotal: number | null;
  launch: TransportRunLaunch;
  /** Run 创建时刻（ISO 8601）；运行中回合脚注据此本地计时，终态后以 `outcome.durationMs` 为准。 */
  startedAt: string;
};

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["running", "suspended"]);

/** 判断 Run 是否进入后端定义的终态（与后端 `TERMINAL_RUN_STATUSES` 对齐）。 */
export function isTerminalRunStatus(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && TERMINAL_RUN_STATUSES.has(status);
}

/**
 * 判断 Run 是否处于活动态（与后端 `ACTIVE_RUN_STATUSES` 对齐）：运行中与挂起都算，挂起时仍
 * 显示停止按钮、锁定配置，同一个 Run 会被唤醒继续输出。
 */
export function isActiveRunStatus(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && ACTIVE_RUN_STATUSES.has(status);
}

/**
 * 排队用户输入的并入时机，由后端决定：`next_run` 是活动 Run 期间发送的排队消息（Run 结束后每个 Run 一条
 * 处理）；`immediate` 是空闲时发送或被「立即发送」的消息，在下个模型边界并入或马上开新 Run。
 */
export type InputDelivery = "immediate" | "next_run";

/** 尚未被模型边界消费的排队用户输入，事实仍在后端 message_queue；尚无所属 Run。 */
export type TransportQueuedMessage = {
  id: string;
  role: "user";
  parts: TransportMessagePart[];
  delivery: InputDelivery;
  /** 同 `TransportMessage.clientMessageId`。 */
  clientMessageId: string | null;
  /** 等着并入的 Agent 消息（汇报、其他会话发来的）的发送方；用户输入为 null。不可编辑、不认领乐观发送。 */
  source: TransportMessageSource | null;
};

/** 终端会话生命周期：`starting` / `running` 为活跃，其余为已结束。 */
export type TerminalSessionStatus = "starting" | "running" | "exited" | "closed" | "failed";

/**
 * Session 级交互终端会话条目（snapshot `terminal.sessions`）。
 *
 * 事实源在后端 `TerminalSessionService`，这里只是投影：活跃会话在前、按创建时间排序，已结束
 * 会话最多保留 10 个。前端标签栏与工具卡片的「在终端中打开」都只读它，不自行推断会话存活；后端重启后
 * 列表清空。会话都由用户新建，标签按「终端 N」编号。
 */
export type TerminalSessionEntry = {
  terminalSessionId: string;
  shellKind: string;
  status: TerminalSessionStatus;
  endReason: string | null;
  exitCode: number | null;
  integration: "starting" | "ready" | "unavailable" | "off";
  /** 集成跟踪到有命令正在执行；无集成（integration 非 ready）时恒为 false，不代表空闲。 */
  commandRunning: boolean;
  /** Agent 填入的命令还停在提示符上、用户没碰过：工作台据此展开面板，页头提示「等你回车」。 */
  prefillPending: boolean;
  createdAt: string;
};

/** 交付记录的一项（后端 `Deliverable` 的 wire 形状）。 */
export type TransportDeliverable =
  | { type: "file"; key: string; caption: string | null; workspacePath: string | null; absolutePath: string; kind: FileInfo["kind"]; size: number; width: number | null; height: number | null }
  | { type: "directory"; key: string; caption: string | null; workspacePath: string | null; absolutePath: string }
  | { type: "url"; key: string; caption: string | null; url: string };

/** 工具 part 上的后台工作记录（后端 `BackgroundWork`）。 */
export type TransportBackgroundWork = {
  label: string;
  startedAt: string;
  /** 结论到达、被撤销或被重启中断的时刻；还在等结论时为 null。 */
  endedAt: string | null;
};

/**
 * 看板的一条（snapshot `background.tasks`）：这个 Session 交出去的一件工作（对齐 Claude Code 的 Background tasks，子 Agent 与后台命令同列）。
 * 后台命令的状态与起止时间在条目上；直接派生的子 Agent 只带 `sessionId`，它此刻的状态读应用级会话状态推送，
 * 名下（逐层）此刻在跑的工作挂在 `subtasks` 上（`lib/background-tasks/board-items.ts` 一处合起来）。
 * 命令的 `settling`：工作已结束、对话里的占位还没落定，马上会变成完成或取消。工具卡片的状态不读看板。
 * `turn` 是发起这项工作的回合（分叉可用性按它判，见 `lib/session-fork/fork-readiness.ts`）；`inherited` 是分叉复制来的
 * 条目：分叉只复制已了结的历史，它们都是终态、不能停，继承的子 Agent 带冻结结局（`status`），不读推送。
 */
export type BackgroundTaskEntry = BackgroundCommandEntry | BackgroundSessionEntry;

export type BackgroundCommandEntry = {
  kind: "command";
  toolCallId: string;
  turn: number;
  inherited: boolean;
  label: string;
  status: "running" | "settling" | "completed" | "cancelled";
  startedAt: string;
  /** 进行中（运行、收尾）时为 null。 */
  endedAt: string | null;
  sessionId: null;
  outstanding: null;
  subtasks: null;
};

type BackgroundSessionEntry = {
  kind: "session";
  /** 派生它的委派调用。 */
  toolCallId: string;
  turn: number;
  inherited: boolean;
  label: string;
  /** 只有继承的子 Agent 有：冻结在分叉那一刻的结局；自己派生的为 null，状态读会话状态推送。 */
  status: "completed" | "failed" | null;
  startedAt: null;
  endedAt: null;
  sessionId: number;
  /** 它交出去的工作还没了结（后端 `OutstandingWork` 一处定义）：自己答完、底下还在跑或马上会再推进时也为真。 */
  outstanding: boolean;
  /** 它的派生子树里此刻在跑的后台命令（含它自己的）与更深层、还没了结的派生会话；先会话（先序）后命令（按开始先后）。 */
  subtasks: BackgroundSubtask[];
};

/**
 * 子 Agent 名下的一项工作。`sessionId` 是它所属的会话：命令按它单停，会话就是它自己（状态读会话状态推送）。
 * 命令只出现在还在跑的时候，结束即从子项里消失（记录在所属会话自己的时间线上）。
 */
export type BackgroundSubtask =
  | { kind: "command"; toolCallId: string; sessionId: number; label: string; startedAt: string }
  | { kind: "session"; toolCallId: null; sessionId: number; label: string; startedAt: null };

/**
 * 这个 Session 里已接受的新会话提议：哪次 `start_session` 调用开出了哪个会话。
 * 提议卡按自己的 `toolCallId` 找条目，有就是「已开始」。
 */
type StartedSession = {
  toolCallId: string;
  sessionId: number;
};

/** 会话之间的来源与开出关系（后端 `ConversationStateLineage`）。 */
export type TransportLineage = {
  /** 从哪个会话分叉来的；`initialLaunch` 是分叉时继承的发起配置。 */
  fork?: { sourceSessionId: number; sourceTitle: string; initialLaunch: TransportRunLaunch };
  /** 本会话是按哪个会话的提议开出的（`title` 是开出时的快照，提议方还没起名时为 null）。 */
  startedBy?: { sessionId: number; title: string | null };
  /** 本会话已被接受的新会话提议。 */
  startedSessions: StartedSession[];
};

/** 本会话的终端（后端 `ConversationStateTerminal`）。 */
export type TransportTerminal = {
  /** 投影自 `sessions.terminal_permission_mode`：随时可切、Agent 下一条命令生效；选择器只读它。 */
  permissionMode: TerminalPermissionMode;
  /** 交互终端会话列表。 */
  sessions: TerminalSessionEntry[];
  /** 待决的单次执行批准（进程内，重启即空）。 */
  approvals: TerminalApproval[];
};

/** 本会话交出去的后台工作（后端 `ConversationStateBackground`）。 */
export type TransportBackground = {
  /** 看板：只含后台工作，进行中的在前（按开始先后），之后是最近结束的若干条；重启后保留历史。 */
  tasks: BackgroundTaskEntry[];
  /** 正在前台等待、可转到后台的工具调用 id；只服务工具卡片的「转到后台」，不进看板。 */
  foregroundWaits: string[];
};

/**
 * 更早历史的一页：完整历史中 `[messageOffset, messageOffset + messages.length)` 这一段。`revision` 是读取时
 * 后端已发布到的帧号：号不大于它的帧，内容都已含在页里（与帧的 `revision` 同一序列）。
 */
export type TransportHistoryPage = {
  messages: TransportMessage[];
  messageOffset: number;
  revision: number;
};

/** Session 级 Transport state：顶层是对话本身，其余事实按领域分组（`lineage` / `terminal` / `background`）。 */
export type TransportState = {
  /** Session 标题，投影自后端 `sessions.title`；侧栏目录不读它，经 Session 推送的目录失效重读。 */
  title: string;
  /** 扁平消息列表，按 context 序号排列；只含已加载的一段（最近窗口加上往上翻已取到的页）。 */
  messages: TransportMessage[];
  /**
   * `messages` 之前还有多少条更早的消息没加载。后端只发最近一段，往上翻时按页取
   * （`/assistant/messages?end=`）；增量路径里的消息下标是完整历史里的位置，减去它才是本地位置。
   */
  messageOffset: number;
  /** 最新 Run 的摘要；Session 尚无 Run 时为 null。 */
  activity: TransportActivity | null;
  /** 还没并入的消息，镜像后端外部队列。 */
  queuedMessages: TransportQueuedMessage[];
  /** 会话交付清单：后端从完整历史投影，按 key 去重、最近在前；侧栏「产出」卡读它。 */
  deliverables: TransportDeliverable[];
  lineage: TransportLineage;
  terminal: TransportTerminal;
  background: TransportBackground;
};

/** 需要登录的 MCP 服务：定义作用域 + 服务名（与配置页的寻址相同）。 */
export type TransportMCPSignIn = { scope: "system" | "workspace"; server: string };
