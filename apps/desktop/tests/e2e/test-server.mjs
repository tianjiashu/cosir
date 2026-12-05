
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const HOST = "127.0.0.1";
// 端口由 playwright.config.ts 经环境变量传入（见 e2e-env.ts）；手动直跑时回落到 slot 0 的 8000。
const PORT = Number(process.env.COSIR_E2E_API_PORT ?? 8000);
const SESSION_ID = 42;
const WORKSPACE_ID = 7;

const workspaces = [
  {
    workspace_id: WORKSPACE_ID,
    name: "demo",
    root_path: "/demo",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

const sessions = new Map();
const states = new Map();
// sessionId -> 打开着的 Session 长订阅；与生产一致：订阅跟随 Session，Run 结束不断开。
const subscribers = new Map();
// sessionId -> 正在执行的模拟 Run（同一 Session 至多一个执行者）。
const executors = new Map();
let lastStreamBody = "";
let nextTurn = 1;
let testGeneration = 0;
let dropNextCancelledStream = false;
let failNextAttach = false;
/**
 * 交互终端模拟：sessionId -> 会话数组。每个会话持有 snapshot 条目、输出缓冲（seq 递增）与已 attach 的 WS。
 * 只模拟 terminal-v2 的最小闭环（attach 续传、input 回显与短租约、resize、exit）；
 * Agent 持有输入与 shell 退出经 `__test__/terminal/*` 直接改 snapshot 条目。
 */
const terminalSessions = new Map();
/** sessionId → 后台工作看板条目（snapshot `background.tasks`），由 e2e 经 `__test__/seed-background-tasks` 种入。 */
const backgroundTasks = new Map();
/**
 * sessionId → 前台等待（登记表里的前台条目，wire 上只投影 id 到 `background.foregroundWaits`）。条目带看板字段，
 * 转到后台时原样移入 `backgroundTasks`，与后端「转后台后才算后台工作」一致。
 */
const foregroundWaits = new Map();
let nextTerminalId = 1;
const terminalShells = [
  { kind: "zsh", label: "zsh", isDefault: true, integrationSupported: true },
  { kind: "bash", label: "bash", isDefault: false, integrationSupported: true },
  { kind: "sh", label: "sh", isDefault: false, integrationSupported: false },
];
/**
 * 文件浏览器的隐藏规则（与后端一致：系统级一份、按绝对路径，`GET/PATCH /file-browser/visibility`）。内存服务没有
 * 文件接口，只模拟规则本身：读写、版本与「这次实际改了哪些」；按规则过滤目录与搜索的用例在各自的文件接口桩里做。
 */
const browserVisibility = { ignored: new Set(), revision: 0 };
const visibilitySettings = () => ({ ignored_paths: [...browserVisibility.ignored].sort(), revision: `r${browserVisibility.revision}` });
const telemetry = {
  completedStreamCount: 0,
  requestBodies: [],
};

function resetTestState() {
  testGeneration += 1;
  lastPublishedStatus.clear();
  unreadSessions.clear();
  // 重置后没有任何 Session：空整表只清掉状态镜像，前端不据它释放界面状态（空清单无从判断），用例随后重载页面。
  for (const res of statusSubscribers) writeStatusFrame(res, { type: "full", sessions: {} });
  sessions.clear();
  states.clear();
  for (const set of subscribers.values()) for (const res of set) res.end();
  subscribers.clear();
  executors.clear();
  for (const sessions of terminalSessions.values()) {
    for (const session of sessions) {
      for (const socket of session.sockets) socket.terminate();
    }
  }
  terminalSessions.clear();
  backgroundTasks.clear();
  foregroundWaits.clear();
  nextTerminalId = 1;
  browserVisibility.ignored.clear();
  browserVisibility.revision += 1;
  dropNextCancelledStream = false;
  failNextAttach = false;
  lastStreamBody = "";
  nextTurn = 1;
  telemetry.completedStreamCount = 0;
  telemetry.requestBodies = [];
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const isActive = (status) => status === "running" || status === "suspended";
// 与 /model-connections 唯一的模型一致：运行期配置锁定下，运行中发送沿用这份配置。
const DEFAULT_LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };

const emptyState = () => ({ title: "新会话", messages: [], activity: null });

const activityOf = (turn, status, overrides = {}) => ({modelActivity: null,
  turn: turn,
  status: status,
  resumable: status === "cancelled" || status === "failed",
  endReason: status === "completed" ? "end" : status === "cancelled" ? "user_cancelled" : null,
  error: null,
  usage: null,
  contextWindowTotal: null,
  launch: DEFAULT_LAUNCH,
  startedAt: "2026-10-27T00:00:00.000Z",
  ...overrides,
});

const outcomeOf = (activity) => ({
  status: activity.status,
  endReason: activity.endReason,
  error: activity.error,
  usage: activity.usage,
  contextWindowTotal: activity.contextWindowTotal,
  durationMs: 0,
});

const textMessage = (id, role, text, status, turn) => ({
  id,
  role,
  parts: role === "assistant"
    ? [
        { type: "text", text, status: status === "completed" ? "completed" : "running" },
      ]
    : [{ type: "text", text, status: "completed" }],
  turn,
  inherited: false, clientMessageId: null,
  outcome: null,
  source: null,
});

/**
 * 一个回合：用户消息 id 为 `user-{turn}`，回复 id 按契约为 `assistant-turn-{turn}`。测试里每个 Run 只有一个回合。
 * 与后端一致，用户消息带回请求里的客户端 id，前端按它把乐观消息换成正式消息。
 */
function stateWithExchange(previous, text, turn, assistantText, status, clientMessageId = null) {
  const next = structuredClone(previous);
  next.messages.push(
    { ...textMessage(`user-${turn}`, "user", text, "completed", turn), clientMessageId },
    textMessage(`assistant-turn-${turn}`, "assistant", assistantText, status, turn),
  );
  next.activity = activityOf(turn, TERMINAL.has(status) ? status : "running", {
    endReason: status === "completed" ? "end" : status === "failed" ? "max_steps_reached" : status === "cancelled" ? "user_cancelled" : null,
  });
  if (TERMINAL.has(status)) next.messages.at(-1).outcome = outcomeOf(next.activity);
  return next;
}

/** 把当前活动收敛到终态：结局写到 `activity.turn` 那一回合的回复上。 */
function settle(state, status, overrides = {}) {
  // 与后端一致：Run 被停下或失败时，还在等回答的提问一并作废（用户停止标「已停止」，失败标「未作答」）；
  // 正常完成不作废，提问照常等回答。
  const next = structuredClone(status === "completed" ? state : settleAwaiting(state, (part) => part.displayData?.kind === "user-question", (part) => ({
    ...part, status: "cancelled", awaitingUser: false, cancelReason: status === "cancelled" ? "已停止" : "未作答",
  })));
  next.activity = { ...next.activity, ...activityOf(next.activity.turn, status), usage: next.activity.usage, contextWindowTotal: next.activity.contextWindowTotal, ...overrides };
  const last = [...next.messages].reverse().find((message) => message.role === "assistant" && message.turn === next.activity.turn);
  if (last) {
    last.outcome = outcomeOf(next.activity);
    for (const part of last.parts) if (part.status === "running") part.status = "completed";
  }
  return next;
}

function toolLifecycleParts(turn, status, toolStatus) {
  return [
    {presentation: "activity",
      type: "tool-call", awaitingUser: false,
      toolCallId: `tool-lifecycle-${turn}`,
      toolName: "search_content",
      args: { pattern: "lifecycle" },
      status: toolStatus,
      displayData: toolStatus === "completed"
        ? {
            kind: "content-search-results",
            pattern: "lifecycle",
            path: ".",
            match_count: 1,
            matches: [{ path: "lifecycle.test.ts", line: 1, content: "lifecycle", is_match: true }],
          }
        : null,
    },
    { type: "text", text: status === "completed" ? "工具完成" : "", status: status === "running" ? "running" : "completed" },
  ];
}

function usageFixture(secondRun) {
  const input = secondRun ? 2_000 : 1_000;
  const output = 500;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    // 第一次：厂商没给缓存明细；第二次：命中 1500、写入 300，未命中 = 输入 − 命中。
    cache_hit_tokens: secondRun ? 1_500 : null,
    cache_write_tokens: secondRun ? 300 : null,
    cache_miss_tokens: secondRun ? 500 : null,
    reasoning_tokens: secondRun ? 40 : 20,
  };
}

function completedFixture(turn, userMessage, assistantParts) {
  const activity = activityOf(turn, "completed", { launch: { modelConfigId: null, reasoningEffort: null } });
  return {
    title: "测试对话",
    messages: [
      { ...userMessage, turn, inherited: false, clientMessageId: null, outcome: null, source: null },
      { id: `assistant-turn-${turn}`, role: "assistant", parts: assistantParts, turn, inherited: false, clientMessageId: null, outcome: outcomeOf(activity), source: null },
    ],
    activity,
  };
}

function toolTraceState() {
  return completedFixture(77, {
    id: "user-tool-trace",
    role: "user",
    parts: [{ type: "text", text: "检查项目", status: "completed" }],
  }, [
    {presentation: "activity",
      type: "tool-call", awaitingUser: false,
      toolCallId: "trace-read-file",
      toolName: "read_file",
      args: { path: "README.md" },
      status: "completed",
      displayData: null,
    },
    {presentation: "activity",
      type: "tool-call", awaitingUser: false,
      toolCallId: "trace-search-files",
      toolName: "search_content",
      args: { pattern: "assistant-ui" },
      status: "completed",
      displayData: null,
    },
    { type: "text", text: "检查完成", status: "completed", finalReply: true },
  ]);
}

/**
 * 交替序列（设计文档 §5 场景 A–D 的合成）：思考 → 叙述 → 搜索 → 叙述 → 失败的命令 → 改动 → 提问（等你回答）→ 结论。
 * `phase` 为 running 时结论还没出、最后一步是正在运行的命令；settled 时回合已结束，带耗时。
 */
function alternatingSequenceState(phase) {
  const turn = 79;
  // 图标、动词与标题由前端工具目录按工具名 + 参数算出，夹具只给真实形状的参数。
  const call = (toolCallId, toolName, args, status, extra = {}) => ({presentation: ["delegate_task", "ask_user"].includes(toolName) ? "standalone" : ["wait_messages", "start_session"].includes(toolName) ? "quiet" : "activity",
    type: "tool-call", awaitingUser: false, toolCallId, toolName, args, status,
    displayData: null, ...extra,
  });
  const parts = [
    { type: "text", text: "先找调度循环在哪里。", status: "completed" },
    call("alt-search", "search_content", { pattern: "setInterval|tick", path: "src/" }, "completed", {
      displayData: {
        kind: "content-search-results", pattern: "tick", path: "src", match_count: 2,
        matches: [{ path: "src/session.ts", line: 22, content: "const TICK_MS = 250", is_match: true }, { path: "src/config.ts", line: 31, content: "tick", is_match: true }],
      },
    }),
    { type: "text", text: "tick 是写死的常量，配置模块已有校验工具，可以直接加字段。", status: "completed" },
    call("alt-typecheck", "execute_terminal", { intent: "运行类型检查", command: "bun run typecheck" }, "failed", {
      displayData: null,
    }),
    call("alt-patch", "apply_patch", { patch: "diff --git a/src/config.ts b/src/config.ts\n" }, "completed", {
      displayData: {
        kind: "file-changes",
        changes: [
          { workspacePath: "src/config.ts", absolutePath: "/w/src/config.ts", status: "modified", insertions: 9, deletions: 2, patch: "diff --git a/src/config.ts b/src/config.ts\n--- a/src/config.ts\n+++ b/src/config.ts\n@@ -31 +31,2 @@\n-export const tick = 250\n+export const tickMs = read('scheduler.tickMs', 250)\n+export const tickRange = [50, 5000]\n" },
          { workspacePath: "src/session.ts", absolutePath: "/w/src/session.ts", status: "modified", insertions: 21, deletions: 4, patch: null },
        ],
      },
    }),
  ];
  if (phase === "running") {
    parts.push(call("alt-test", "execute_terminal", { intent: "运行单元测试", command: "bun test tests/session.test.ts" }, "running", {
      displayData: { kind: "terminal-result", command: "bun test tests/session.test.ts", workdir: "/work", output: "bun test v1.1\n\ntests/session.test.ts:\n✓ tick reads config\n" },
    }));
  } else {
    parts.push(
      call("alt-question", "ask_user", { questions: [] }, "pending", {
        awaitingUser: true,
        displayData: {
          kind: "user-question",
          questions: [{ question: "默认间隔要改吗？", header: "间隔", multi_select: false, options: [
            { label: "保持 250", description: "与现在一致" },
            { label: "改成 500", description: "更省电" },
          ] }],
        },
      }),
      { type: "text", text: "已把调度间隔改为读配置项 `scheduler.tickMs`，默认值仍是 250。\n\n新增 3 个单测，`bun test` 全部通过。", status: "completed", finalReply: true },
    );
  }
  const activity = activityOf(turn, phase === "running" ? "running" : "completed", { endReason: phase === "running" ? null : "end" });
  return {
    title: "测试对话",
    messages: [
      { id: "user-alternating", role: "user", parts: [{ type: "text", text: "把调度 tick 改成可配置，并补测试", status: "completed" }], turn, inherited: false, clientMessageId: null, outcome: null, source: null },
      { id: `assistant-turn-${turn}`, role: "assistant", parts, turn, inherited: false, clientMessageId: null, outcome: phase === "running" ? null : { ...outcomeOf(activity), durationMs: 192_000 }, source: null },
    ],
    activity,
  };
}

function webSearchState() {
  return completedFixture(78, {
    id: "user-web-search",
    role: "user",
    parts: [{ type: "text", text: "搜索 assistant-ui", status: "completed" }],
  }, [
    {presentation: "activity",
      type: "tool-call", awaitingUser: false,
      toolCallId: "trace-web-search",
      toolName: "web_search",
      args: { query: "assistant-ui" },
      status: "completed",
      displayData: {
        kind: "web-search-results",
        query: "assistant-ui",
        results: [{ title: "Assistant UI 官方文档", url: "https://assistant-ui.com/docs" }],
      },
    },
    { type: "text", text: "搜索完成", status: "completed" },
  ]);
}

const mermaidSequenceDiagram = [
  "```mermaid",
  "sequenceDiagram",
  "    participant C as 客户端",
  "    participant S as 服务端",
  "    C->>S: 请求数据",
  "    S-->>C: 返回数据",
  "```",
].join("\n");

function mermaidState() {
  return stateWithExchange(emptyState(), "查看时序图", 79, mermaidSequenceDiagram, "completed");
}

function delegationState() {
  return completedFixture(500, {
    id: "user-delegation",
    role: "user",
    parts: [{ type: "text", text: "请委派一个审查会话", status: "completed" }],
  }, [
    {presentation: "standalone",
      type: "tool-call", awaitingUser: false,
      toolCallId: "delegate-ref-500",
      toolName: "delegate_task",
      args: { child_agent_id: "delegate_reviewer", agent_name: "审查代码", message: "请审查当前改动" },
      status: "completed",
      displayData: { kind: "delegation-result", title: "审查代码", role: "Reviewer", child_session_id: 501 },
    },
    {presentation: "standalone",
      type: "tool-call", awaitingUser: false,
      toolCallId: "delegate-ref-501",
      toolName: "delegate_task",
      args: { child_agent_id: "delegate_tester", agent_name: "检查测试", message: "请检查相关测试" },
      status: "completed",
      displayData: { kind: "delegation-result", title: "检查测试", role: "Tester", child_session_id: 502 },
    },
    { type: "text", text: "子 Agent 已开始工作。", status: "completed" },
  ]);
}

function childDelegationState() {
  return stateWithExchange(emptyState(), "请审查当前改动", 501, "", "running");
}

function secondChildDelegationState() {
  return stateWithExchange(emptyState(), "请检查相关测试", 502, "", "running");
}

function jsonResponse(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(value));
}

/** 用户命令处理完即 200 `{}`，输出经 Session 长订阅到达；取消是纯投递（202）。 */
const accepted = (res, status = 200) => jsonResponse(res, status, {});

function writeSse(res, frame) {
  res.write(`data: ${JSON.stringify(frame)}\n\n`);
}

/** 与后端 `Constant.Transport.HISTORY_WINDOW_MESSAGES` 一致。 */
const HISTORY_WINDOW_MESSAGES = 100;

/** 与后端 `snapshot_window._turn_start` 一致：起点往前对齐到一条用户消息。 */
function turnStart(messages, start) {
  if (start <= 0) return 0;
  for (let index = start; index >= 0; index -= 1) if (messages[index].role === "user") return index;
  return start;
}

/** 产出清单：与后端 `project_session_outputs` 同一规则（交付与新建两个来源，按 key 去重、留最后一次、最近在前，继承的也算）。 */
function sessionOutputs(messages) {
  const latest = new Map();
  for (const message of messages)
    for (const part of message.parts)
      for (const item of part.type === "tool-call" ? [...part.deliverables ?? [], ...part.createdFiles ?? []] : []) {
        latest.delete(item.key);
        latest.set(item.key, item);
      }
  return [...latest.values()].reverse();
}

/**
 * 种子里的后台命令条目补齐看板契约（`kind` / `sessionId`），用例只写关心的字段；`turn` 取发起它的那条消息的回合
 * （找不到对应调用时为 1），分叉入口按它判断。
 */
function commandEntry(entry, messages) {
  const message = messages.find((item) => item.parts.some((part) => part.type === "tool-call" && part.toolCallId === entry.toolCallId));
  return { kind: "command", turn: message?.turn ?? 1, inherited: message?.inherited ?? false, sessionId: null, outstanding: null, subtasks: null, ...entry };
}

/**
 * 与后端 `project_background_tasks` 一致：委派出去、建成了子会话的调用都在看板上。自己派生的状态不在快照里（读推送）；
 * 分叉继承来的带冻结结局（这里简化为「已结束」，后端取继承历史里的最终汇报）。
 */
function delegatedSessions(messages) {
  return messages.flatMap((message) => message.parts.map((part) => ({ message, part })))
    .filter(({ part }) => part.type === "tool-call" && part.toolName === "delegate_task" && Number.isInteger(part.displayData?.child_session_id))
    .map(({ message, part }) => ({ kind: "session", turn: message.turn, inherited: message.inherited, toolCallId: part.toolCallId, label: part.displayData.title || "子 Agent",
      status: message.inherited ? "completed" : null, startedAt: null, endedAt: null, sessionId: part.displayData.child_session_id, outstanding: false, subtasks: [] }));
}

/**
 * wire 上的 Session state：模拟后端把进程内终端会话、后台工作看板与产出清单投影进 snapshot（与后端同一分组），并像后端
 * 一样只带最近一段消息（`messageOffset` 为前面没带的条数）。这里保存的始终是完整历史，产出清单按完整历史算。
 */
function wireState(sessionId, state = states.get(sessionId)) {
  const start = turnStart(state.messages, state.messages.length - HISTORY_WINDOW_MESSAGES);
  return {
    ...state,
    messages: state.messages.slice(start),
    messageOffset: start,
    queuedMessages: state.queuedMessages ?? [],
    outputs: sessionOutputs(state.messages),
    // 来源关系（后端投影自 SessionExtra）；提议开出的会话（投影自被开出一方的 started_by）种子没写时为空。
    lineage: { ...state.lineage, startedSessions: state.lineage?.startedSessions ?? [] },
    terminal: {
      // 会话的终端权限（后端投影自 sessions 表）；种子没写时与新会话默认一致。
      permissionMode: state.terminal?.permissionMode ?? "request_approval",
      sessions: (terminalSessions.get(sessionId) ?? []).map((session) => session.entry),
      // 页面上等用户决定的终端批准（后端为进程内登记表）；种子没写时为空。
      approvals: state.terminal?.approvals ?? [],
    },
    background: {
      tasks: [...(backgroundTasks.get(sessionId) ?? []).map((entry) => commandEntry(entry, state.messages)), ...delegatedSessions(state.messages)],
      foregroundWaits: (foregroundWaits.get(sessionId) ?? []).map((entry) => entry.toolCallId),
    },
  };
}

/** 改写仍在等用户决定、且满足 `match` 的工具 part，其余原样。 */
function settleAwaiting(state, match, change) {
  return {
    ...state,
    messages: state.messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) => part.type === "tool-call" && part.awaitingUser && match(part) ? change(part) : part),
    })),
  };
}

/** 向 Session 的全部订阅推送一帧，并记入最近一轮的流日志。 */
/** 与后端 `ConversationStateService._revisions` 一致：每个 Session 已发布到第几帧，历史页带读取时的值。 */
const revisions = new Map();

function publish(sessionId, frame) {
  const revision = (revisions.get(sessionId) ?? 0) + 1;
  revisions.set(sessionId, revision);
  const encoded = `data: ${JSON.stringify({ ...frame, revision })}\n\n`;
  lastStreamBody += encoded;
  for (const res of subscribers.get(sessionId) ?? []) res.write(encoded);
}

/** 落定新的 Session 状态：结构变化以 full 帧推送（前端对 full 与 mutation 同一语义收敛）。 */
function commit(sessionId, state) {
  markUnreadOnSettle(sessionId, states.get(sessionId)?.activity?.status, state.activity?.status);
  states.set(sessionId, state);
  publish(sessionId, { sessionId: sessionId, kind: "full", mutations: [], state: wireState(sessionId) });
  publishSessionStatus(sessionId);
}

/**
 * 模拟后端 `/session-feed/stream` 的订阅者。与后端一样：执行状态取当前活动的状态；等你回答的调用数
 * 数快照里 `awaitingUser` 的工具 part（后端数等待占位行，与 Run 状态无关），等你批准的数快照里的终端批准；
 * 侧栏会话的 Run 从活动落定为完成或失败时记未读，`POST /sessions/{id}/read` 清掉；目录的写入（建删 Session）
 * 提交后推送目录失效，前端只据此重读目录。
 */
const statusSubscribers = new Set();
const unreadSessions = new Set();
const executionStatus = (sessionId) => states.get(sessionId)?.activity?.status ?? null;
const awaitingDecisions = (sessionId) => (states.get(sessionId)?.messages ?? [])
  .flatMap((message) => message.parts ?? [])
  .filter((part) => part.type === "tool-call" && part.awaitingUser).length;
const awaitingApprovals = (sessionId) => (states.get(sessionId)?.terminal?.approvals ?? []).length;
const sessionStatus = (sessionId) => ({
  executionStatus: executionStatus(sessionId),
  awaitingDecisions: awaitingDecisions(sessionId),
  awaitingApprovals: awaitingApprovals(sessionId),
  unread: unreadSessions.has(sessionId),
});

function markUnreadOnSettle(sessionId, before, after) {
  if (!["running", "suspended"].includes(before) || !["completed", "failed"].includes(after)) return;
  if (sessions.get(sessionId)?.session_type === "delegated") return;
  unreadSessions.add(sessionId);
}

function writeStatusFrame(res, frame) {
  res.write(`${JSON.stringify(frame)}\n`);
}

/** 只在状态真的变了时推送，与后端「Run 或工具调用状态迁移才发布」一致。 */
const lastPublishedStatus = new Map();
function publishSessionStatus(sessionId) {
  const status = sessionStatus(sessionId);
  const key = JSON.stringify(status);
  if (lastPublishedStatus.get(sessionId) === key) return;
  lastPublishedStatus.set(sessionId, key);
  for (const res of statusSubscribers) writeStatusFrame(res, { type: "changed", sessions: { [sessionId]: status } });
}

/** Session 的 HTTP 响应：补齐后端恒有的字段。 */
function sessionResponse(session) {
  return { ...session, session_type: session.session_type ?? "user", sidebar_parent_session_id: session.sidebar_parent_session_id ?? null, unstarted: session.unstarted ?? false };
}

/** 目录失效：`workspaces` 为 true 表示工作区列表变了，否则是这个工作区的侧栏 Session 变了。 */
function publishCatalog({ workspaces: workspacesChanged = false, workspaceIds = [WORKSPACE_ID] } = {}) {
  const frame = { type: "catalog", workspaces: workspacesChanged, workspaceIds: workspacesChanged ? [] : workspaceIds };
  for (const res of statusSubscribers) writeStatusFrame(res, frame);
}

/** 删除提交后点名实际删掉的 Session：前端按它释放这些会话的界面状态。 */
function publishRemoved(sessionIds) {
  for (const sessionId of sessionIds) {
    lastPublishedStatus.delete(sessionId);
    unreadSessions.delete(sessionId);
  }
  for (const res of statusSubscribers) writeStatusFrame(res, { type: "removed", sessionIds });
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * 模拟一次 Run 执行：先落定运行中状态，再按块推 append-text 增量，最后收敛到终态。
 * 执行期间收到取消就把活动收敛为 cancelled；`drop` 时同时断开订阅，模拟连接中途掉线。
 */
async function execute(sessionId, { initialState, chunks, finalState }) {
  const generation = testGeneration;
  const executor = { cancelled: false, drop: false };
  executors.set(sessionId, executor);
  lastStreamBody = "";
  commit(sessionId, initialState);
  const assistantIndex = initialState.messages.length - 1;
  const stillCurrent = () => generation === testGeneration && executors.get(sessionId) === executor;
  const finishCancelled = () => {
    executors.delete(sessionId);
    const cancelled = settle(states.get(sessionId), "cancelled");
    if (executor.drop) {
      states.set(sessionId, cancelled);
      publishSessionStatus(sessionId);
      for (const res of subscribers.get(sessionId) ?? []) res.destroy();
      return;
    }
    commit(sessionId, cancelled);
  };
  await wait(120);
  for (const chunk of chunks) {
    if (!stillCurrent()) return;
    if (executor.cancelled) return finishCancelled();
    const state = structuredClone(states.get(sessionId));
    const parts = state.messages[assistantIndex].parts;
    const mutations = [];
    const textIndex = parts.findIndex((part) => part.type === "text");
    parts[textIndex].text += chunk;
    mutations.push({ kind: "append-text", path: ["messages", assistantIndex, "parts", textIndex, "text"], value: chunk });
    states.set(sessionId, state);
    publish(sessionId, { sessionId: sessionId, kind: "mutation", mutations });
    await wait(420);
  }
  if (!stillCurrent()) return;
  if (executor.cancelled) return finishCancelled();
  executors.delete(sessionId);
  commit(sessionId, finalState);
  telemetry.completedStreamCount += 1;
}

async function executeToolLifecycle(sessionId, initialState, finalState) {
  const generation = testGeneration;
  executors.set(sessionId, { cancelled: false, drop: false });
  lastStreamBody = "";
  commit(sessionId, initialState);
  await wait(250);
  if (generation !== testGeneration) return;
  const running = structuredClone(initialState);
  running.messages.at(-1).parts[0].status = "running";
  commit(sessionId, running);
  await wait(250);
  if (generation !== testGeneration) return;
  executors.delete(sessionId);
  commit(sessionId, finalState);
  telemetry.completedStreamCount += 1;
}

/** 从运行中或已停下的 Run 继续：同一个 Run 回到 running，当前回合的回复续写为 resumed response。 */
function continueRun(sessionId) {
  const previous = states.get(sessionId);
  const initialState = structuredClone(previous);
  initialState.activity = { ...initialState.activity, status: "running", endReason: null, resumable: false };
  const assistant = [...initialState.messages].reverse().find((message) => message.role === "assistant");
  assistant.outcome = null;
  assistant.parts = textMessage(assistant.id, "assistant", "", "running", assistant.turn).parts;
  const finalState = settle(initialState, "completed");
  finalState.messages[initialState.messages.indexOf(assistant)].parts = textMessage(assistant.id, "assistant", "resumed response", "completed", assistant.turn).parts;
  finalState.messages[initialState.messages.indexOf(assistant)].outcome = outcomeOf(finalState.activity);
  void execute(sessionId, { initialState, chunks: ["resumed", " response"], finalState });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function commandText(body) {
  return body?.message?.parts
    ?.filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n") ?? "";
}

/**
 * 模拟 POST /sessions/{id}/messages：受理即 200 `{}`，本轮输出由模拟执行者推给 Session 长订阅；与生产「命令同步
 * 受理 + 常驻订阅」的语义一致。运行中发送（生产里排队）也开新一轮，测试只关心命令与订阅的边界。
 */
function handleMessage(res, body, sessionId) {
  telemetry.requestBodies.push({ ...body, sessionId });
  const text = commandText(body);
  if (!text.trim()) {
    jsonResponse(res, 400, { detail: { code: "INVALID_MESSAGE", message: "message is required", retryable: false } });
    return;
  }

  const turn = nextTurn++;
  // 与后端一致：本轮冻结请求携带的发起配置，快照 activity.launch 按它投影。
  const launch = {
    modelConfigId: body.modelConfigId ?? DEFAULT_LAUNCH.modelConfigId,
    reasoningEffort: body.reasoningEffort ?? null,
  };
  // 与后端一致：用户发了新消息，等用户回应的等待（提问）作废为「未作答」。
  const base = settleAwaiting(states.get(sessionId) ?? emptyState(), (part) => part.displayData?.kind === "user-question", (part) => ({
    ...part, status: "cancelled", awaitingUser: false, cancelReason: "未作答",
  }));
  accepted(res);
  // 与后端一致：未开始的会话有了第一个 Run 就成为普通会话，以首条输入命名并进侧栏。
  const session = sessions.get(sessionId);
  if (session?.unstarted) {
    session.unstarted = false;
    session.title ||= text.slice(0, 40);
    publishCatalog();
  }

  if (text.startsWith("tool-lifecycle")) {
    const finalStatus = text.startsWith("tool-lifecycle-failed") ? "failed"
      : text.startsWith("tool-lifecycle-cancelled") ? "cancelled"
        : "completed";
    const initialState = stateWithExchange(base, text, turn, "", "running", body.clientMessageId);
    initialState.messages.at(-1).parts = toolLifecycleParts(turn, "running", "pending");
    const finalState = stateWithExchange(base, text, turn, "", finalStatus, body.clientMessageId);
    finalState.messages.at(-1).parts = toolLifecycleParts(turn, finalStatus, finalStatus);
    for (const state of [initialState, finalState]) state.activity.launch = launch;
    void executeToolLifecycle(sessionId, initialState, finalState);
    return;
  }

  if (text.startsWith("code-fence-stream")) {
    // 分块推出的代码块，切点落在围栏里：首块只到第一行的前两个字，验证代码块随后续片段更新，而不是停在首次挂载时的内容。
    const chunks = ["看这两条：\n\n```\n- `", "old_string` must match the file exactly\n", "- `replace_all: true` replaces every occurrence instead.\n```\n\n就这样。"];
    const initialState = stateWithExchange(base, text, turn, "", "running", body.clientMessageId);
    const finalState = stateWithExchange(base, text, turn, chunks.join(""), "completed", body.clientMessageId);
    for (const state of [initialState, finalState]) state.activity.launch = launch;
    void execute(sessionId, { initialState, chunks, finalState });
    return;
  }

  if (text.startsWith("long-reply")) {
    // 分块推出的长回复（8 块、每块 6 段）：发送后跟随要依次经过「贴底增长」与「消息顶到上方就停」。
    const chunks = Array.from({ length: 8 }, (_, block) => Array.from({ length: 6 }, (_, line) => `第 ${block * 6 + line} 段：持续生成的长回复。\n\n`).join(""));
    const initialState = stateWithExchange(base, text, turn, "", "running", body.clientMessageId);
    const finalState = stateWithExchange(base, text, turn, chunks.join(""), "completed", body.clientMessageId);
    for (const state of [initialState, finalState]) state.activity.launch = launch;
    void execute(sessionId, { initialState, chunks, finalState });
    return;
  }

  const initialState = stateWithExchange(base, text, turn, "", "running", body.clientMessageId);
  const finalState = stateWithExchange(base, text, turn, "streaming response", "completed", body.clientMessageId);
  for (const state of [initialState, finalState]) state.activity.launch = launch;
  if (text.startsWith("usage-regression")) {
    const usage = usageFixture(text.includes("second"));
    for (const state of [initialState, finalState]) {
      state.activity.usage = usage;
      state.activity.contextWindowTotal = 100_000;
    }
    finalState.messages.at(-1).outcome = outcomeOf(finalState.activity);
  }
  void execute(sessionId, { initialState, chunks: ["stream", "ing response"], finalState });
}

/**
 * 模拟 POST /sessions/{id}/messages/{messageId}/withdraw：与后端一致，只在 Session 停下时撤回最新一条用户消息
 * 开启的回合（移出它及之后的消息），不开新 Run；运行中 409 `RUN_NOT_STOPPED`，不是最新一条 409
 * `WITHDRAW_TARGET_STALE`。正文为 `withdraw-failure` 的消息模拟后端拒绝。
 */
function handleWithdraw(res, sessionId, messageId) {
  telemetry.requestBodies.push({ sessionId, withdrawnMessageId: messageId });
  const state = states.get(sessionId) ?? emptyState();
  if (executors.has(sessionId) || ["running", "suspended"].includes(state.activity?.status)) {
    jsonResponse(res, 409, { detail: { code: "RUN_NOT_STOPPED", message: "当前运行尚未停止，请停止后再撤回", retryable: true } });
    return;
  }
  const index = state.messages.findIndex((message) => message.id === messageId);
  const latest = state.messages.findLastIndex((message) => message.role === "user");
  const target = state.messages[index];
  const failure = target?.parts.some((part) => part.type === "text" && part.text === "withdraw-failure");
  if (index < 0 || index !== latest || failure) {
    jsonResponse(res, 409, { detail: { code: "WITHDRAW_TARGET_STALE", message: "只能撤回最新一条用户消息，请刷新后重试", retryable: false } });
    return;
  }
  const next = structuredClone(state);
  next.messages = next.messages.slice(0, index);
  // 与后端一致：最后一个回合被撤回的 Run 不可恢复。
  if (next.activity) next.activity = { ...next.activity, resumable: false };
  jsonResponse(res, 200, {});
  commit(sessionId, next);
}

/** 模拟 POST /sessions/{id}/resume：按快照的 `activity.resumable` 判定；不可恢复时 409 `RUN_NOT_RESUMABLE`。 */
function handleBusinessResume(res, sessionId) {
  const activity = states.get(sessionId)?.activity;
  if (!activity?.resumable || executors.has(sessionId)) {
    jsonResponse(res, 409, { detail: { code: "RUN_NOT_RESUMABLE", message: "当前运行不可恢复", retryable: true } });
    return;
  }
  accepted(res);
  continueRun(sessionId);
}

function handleCancel(res, sessionId) {
  accepted(res, 202);
  const executor = executors.get(sessionId);
  if (executor) {
    executor.cancelled = true;
    executor.drop = dropNextCancelledStream;
    dropNextCancelledStream = false;
    return;
  }
  // 挂起中的 Run 没有执行者：取消由调度直接迁移为 cancelled。
  const state = states.get(sessionId);
  if (state?.activity?.status === "suspended") commit(sessionId, settle(state, "cancelled"));
}

/** Session 长订阅：先推 full 帧，之后持续推送；没有 Run 也保持连接，只在客户端断开时结束。 */
function handleAttach(res, sessionId) {
  if (!states.has(sessionId)) {
    jsonResponse(res, 404, { detail: { code: "SESSION_NOT_FOUND", message: "会话不存在" } });
    return;
  }
  res.writeHead(200, {
    "X-Cosir-Session-Id": String(sessionId),
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Content-Type": "text/event-stream; charset=utf-8",
  });
  const set = subscribers.get(sessionId) ?? new Set();
  subscribers.set(sessionId, set);
  set.add(res);
  res.on("close", () => set.delete(res));
  writeSse(res, { sessionId: sessionId, kind: "full", mutations: [], state: wireState(sessionId), revision: revisions.get(sessionId) ?? 0 });
  // seeded 的运行中 Run 没有执行者：首个订阅到来时模拟后端继续执行它。
  if (isActive(states.get(sessionId).activity?.status) && states.get(sessionId).activity.status === "running" && !executors.has(sessionId)) {
    continueRun(sessionId);
  }
}

/** 编辑排队消息：原地改正文，消息已并入时 409 MESSAGE_CONSUMED。 */
/**
 * 模拟还没并入的消息的立即发送与删除（编辑也走删除）：与后端一致，立即发送把排队条目原地改为 `immediate`
 * （身份不变），插话条目原样保留（后端另停当前工具，这里不模拟）；删除只撤回。条目已不在队列时
 * 409 `MESSAGE_CONSUMED`。本测试服务不模拟随后的并入。
 */
function handleQueuedWithdraw(res, sessionId, messageId, sendNow) {
  telemetry.requestBodies.push({ sessionId, queuedMessageId: messageId, operation: sendNow ? "send_now" : "delete" });
  const state = states.get(sessionId);
  const queued = state?.queuedMessages?.find((message) => message.id === messageId);
  if (!queued) {
    jsonResponse(res, 409, { detail: { code: "MESSAGE_CONSUMED", message: "消息已被处理", retryable: false } });
    return;
  }
  if (sendNow && queued.delivery === "immediate") {
    jsonResponse(res, 200, {});
    return;
  }
  const next = structuredClone(state);
  next.queuedMessages = sendNow
    ? next.queuedMessages.map((message) => message.id === messageId ? { ...message, delivery: "immediate" } : message)
    : next.queuedMessages.filter((message) => message.id !== messageId);
  jsonResponse(res, 200, {});
  commit(sessionId, next);
}

function terminalFrame(session, frame) {
  return JSON.stringify({ protocol: "terminal-v2", terminal_session_id: session.entry.terminalSessionId, generation: "e2e", ...frame });
}

function appendTerminalOutput(session, text) {
  const seq = session.output.length + 1;
  const data = Buffer.from(text, "utf8").toString("base64");
  session.output.push({ seq, data });
  for (const socket of session.sockets) socket.send(terminalFrame(session, { type: "output", seq, data_base64: data }));
}

function createTerminalSession(sessionId, shell) {
  const terminalSessionId = `term-${nextTerminalId++}`;
  const session = {
    sessionId,
    entry: {
      terminalSessionId,
      shellKind: shell === "auto" ? "zsh" : shell,
      status: "running",
      endReason: null,
      exitCode: null,
      integration: "ready",
      commandRunning: false,
      prefillPending: false,
      createdAt: new Date().toISOString(),
    },
    output: [],
    sockets: new Set(),
    rows: 24,
    columns: 80,
  };
  terminalSessions.set(sessionId, [...(terminalSessions.get(sessionId) ?? []), session]);
  appendTerminalOutput(session, `${terminalSessionId} $ `);
  return session;
}

function findTerminalSession(sessionId, terminalSessionId) {
  return (terminalSessions.get(sessionId) ?? []).find((session) => session.entry.terminalSessionId === terminalSessionId);
}

/** 与后端 terminal_stream_api 一致：未知会话照常 accept，收到 attach 后发 protocol_error 并以 1008 关闭。 */
function rejectMissingTerminalSession(socket, terminalSessionId) {
  socket.once("message", () => {
    socket.send(JSON.stringify({ protocol: "terminal-v2", terminal_session_id: terminalSessionId, type: "protocol_error", code: "TERMINAL_SESSION_NOT_FOUND", message: "terminal session not found" }));
    socket.close(1008, "invalid terminal stream protocol");
  });
}

/** 按 terminal-v2 处理一条 WS：首帧 attach 后续传缓冲；input 原样回显，回车换行并补提示符。 */
function handleTerminalSocket(socket, session) {
  let attached = false;
  socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    if (!attached) {
      if (frame.type !== "attach") {
        socket.send(terminalFrame(session, { type: "protocol_error", code: "TERMINAL_STREAM_PROTOCOL_ERROR", message: "attach must be first" }));
        socket.close();
        return;
      }
      attached = true;
      const afterSeq = frame.after_seq ?? 0;
      socket.send(terminalFrame(session, {
        type: "attached", rows: session.rows, columns: session.columns, status: session.entry.status,
        first_available_seq: 1, next_seq: session.output.length + 1,
      }));
      for (const chunk of session.output) {
        if (chunk.seq > afterSeq) socket.send(terminalFrame(session, { type: "output", seq: chunk.seq, data_base64: chunk.data }));
      }
      if (session.entry.status !== "running") {
        socket.send(terminalFrame(session, { type: "exit" }));
        return;
      }
      session.sockets.add(socket);
      socket.on("close", () => session.sockets.delete(socket));
      return;
    }
    if (frame.type === "input") {
      const text = Buffer.from(frame.data_base64, "base64").toString("utf8");
      appendTerminalOutput(session, text.replace(/\r/g, `\r\n${session.entry.terminalSessionId} $ `));
    } else if (frame.type === "resize") {
      session.rows = frame.rows;
      session.columns = frame.cols;
      socket.send(terminalFrame(session, { type: "geometry", rows: frame.rows, columns: frame.cols }));
    }
  });
}

const server = createServer(async (req, res) => {
  // CORS 头只在这里设一次（writeHead 会合并）；回写请求来源，不绑定某个 Vite 端口，并行运行各用各的。
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Trace-Id");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "X-Cosir-Session-Id");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

  if (req.method === "GET" && url.pathname === "/session-feed/stream") {
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    // 与后端一致：整表是全部现存 Session（含没有快照的、委派子会话与未开始的会话），前端据它对账释放已删除会话的状态。
    const present = new Set([...sessions.keys(), ...states.keys()]);
    const statuses = Object.fromEntries([...present].map((sessionId) => [sessionId, sessionStatus(sessionId)]));
    for (const [sessionId, status] of Object.entries(statuses)) lastPublishedStatus.set(Number(sessionId), JSON.stringify(status));
    writeStatusFrame(res, { type: "full", sessions: statuses });
    statusSubscribers.add(res);
    const heartbeat = setInterval(() => writeStatusFrame(res, { type: "heartbeat" }), 2000);
    res.on("close", () => {
      clearInterval(heartbeat);
      statusSubscribers.delete(res);
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/health") {
    jsonResponse(res, 200, { status: "ok" });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/reset") {
    resetTestState();
    jsonResponse(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/workspaces") {
    jsonResponse(res, 200, workspaces);
    return;
  }
  if (req.method === "GET" && url.pathname === "/file-browser/visibility") {
    jsonResponse(res, 200, visibilitySettings());
    return;
  }
  if (req.method === "PATCH" && url.pathname === "/file-browser/visibility") {
    const body = await readJson(req);
    telemetry.requestBodies.push({ ...body, browserVisibility: true });
    const changed = body.paths.filter((path) => browserVisibility.ignored.has(path) !== body.ignored);
    for (const path of changed) {
      if (body.ignored) browserVisibility.ignored.add(path);
      else browserVisibility.ignored.delete(path);
    }
    if (changed.length) browserVisibility.revision += 1;
    jsonResponse(res, 200, { settings: visibilitySettings(), changed_paths: changed });
    return;
  }
  if (req.method === "GET" && url.pathname === `/workspaces/${WORKSPACE_ID}/sessions`) {
    jsonResponse(res, 200, [...sessions.values()].filter(session => session.session_type !== "delegate_task").map(sessionResponse));
    return;
  }
  // 与后端一致：取或建未开始的会话（幂等）；它不进侧栏，首条消息受理后才成为普通会话（见 handleMessage）。
  if (req.method === "PUT" && url.pathname === `/workspaces/${WORKSPACE_ID}/unstarted-session`) {
    let session = [...sessions.values()].find((candidate) => candidate.unstarted);
    if (!session) {
      session = {
        session_id: SESSION_ID,
        workspace_id: WORKSPACE_ID,
        title: "",
        unstarted: true,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      sessions.set(SESSION_ID, session);
      states.set(SESSION_ID, { ...emptyState(), title: "" });
      publishSessionStatus(SESSION_ID);
      publishCatalog();
    }
    jsonResponse(res, 200, sessionResponse(session));
    return;
  }
  const readRoute = url.pathname.match(/^\/sessions\/(\d+)\/read$/);
  if (req.method === "POST" && readRoute) {
    const sessionId = Number(readRoute[1]);
    unreadSessions.delete(sessionId);
    publishSessionStatus(sessionId);
    jsonResponse(res, 200, {});
    return;
  }
  if (req.method === "DELETE" && /^\/sessions\/\d+$/.test(url.pathname)) {
    const sessionId = Number(url.pathname.split("/")[2]);
    sessions.delete(sessionId);
    states.delete(sessionId);
    executors.delete(sessionId);
    // Session 删除结束它的长订阅。
    for (const subscriber of subscribers.get(sessionId) ?? []) subscriber.end();
    subscribers.delete(sessionId);
    publishRemoved([sessionId]);
    publishCatalog();
    jsonResponse(res, 200, { session_id: sessionId, deleted: true, deleted_session_ids: [sessionId] });
    return;
  }
  if (req.method === "GET" && url.pathname === "/configuration/model-connections") {
    jsonResponse(res, 200, { path: "/home/test/.cosir/config/models.json", connections: [{
      connection_id: "demo",
      name: "Demo",
      protocol: "openai",
      base_url: "https://api.example.com",
      api_key: "test-api-key",
      models: [{
        config_id: "demo/demo-model",
        connection_id: "demo",
        model_name: "demo-model",
        context_window_k: 128,
        effort_levels: [],
        supports_image: false,
      }],
    }] });
    return;
  }
  if (req.method === "GET" && url.pathname === "/tools/groups") {
    jsonResponse(res, 200, { groups: ["文件", "交互终端工具", "子Agent工具"] });
    return;
  }
  if (req.method === "GET" && url.pathname === "/__test__/last-stream") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
    });
    res.end(lastStreamBody);
    return;
  }
  if (req.method === "GET" && url.pathname === "/__test__/state") {
    // 测试读取模拟后端此刻的 canonical state（即 attach 首帧会带的那份）；真实后端没有单独的读取接口。
    const sessionId = Number(url.searchParams.get("sessionId"));
    if (!states.has(sessionId)) {
      jsonResponse(res, 404, { detail: { code: "SESSION_NOT_FOUND", message: "会话不存在" } });
      return;
    }
    jsonResponse(res, 200, wireState(sessionId));
    return;
  }
  if (req.method === "GET" && url.pathname === "/__test__/telemetry") {
    jsonResponse(res, 200, telemetry);
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-session") {
    const body = await readJson(req);
    const sessionId = Number(body.sessionId);
    const title = typeof body.title === "string" ? body.title : `会话 ${sessionId}`;
    sessions.set(sessionId, {
      session_id: sessionId,
      workspace_id: WORKSPACE_ID,
      title,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      ...(body.sessionType ? { session_type: body.sessionType } : {}),
      ...(body.treeParentSessionId ? { sidebar_parent_session_id: body.treeParentSessionId } : {}),
    });
    states.set(sessionId, emptyState());
    publishSessionStatus(sessionId);
    publishCatalog();
    jsonResponse(res, 200, { session_id: sessionId });
    return;
  }
  // 测试路由替身（page.route）伪造了目录写入时，由用例补上后端在提交后会发出的目录失效。
  if (req.method === "POST" && url.pathname === "/__test__/publish-catalog") {
    const body = await readJson(req);
    publishCatalog({ workspaces: body.workspaces === true, workspaceIds: Array.isArray(body.workspaceIds) ? body.workspaceIds : undefined });
    jsonResponse(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-state") {
    // 直接落定某个 Session 的 canonical state：attach 首帧与 `__test__/state` 读的是这一份事实。
    const body = await readJson(req);
    executors.delete(Number(body.sessionId));
    if (body.hold) executors.set(Number(body.sessionId), { cancelled: false, drop: false });
    // 回合号在 Session 内不复用：之后发送开出的回合要排在种入的回合后面。
    nextTurn = Math.max(nextTurn, ...body.state.messages.map((message) => message.turn + 1));
    commit(Number(body.sessionId), body.state);
    jsonResponse(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/append-text") {
    // 精确驱动一帧正文增量：用于验证更新隔离与流式滚动，不用 full 帧替代 mutation。
    const { sessionId, messageIndex, partIndex, text } = await readJson(req);
    const state = states.get(Number(sessionId));
    state.messages[messageIndex].parts[partIndex].text += text;
    publish(Number(sessionId), { sessionId: Number(sessionId), kind: "mutation", mutations: [
      { kind: "append-text", path: ["messages", messageIndex, "parts", partIndex, "text"], value: text },
    ] });
    jsonResponse(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-running") {
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text : "恢复中的对话";
    sessions.set(SESSION_ID, {
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      title: text.slice(0, 40),
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(SESSION_ID, stateWithExchange(emptyState(), text, 899, "", "running"));
    publishSessionStatus(SESSION_ID);
    executors.delete(SESSION_ID);
    jsonResponse(res, 200, { session_id: SESSION_ID });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-tool-trace") {
    sessions.set(SESSION_ID, {
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      title: "工具追踪视觉回归",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(SESSION_ID, toolTraceState());
    publishSessionStatus(SESSION_ID);
    jsonResponse(res, 200, { session_id: SESSION_ID });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-alternating") {
    const body = await readJson(req);
    sessions.set(SESSION_ID, {
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      title: "交替序列回合",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(SESSION_ID, alternatingSequenceState(body.phase === "running" ? "running" : "settled"));
    publishSessionStatus(SESSION_ID);
    // 运行中的样子要稳定：登记一个不推进的执行者，attach 时不会把它当作遗留 Run 续跑成 resumed response。
    if (body.phase === "running") executors.set(SESSION_ID, { cancelled: false, drop: false });
    else executors.delete(SESSION_ID);
    jsonResponse(res, 200, { session_id: SESSION_ID });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-web-search") {
    sessions.set(SESSION_ID, {
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      title: "网页搜索标题展示回归",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(SESSION_ID, webSearchState());
    publishSessionStatus(SESSION_ID);
    jsonResponse(res, 200, { session_id: SESSION_ID });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-mermaid") {
    sessions.set(SESSION_ID, {
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      title: "Mermaid 全屏回归",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(SESSION_ID, mermaidState());
    publishSessionStatus(SESSION_ID);
    jsonResponse(res, 200, { session_id: SESSION_ID });
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/drop-next-cancel-stream") {
    dropNextCancelledStream = true;
    jsonResponse(res, 200, { enabled: true });
    return;
  }
  // 模拟后端重启：进程内终端会话全部消失、连接断开，但 snapshot 尚未回推（由 sync 单独触发）。
  if (req.method === "POST" && url.pathname === "/__test__/terminal/expire") {
    const body = await readJson(req);
    for (const session of terminalSessions.get(body.sessionId) ?? []) for (const socket of session.sockets) socket.terminate();
    terminalSessions.delete(body.sessionId);
    jsonResponse(res, 200, {});
    return;
  }
  // 模拟 shell 集成报告命令开始 / 返回：改 commandRunning 并回推 snapshot。
  if (req.method === "POST" && url.pathname === "/__test__/terminal/command") {
    const body = await readJson(req);
    findTerminalSession(body.sessionId, body.terminalSessionId).entry.commandRunning = body.running;
    if (states.has(body.sessionId)) commit(body.sessionId, states.get(body.sessionId));
    jsonResponse(res, 200, {});
    return;
  }
  // 模拟 Agent 经 terminal_write 把一行命令填进提示符：只翻 snapshot 的待回车，经 Session 订阅推送。
  if (req.method === "POST" && url.pathname === "/__test__/terminal/prefill") {
    const body = await readJson(req);
    findTerminalSession(body.sessionId, body.terminalSessionId).entry.prefillPending = true;
    if (states.has(body.sessionId)) commit(body.sessionId, states.get(body.sessionId));
    jsonResponse(res, 200, {});
    return;
  }
  // 模拟 shell 自己退出（含非 0 退出码）：会话进入 exited，连接收到 exit 帧。
  if (req.method === "POST" && url.pathname === "/__test__/terminal/exit") {
    const body = await readJson(req);
    const session = findTerminalSession(body.sessionId, body.terminalSessionId);
    session.entry = {
      ...session.entry, status: "exited", endReason: "shell_exited", exitCode: body.exitCode,
      commandRunning: false,
      prefillPending: false,
    };
    for (const socket of session.sockets) socket.send(terminalFrame(session, { type: "exit" }));
    if (states.has(body.sessionId)) commit(body.sessionId, states.get(body.sessionId));
    jsonResponse(res, 200, {});
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/terminal/sync") {
    const body = await readJson(req);
    if (states.has(body.sessionId)) commit(body.sessionId, states.get(body.sessionId));
    jsonResponse(res, 200, {});
    return;
  }
  // 下一次到达的 attach（不分 Session）返回 503。开发模式 StrictMode 挂载时会多发一次随即被中止的
  // attach，挂载前注入会被那次请求吃掉、重连路径根本不走；必须等订阅建立（前端「订阅已建立」日志）
  // 之后再注入，配合 drop-subscriptions 触发重连。
  if (req.method === "POST" && url.pathname === "/__test__/fail-next-attach") {
    failNextAttach = true;
    jsonResponse(res, 200, { enabled: true });
    return;
  }
  // 模拟后端连接中断：断开该 Session 的全部长订阅（不改 state、不结束 Run），前端应进入有限重连。
  if (req.method === "POST" && url.pathname === "/__test__/drop-subscriptions") {
    const body = await readJson(req);
    for (const subscriber of subscribers.get(body.sessionId) ?? []) subscriber.destroy();
    jsonResponse(res, 200, {});
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-delegation") {
    sessions.set(SESSION_ID, {
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      title: "委派主会话",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(SESSION_ID, delegationState());
    publishSessionStatus(SESSION_ID);
    for (const id of [501, 502]) sessions.set(id, {
      session_id: id, workspace_id: WORKSPACE_ID, title: `子会话${id}`, session_type: "delegated",
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    });
    states.set(501, childDelegationState());
    publishSessionStatus(501);
    states.set(502, secondChildDelegationState());
    publishSessionStatus(502);
    jsonResponse(res, 200, { session_id: SESSION_ID, child_session_id: 501, second_child_session_id: 502 });
    return;
  }
  if (req.method === "GET" && url.pathname === "/terminal/shells") {
    jsonResponse(res, 200, { shells: terminalShells });
    return;
  }
  const terminalCreateRoute = url.pathname.match(/^\/sessions\/(\d+)\/terminal\/sessions$/);
  if (req.method === "POST" && terminalCreateRoute) {
    const sessionId = Number(terminalCreateRoute[1]);
    const body = await readJson(req);
    const session = createTerminalSession(sessionId, typeof body.shell === "string" ? body.shell : "auto");
    jsonResponse(res, 200, { terminalSessionId: session.entry.terminalSessionId });
    if (states.has(sessionId)) commit(sessionId, states.get(sessionId));
    return;
  }
  const terminalSessionRoute = url.pathname.match(/^\/sessions\/(\d+)\/terminal\/sessions\/([^/]+)$/);
  if (req.method === "DELETE" && terminalSessionRoute) {
    const sessionId = Number(terminalSessionRoute[1]);
    const session = findTerminalSession(sessionId, decodeURIComponent(terminalSessionRoute[2]));
    if (!session) {
      jsonResponse(res, 404, { detail: { code: "TERMINAL_SESSION_NOT_FOUND", message: "终端会话不存在", retryable: false } });
      return;
    }
    session.entry = { ...session.entry, status: "closed", endReason: "user_closed", exitCode: null };
    for (const socket of session.sockets) {
      socket.send(terminalFrame(session, { type: "exit" }));
    }
    jsonResponse(res, 200, {});
    if (states.has(sessionId)) commit(sessionId, states.get(sessionId));
    return;
  }
  if (req.method === "POST" && url.pathname === "/__test__/seed-background-tasks") {
    // 模拟后端登记表：种入看板条目与前台等待，经 full 帧推送（前端按 snapshot 收敛）。
    const body = await readJson(req);
    const sessionId = Number(body.sessionId);
    backgroundTasks.set(sessionId, body.entries ?? []);
    foregroundWaits.set(sessionId, body.foregroundWaits ?? []);
    if (states.has(sessionId)) commit(sessionId, states.get(sessionId));
    jsonResponse(res, 200, { ok: true });
    return;
  }
  const backgroundRoute = url.pathname.match(/^\/sessions\/(\d+)\/tool-calls\/([^/]+)\/(cancel|background)$/);
  if (req.method === "POST" && backgroundRoute) {
    // 与后端一致：登记过的调用按 tool_call_id 撤销或转后台；后台占位随撤销推到 cancelled。
    const sessionId = Number(backgroundRoute[1]);
    const toolCallId = decodeURIComponent(backgroundRoute[2]);
    const entries = backgroundTasks.get(sessionId) ?? [];
    const waits = foregroundWaits.get(sessionId) ?? [];
    const detach = backgroundRoute[3] === "background";
    const target = detach
      ? waits.find((entry) => entry.toolCallId === toolCallId)
      : entries.find((entry) => entry.toolCallId === toolCallId && entry.status === "running");
    if (!target) {
      jsonResponse(res, 409, { detail: { code: "TOOL_CALL_NOT_DETACHABLE", message: "这次工具调用已结束或不能转到后台", retryable: false } });
      return;
    }
    if (detach) {
      foregroundWaits.set(sessionId, waits.filter((entry) => entry !== target));
      backgroundTasks.set(sessionId, [target, ...entries]);
    } else {
      backgroundTasks.set(sessionId, entries.map((entry) => entry !== target ? entry
        : { ...entry, status: "cancelled", endedAt: new Date().toISOString() }));
    }
    const state = states.get(sessionId);
    if (!detach && state) {
      const messages = state.messages.map((message) => ({
        ...message,
        parts: message.parts.map((part) => part.type === "tool-call" && part.toolCallId === toolCallId && part.background
          ? { ...part, status: "cancelled", cancelReason: "已取消" } : part),
      }));
      states.set(sessionId, { ...state, messages });
      publishSessionStatus(sessionId);
    }
    if (states.has(sessionId)) commit(sessionId, states.get(sessionId));
    jsonResponse(res, 200, {});
    return;
  }
  const startRoute = url.pathname.match(/^\/sessions\/(\d+)\/tool-calls\/([^/]+)\/start-session$/);
  if (req.method === "POST" && startRoute) {
    // 与后端 `start_proposed_session` 一致：同一次提议重复点击返回同一个会话；提议不在可见历史里（回合被撤回）409；
    // 开出的会话进侧栏（目录失效），提议方快照的 `lineage.startedSessions` 记下它。
    const sessionId = Number(startRoute[1]);
    const toolCallId = decodeURIComponent(startRoute[2]);
    telemetry.requestBodies.push({ sessionId, toolCallId, startSession: true });
    const state = states.get(sessionId);
    const existing = (state?.lineage?.startedSessions ?? []).find((entry) => entry.toolCallId === toolCallId);
    if (existing) {
      jsonResponse(res, 200, sessionResponse(sessions.get(existing.sessionId)));
      return;
    }
    const proposal = state?.messages.flatMap((message) => message.parts)
      .find((part) => part.type === "tool-call" && part.toolCallId === toolCallId && part.displayData?.kind === "session-proposal");
    if (!proposal) {
      jsonResponse(res, 409, { detail: { code: "PROPOSAL_UNAVAILABLE", message: "这次提议已不可用", retryable: false } });
      return;
    }
    const startedId = Math.max(...sessions.keys()) + 1;
    const context = proposal.displayData.context;
    sessions.set(startedId, {
      session_id: startedId, workspace_id: WORKSPACE_ID, title: proposal.displayData.title,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
      session_type: context === "fork" ? "user_fork" : "user",
      // 两种开法都挂在提议方下面（侧栏树）。
      sidebar_parent_session_id: sessionId,
    });
    states.set(startedId, { ...emptyState(), title: proposal.displayData.title });
    commit(sessionId, { ...state, lineage: { ...state.lineage, startedSessions: [...(state.lineage?.startedSessions ?? []), { toolCallId, sessionId: startedId }] } });
    publishCatalog();
    jsonResponse(res, 200, sessionResponse(sessions.get(startedId)));
    return;
  }
  const configurationRoute = url.pathname.match(/^\/sessions\/(\d+)\/configuration-proposals\/([^/]+)\/(apply|finish|dismiss)$/);
  if (req.method === "POST" && configurationRoute) {
    // 与后端 `ConfigurationProposalService` 的契约一致（设计稿附：接线契约）：只认这个会话里的提议；结局写在提议 part 的
    // `configurationOutcome` 上；没有待登录条目时同一次提交发出的应用消息只给模型、不投影，这里不画。
    // 模拟规则：地址里带 `oauth` 的 MCP 服务应用后要登录；`finish` 把仍待登录的条目记为跳过。密钥只记数量，不进快照。
    const sessionId = Number(configurationRoute[1]);
    const toolCallId = decodeURIComponent(configurationRoute[2]);
    const command = configurationRoute[3];
    const body = await readJson(req);
    telemetry.requestBodies.push({ sessionId, toolCallId, configurationCommand: command, items: body.items, secretSlots: Object.keys(body.secrets ?? {}), launch: body.modelConfigId === undefined ? undefined : { modelConfigId: body.modelConfigId, reasoningEffort: body.reasoningEffort } });
    const state = states.get(sessionId);
    const proposal = state?.messages.flatMap((message) => message.parts)
      .find((part) => part.type === "tool-call" && part.toolCallId === toolCallId && part.displayData?.kind === "configuration-proposal");
    const outcome = proposal?.configurationOutcome;
    const allowed = { apply: !outcome, finish: outcome?.state === "needs_login", dismiss: !outcome };
    if (!proposal || !allowed[command]) {
      jsonResponse(res, 409, { detail: { code: "PROPOSAL_UNAVAILABLE", message: "这次提议已不可用", retryable: false } });
      return;
    }
    let nextOutcome;
    if (command === "apply") {
      const items = body.items.map(({ id, payload }) => {
        const item = proposal.displayData.items.find((candidate) => candidate.id === id);
        const loginNeeded = item.type === "mcp_server" && String((payload ?? item.payload).config?.url ?? "").includes("oauth");
        return {
          id, result: payload ? "applied_edited" : "applied", edited_fields: payload ? Object.keys(payload).filter((key) => JSON.stringify(payload[key]) !== JSON.stringify(item.payload[key])) : [],
          verification: loginNeeded ? "needs_login" : item.type === "mcp_server" ? "verified" : null,
          message: loginNeeded ? null : item.type === "mcp_server" ? "已连接 · 26 个工具" : null,
        };
      });
      nextOutcome = { state: items.some((item) => item.verification === "needs_login") ? "needs_login" : "applied", items };
    } else if (command === "finish") {
      nextOutcome = { ...outcome, state: "applied", items: outcome.items.map((item) => item.verification === "needs_login" ? { ...item, result: "skipped", verification: null } : item) };
    } else {
      nextOutcome = { state: "dismissed", items: outcome?.items ?? [] };
    }
    const messages = state.messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) => part === proposal ? { ...part, configurationOutcome: nextOutcome } : part),
    }));
    commit(sessionId, { ...state, messages });
    jsonResponse(res, 200, {});
    return;
  }
  const outcomeRoute = url.pathname.match(/^\/sessions\/(\d+)\/tool-calls\/([^/]+)\/(dismiss-proposal|do-here)$/);
  if (req.method === "POST" && outcomeRoute) {
    // 与后端 `SessionProposalService` 一致：只认还没开出、没有结局的提议（不要了可重复）；结局写在提议 part 上，
    // 「在这里做」同时在本会话发出一条只给模型、不投影的用户消息（这里不画）。
    const sessionId = Number(outcomeRoute[1]);
    const toolCallId = decodeURIComponent(outcomeRoute[2]);
    const outcome = outcomeRoute[3] === "dismiss-proposal" ? "dismissed" : "done_here";
    const body = await readJson(req);
    telemetry.requestBodies.push({ ...body, sessionId, toolCallId, proposalOutcome: outcome });
    const state = states.get(sessionId);
    const proposal = state?.messages.flatMap((message) => message.parts)
      .find((part) => part.type === "tool-call" && part.toolCallId === toolCallId && part.displayData?.kind === "session-proposal");
    const started = (state?.lineage?.startedSessions ?? []).some((entry) => entry.toolCallId === toolCallId);
    const repeat = proposal?.proposalOutcome === "dismissed" && outcome === "dismissed";
    if (!proposal || started || (proposal.proposalOutcome && !repeat)) {
      jsonResponse(res, 409, { detail: { code: "PROPOSAL_UNAVAILABLE", message: "这次提议已不可用", retryable: false } });
      return;
    }
    const messages = state.messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) => part === proposal ? { ...part, proposalOutcome: outcome } : part),
    }));
    commit(sessionId, { ...state, messages });
    jsonResponse(res, 200, {});
    return;
  }
  const decisionRoute = url.pathname.match(/^\/sessions\/(\d+)\/tool-calls\/([^/]+)\/decision$/);
  if (req.method === "POST" && decisionRoute) {
    // 与后端一致：只认仍在等待的调用（否则 409）；回复类决定把占位推到 completed，载荷并进展示数据。
    const sessionId = Number(decisionRoute[1]);
    const toolCallId = decodeURIComponent(decisionRoute[2]);
    const body = await readJson(req);
    telemetry.requestBodies.push({ ...body, sessionId, toolCallId });
    const state = states.get(sessionId);
    const awaiting = state?.messages.some((message) => message.parts.some((part) => part.type === "tool-call" && part.toolCallId === toolCallId && part.awaitingUser));
    if (!awaiting) {
      jsonResponse(res, 409, { detail: { code: "DECISION_NOT_AWAITED", message: "该操作已不在等待决定，请刷新后重试", retryable: true } });
      return;
    }
    commit(sessionId, settleAwaiting(state, (part) => part.toolCallId === toolCallId, (part) => ({
      ...part, status: "completed", awaitingUser: false,
      displayData: { ...part.displayData, decision: body.decision, ...(body.data ?? {}) },
    })));
    jsonResponse(res, 200, {});
    return;
  }
  if (req.method === "GET" && url.pathname === "/terminal/sandbox") {
    // 本机沙箱能力是机器级事实；模拟后端按「支持」回答，「请求批准」可选。
    jsonResponse(res, 200, { status: "supported", reason: "", grants_enforceable: true });
    return;
  }
  const permissionRoute = url.pathname.match(/^\/sessions\/(\d+)\/terminal-permission$/);
  if (req.method === "POST" && permissionRoute) {
    // 与后端一致：权限是会话事实，随时可切，新值经 snapshot 推回。
    const sessionId = Number(permissionRoute[1]);
    const body = await readJson(req);
    telemetry.requestBodies.push({ ...body, sessionId, terminalPermission: true });
    const state = states.get(sessionId);
    if (state) commit(sessionId, { ...state, terminal: { ...state.terminal, permissionMode: body.mode } });
    jsonResponse(res, 200, {});
    return;
  }
  const approvalRoute = url.pathname.match(/^\/sessions\/(\d+)\/terminal-approvals\/([^/]+)\/decision$/);
  if (req.method === "POST" && approvalRoute) {
    // 与后端一致：只认页面上仍在等待的批准（否则 409 `TERMINAL_APPROVAL_EXPIRED`），决定后从页面移除。
    const sessionId = Number(approvalRoute[1]);
    const requestId = decodeURIComponent(approvalRoute[2]);
    const body = await readJson(req);
    telemetry.requestBodies.push({ ...body, sessionId, approvalId: requestId });
    const state = states.get(sessionId);
    if (!state?.terminal?.approvals?.some((approval) => approval.id === requestId)) {
      jsonResponse(res, 409, { detail: { code: "TERMINAL_APPROVAL_EXPIRED", message: "这次终端批准已失效", retryable: false } });
      return;
    }
    commit(sessionId, { ...state, terminal: { ...state.terminal, approvals: state.terminal.approvals.filter((approval) => approval.id !== requestId) } });
    jsonResponse(res, 200, {});
    return;
  }
  if (req.method === "POST" && /^\/sessions\/\d+\/cancel$/.test(url.pathname)) {
    // 与后端一致按 Session 取消：只投递停止信号，终态经长订阅到达。
    handleCancel(res, Number(url.pathname.split("/")[2]));
    return;
  }
  const queuedRoute = url.pathname.match(/^\/sessions\/(\d+)\/queued-messages\/([^/]+)$/);
  if (req.method === "DELETE" && queuedRoute) {
    handleQueuedWithdraw(res, Number(queuedRoute[1]), decodeURIComponent(queuedRoute[2]), false);
    return;
  }
  const sendNowRoute = url.pathname.match(/^\/sessions\/(\d+)\/queued-messages\/([^/]+)\/send-now$/);
  if (req.method === "POST" && sendNowRoute) {
    handleQueuedWithdraw(res, Number(sendNowRoute[1]), decodeURIComponent(sendNowRoute[2]), true);
    return;
  }
  if (req.method === "GET" && /^\/sessions\/\d+$/.test(url.pathname)) {
    const sessionId = Number(url.pathname.split("/")[2]);
    const session = sessions.get(sessionId);
    if (!session) {
      jsonResponse(res, 404, { detail: { code: "SESSION_NOT_FOUND", message: "会话不存在" } });
      return;
    }
    jsonResponse(res, 200, sessionResponse(session));
    return;
  }
  const historyRoute = url.pathname.match(/^\/sessions\/(\d+)\/assistant\/messages$/);
  if (req.method === "GET" && historyRoute) {
    // 与后端 `history_page` 一致：完整历史中 end 之前的一页，越界（快照已被替换）时 409。
    const messages = states.get(Number(historyRoute[1]))?.messages ?? [];
    const end = Number(url.searchParams.get("end"));
    if (end > messages.length) {
      jsonResponse(res, 409, { detail: { code: "HISTORY_STALE", message: "对话已更新，请重新加载更早的消息", retryable: false } });
      return;
    }
    const start = turnStart(messages, end - HISTORY_WINDOW_MESSAGES);
    jsonResponse(res, 200, { messages: messages.slice(start, end), messageOffset: start, revision: revisions.get(Number(historyRoute[1])) ?? 0 });
    return;
  }
  const withdrawRoute = url.pathname.match(/^\/sessions\/(\d+)\/messages\/([^/]+)\/withdraw$/);
  if (req.method === "POST" && withdrawRoute) {
    handleWithdraw(res, Number(withdrawRoute[1]), decodeURIComponent(withdrawRoute[2]));
    return;
  }
  const sessionRoute = url.pathname.match(/^\/sessions\/(\d+)\/(messages|resume)$/);
  if (req.method === "POST" && sessionRoute) {
    const routeSessionId = Number(sessionRoute[1]);
    try {
      if (sessionRoute[2] === "resume") handleBusinessResume(res, routeSessionId);
      else handleMessage(res, await readJson(req), routeSessionId);
    } catch {
      jsonResponse(res, 400, { detail: { code: "INVALID_REQUEST", message: "invalid request", retryable: false } });
    }
    return;
  }
  if (req.method === "POST" && /^\/sessions\/\d+\/assistant\/attach$/.test(url.pathname)) {
    if (failNextAttach) {
      failNextAttach = false;
      jsonResponse(res, 503, { detail: { code: "ATTACH_TEMPORARY_FAILURE", message: "attach temporarily unavailable", retryable: true } });
      return;
    }
    handleAttach(res, Number(url.pathname.split("/")[2]));
    return;
  }
  jsonResponse(res, 404, { detail: "not found" });
});

const terminalSockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const route = url.pathname.match(/^\/sessions\/(\d+)\/terminal\/sessions\/([^/]+)\/stream$/);
  if (!route) {
    socket.destroy();
    return;
  }
  const terminalSessionId = decodeURIComponent(route[2]);
  const session = findTerminalSession(Number(route[1]), terminalSessionId);
  terminalSockets.handleUpgrade(req, socket, head, (ws) => (
    session ? handleTerminalSocket(ws, session) : rejectMissingTerminalSession(ws, terminalSessionId)
  ));
});

server.listen(PORT, HOST, () => {
  console.log(`E2E test service listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 250).unref();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
