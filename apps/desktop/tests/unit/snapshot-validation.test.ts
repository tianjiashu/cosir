import { describe, expect, it } from "vitest";

import { parseHistoryPage, parseTransportState, TransportSnapshotValidationError } from "@/lib/assistant/transport/snapshot-validation";
import type { TransportLineage, TransportMessagePart, TransportTerminal } from "@/lib/assistant/contract";
import {
  activity,
  agentMessage, agentMessagePart,
  assistantMessage,
  outcome,
  queuedMessage,
  terminalSession,
  transportState,
  usage,
  userMessage,
} from "./transport-fixtures";
import { githubProposal } from "./configuration-proposal-fixtures";

/** 去掉一个必填字段，模拟漂移的后端快照。 */
function without(value: object, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...value };
  delete copy[key];
  return copy;
}

const withToolPart = (part: Record<string, unknown>) => transportState({
  messages: [assistantMessage("assistant-turn-1", 1, [part as unknown as TransportMessagePart])],
  activity: activity(1, "running"),
});

describe("Transport snapshot validation", () => {
  it("returns the complete server snapshot without creating fields", () => {
    const snapshot = transportState();
    expect(parseTransportState(snapshot)).toBe(snapshot);
  });

  it("Session 标题是必填的字符串；未开始的会话还没有标题，允许为空", () => {
    const withoutTitle: Record<string, unknown> = { ...transportState() };
    delete withoutTitle.title;
    expect(() => parseTransportState(withoutTitle)).toThrow(TransportSnapshotValidationError);
    expect(parseTransportState(transportState({ title: "" })).title).toBe("");
  });

  it("接受 Session 视角的完整 snapshot：消息、结局、活动与排队消息", () => {
    const snapshot = transportState({
      messages: [userMessage("1", 1), assistantMessage("assistant-1", 1, undefined, outcome("completed"))],
      activity: activity(1, "completed", { endReason: "end", contextWindowTotal: 128_000 }),
      queuedMessages: [queuedMessage("2")],
    });
    expect(parseTransportState(snapshot)).toBe(snapshot);
  });

  it("用量是固定的七项（含缓存写入）：缺少缓存写入的旧形状被拒绝", () => {
    const withUsage = (value: object) => transportState({ activity: activity(1, "completed", { usage: value as never }) });
    const snapshot = withUsage(usage({ input_tokens: 2_000, cache_hit_tokens: 1_500, cache_write_tokens: 300, cache_miss_tokens: 500 }));
    expect(parseTransportState(snapshot)).toBe(snapshot);
    expect(() => parseTransportState(withUsage(without(usage(), "cache_write_tokens")))).toThrow(TransportSnapshotValidationError);
  });

  it.each(["runs", "current_run_id", "approvals", "context_window_total"])("拒绝已删除的 Run 视角字段 %s", (field) => {
    expect(() => parseTransportState({ ...transportState(), [field]: [] })).toThrow(TransportSnapshotValidationError);
  });

  it("terminal.sessions 是必填数组，条目按固定字段校验", () => {
    const withoutSessions = transportState();
    delete (withoutSessions.terminal as Partial<TransportTerminal>).sessions;
    expect(() => parseTransportState(withoutSessions)).toThrow(TransportSnapshotValidationError);

    const snapshot = transportState({
      terminal: { sessions: [
        terminalSession("t1"),
        terminalSession("t2", { status: "exited", exitCode: 0, endReason: "shell_exited", integration: "unavailable" }),
      ] },
    });
    expect(parseTransportState(snapshot)).toBe(snapshot);
  });

  it("终端批准带提权档位，只认两档", () => {
    const approval = { id: "a1", originSessionId: 1, originTitle: "", toolCallId: "c1", command: "ls", shell: "sh", cwd: "/w", intent: "" };
    expect(parseTransportState(transportState({ terminal: { approvals: [{ ...approval, escalation: "no_sandbox" }] } })).terminal.approvals[0].escalation)
      .toBe("no_sandbox");
    expect(() => parseTransportState(transportState({ terminal: { approvals: [{ ...approval, escalation: "full" } as never] } })))
      .toThrow(/terminal\.approvals\[0\]\.escalation/);
    expect(() => parseTransportState(transportState({ terminal: { approvals: [approval as never] } })))
      .toThrow(TransportSnapshotValidationError);
  });

  it("拒绝重复会话、未知状态与多余字段", () => {
    expect(() => parseTransportState(transportState({ terminal: { sessions: [terminalSession("t1"), terminalSession("t1")] } })))
      .toThrow(/terminal\.sessions\[1\]\.terminalSessionId/);
    expect(() => parseTransportState(transportState({
      terminal: { sessions: [{ ...terminalSession("t1"), status: "interrupted" } as never] },
    }))).toThrow(/terminal\.sessions\[0\]\.status/);
    expect(() => parseTransportState(transportState({
      terminal: { sessions: [{ ...terminalSession("t1"), generation: "g1" } as never] },
    }))).toThrow(TransportSnapshotValidationError);
    // 会话只由用户创建，不再有创建者字段。
    expect(() => parseTransportState(transportState({
      terminal: { sessions: [{ ...terminalSession("t1"), createdBy: "user" } as never] },
    }))).toThrow(TransportSnapshotValidationError);
  });

  it("rejects a missing messages field instead of treating it as an empty conversation", () => {
    const snapshot = transportState() as Partial<ReturnType<typeof transportState>>;
    delete snapshot.messages;
    expect(() => parseTransportState(snapshot)).toThrow("snapshot");
  });

  it("消息必须携带 turn、inherited 与 outcome 字段", () => {
    const message = { id: "1", role: "user", parts: [] };
    expect(() => parseTransportState({ ...transportState(), messages: [message] })).toThrow("messages[0]");
  });

  it("source 只允许出现在 user 消息上，字段固定", () => {
    const agent = transportState({ messages: [agentMessage("1", 1)] });
    expect(parseTransportState(agent)).toBe(agent);
    const onAssistant = transportState({
      messages: [{ ...assistantMessage("assistant-1", 1), source: { sessionId: 1, name: "x", report: null } }],
    });
    expect(() => parseTransportState(onAssistant)).toThrow("messages[0].source");
    const extra = transportState({ messages: [{ ...agentMessage("1", 1), source: { sessionId: 1, name: "x", kind: "agent" } as never }] });
    expect(() => parseTransportState(extra)).toThrow("messages[0].source");
  });

  it("途中来信 part 字段固定，来源校验与 user 消息同一份", () => {
    const valid = transportState({ messages: [assistantMessage("assistant-1", 1, [agentMessagePart("5")])] });
    expect(parseTransportState(valid)).toBe(valid);
    const noSource = { ...agentMessagePart("5"), source: { sessionId: 1 } } as never;
    expect(() => parseTransportState(transportState({ messages: [assistantMessage("assistant-1", 1, [noSource])] })))
      .toThrow("messages[0].parts[0].source");
  });

  it("outcome 只允许出现在助手消息上，且状态必须是终态", () => {
    const onUser = transportState({ messages: [{ ...userMessage("1", 1), outcome: outcome("completed") }] });
    expect(() => parseTransportState(onUser)).toThrow("messages[0].outcome");
    const running = transportState({
      messages: [assistantMessage("assistant-turn-1", 1, [], { ...outcome("completed"), status: "running" as never })],
    });
    expect(() => parseTransportState(running)).toThrow("messages[0].outcome.status");
  });

  it.each(["idle", "pending", "interrupted"])("活动状态收敛到后端五个值，拒绝 %s", (status) => {
    const snapshot = transportState({ activity: activity(1, status as never) });
    expect(() => parseTransportState(snapshot)).toThrow("activity.status");
  });

  it.each([null, 0, 128_000])("接受活动窗口值 %s，保持原快照不补字段", (contextWindowTotal) => {
    const snapshot = transportState({ activity: activity(1, "running", { contextWindowTotal }) });
    expect(parseTransportState(snapshot)).toBe(snapshot);
  });

  it.each([undefined, -1, 0.5, "128000", true, NaN, Infinity])("拒绝非法活动窗口值 %s", (contextWindowTotal) => {
    const snapshot = transportState({ activity: activity(1, "running", { contextWindowTotal: contextWindowTotal as never }) });
    expect(() => parseTransportState(snapshot)).toThrow("activity");
  });

  it("消息 id 在消息与排队消息之间唯一", () => {
    const snapshot = transportState({ messages: [userMessage("1", 1)], queuedMessages: [queuedMessage("1")] });
    expect(() => parseTransportState(snapshot)).toThrow("queuedMessages[0].id");
  });

  it("排队消息只携带 id、role、parts、delivery", () => {
    const snapshot = transportState({ queuedMessages: [{ ...queuedMessage("2"), runId: 1 } as never] });
    expect(() => parseTransportState(snapshot)).toThrow("queuedMessages[0]");
  });

  it("rejects invalid tool lifecycle state with a diagnostic path", () => {
    const snapshot = withToolPart({presentation: "activity",  type: "tool-call", awaitingUser: false, toolCallId: "t1", toolName: "read_file", status: "future", args: {} });
    expect(() => parseTransportState(snapshot)).toThrow("messages[0].parts[0].status");
  });

  // 目的：子会话 id 只有展示数据一份；潜在缺陷：part 顶层再带一份，两处兜底读、各说各话。
  it("子会话 id 只在展示数据里，part 顶层带它会被拒收", () => {
    const part = {presentation: "standalone",  type: "tool-call", awaitingUser: false, toolCallId: "delegate-1", toolName: "delegate_task", status: "completed", args: {}, displayData: { kind: "delegation-result", title: "前端", child_session_id: 501 } };
    const snapshot = withToolPart(part);
    expect(parseTransportState(snapshot)).toBe(snapshot);
    expect(() => parseTransportState(withToolPart({ ...part, displayData: { ...part.displayData, child_session_id: 0 } }))).toThrow("child_session_id");
    expect(() => parseTransportState(withToolPart({ ...part, child_session_id: 501 }))).toThrow("已知字段");
  });

  it("接受后端 execute_terminal 流式输出的去重序号 terminalOutputSeq", () => {
    const part = {presentation: "activity",  type: "tool-call", awaitingUser: false, toolCallId: "exec-1", toolName: "execute_terminal", status: "running", args: {}, terminalOutputSeq: 3 };
    const snapshot = withToolPart(part);
    expect(parseTransportState(snapshot)).toBe(snapshot);
    expect(() => parseTransportState(withToolPart({ ...part, terminalOutputSeq: -1 }))).toThrow("terminalOutputSeq");
  });

  // 目的：交付记录是卡片的唯一来源，漂移的形状要在入口被拦下；潜在缺陷：多余或错类型字段一路传到胶囊里才崩。
  it("工具 part 的 deliverables 逐项按类型校验字段", () => {
    const part = { presentation: "quiet", type: "tool-call", awaitingUser: false, toolCallId: "p1", toolName: "present_deliverables", status: "completed", args: {} };
    const file = { type: "file", key: "/w/a.md", caption: "说明", workspacePath: "a.md", absolutePath: "/w/a.md", kind: "markdown", size: 12, width: null, height: null };
    const directory = { type: "directory", key: "/w/dist", caption: null, workspacePath: null, absolutePath: "/w/dist" };
    const url = { type: "url", key: "http://localhost:5173/", caption: null, url: "http://localhost:5173" };
    const ok = withToolPart({ ...part, deliverables: [file, directory, url] });
    expect(parseTransportState(ok)).toBe(ok);
    expect(() => parseTransportState(withToolPart({ ...part, deliverables: [{ ...file, extra: 1 }] }))).toThrow("deliverables[0]");
    expect(() => parseTransportState(withToolPart({ ...part, deliverables: [{ ...file, kind: "spreadsheet" }] }))).toThrow("deliverables[0]");
    expect(() => parseTransportState(withToolPart({ ...part, deliverables: [{ ...url, size: 1 }] }))).toThrow("deliverables[0]");
    expect(() => parseTransportState(withToolPart({ ...part, deliverables: [{ ...file, width: 0, height: 10 }] }))).toThrow("deliverables[0].width");
    expect(() => parseTransportState(withToolPart({ ...part, deliverables: [without(directory, "workspacePath")] }))).toThrow("deliverables[0]");
    expect(() => parseTransportState(withToolPart({ ...part, deliverables: {} }))).toThrow("deliverables");
  });

  it("accepts the minimal child session display contract", () => {
    const snapshot = withToolPart({presentation: "standalone",
      type: "tool-call", awaitingUser: false, toolCallId: "delegate-1", toolName: "delegate_task", status: "completed", args: {},
      displayData: { kind: "delegation-result", title: "审查代码", role: "Reviewer", child_session_id: 501, status: "completed" },
    });
    expect(parseTransportState(snapshot)).toBe(snapshot);
  });

  it("accepts the session_send / session_read / session_stop result contract", () => {
    const part = (displayData: Record<string, unknown>) => withToolPart({presentation: "activity",
      type: "tool-call", awaitingUser: false, toolCallId: "read-1", toolName: "session_read", status: "completed", args: {}, displayData,
    });
    const snapshot = part({
      kind: "agent-session-result", operation: "read", session_id: 501,
      agent_name: "审查代码", final_output: "已完成审查。", end_reason: null,
    });
    expect(parseTransportState(snapshot)).toBe(snapshot);
    const sent = part({ kind: "agent-session-result", operation: "send", session_id: 501, agent_name: "收件方" });
    expect(parseTransportState(sent)).toBe(sent);
    const stopped = part({ kind: "agent-session-result", operation: "stop", session_id: 501, agent_name: "子会话" });
    expect(parseTransportState(stopped)).toBe(stopped);
    // 停止结果只定位对方，不带最终输出。
    expect(() => parseTransportState(part({
      kind: "agent-session-result", operation: "stop", session_id: 501, agent_name: "子会话", final_output: null, end_reason: null,
    }))).toThrow("固定字段");
    // 对方 Run 的状态读会话状态推送，不在展示数据里。
    expect(() => parseTransportState(part({
      kind: "agent-session-result", operation: "send", session_id: 501,
      agent_name: "主会话", status: "completed",
    }))).toThrow("固定字段");
    expect(() => parseTransportState(part({
      kind: "agent-session-result", operation: "send", direction: "sideways", session_id: 501,
      agent_name: null,
    }))).toThrow("固定字段");
  });

  // 目的：提议卡只认固定字段；潜在缺陷：后端多带或改名字段时卡片读到半截数据。
  it("accepts the session proposal display contract and rejects fields outside it", () => {
    const proposal = (displayData: Record<string, unknown>) => withToolPart({presentation: "standalone",
      type: "tool-call", awaitingUser: false, toolCallId: "propose-1", toolName: "start_session", status: "completed", args: {}, displayData,
    });
    const valid = { kind: "session-proposal", title: "前端部分", message: "只做前端", context: "fork", initiation: "own_initiative" };
    const snapshot = proposal(valid);
    expect(parseTransportState(snapshot)).toBe(snapshot);
    // 提议开出的会话只在快照的 `lineage.startedSessions`，展示数据不带 Session id。
    expect(() => parseTransportState(proposal({ ...valid, session_id: 41 }))).toThrow("固定字段");
    expect(() => parseTransportState(proposal({ ...valid, context: "inherit" }))).toThrow("context");
    expect(() => parseTransportState(proposal({ ...valid, title: " " }))).toThrow("title");
    expect(() => parseTransportState(proposal({ ...valid, initiation: "offer" }))).toThrow("initiation");
    // 全新会话另带背景；带了就不能是空的。
    const fresh = proposal({ ...valid, context: "fresh", background: "目标是统一登录页" });
    expect(parseTransportState(fresh)).toBe(fresh);
    expect(() => parseTransportState(proposal({ ...valid, context: "fresh", background: "" }))).toThrow("background");
  });

  // 目的：卡片按调用 id 找自己开出的会话；潜在缺陷：同一调用两条条目时卡片打开哪个不确定。
  it("lineage.startedSessions 必填，每次调用至多一条", () => {
    const entry = { toolCallId: "propose-1", sessionId: 41 };
    expect(parseTransportState(transportState({ lineage: { startedSessions: [entry] } })).lineage.startedSessions).toEqual([entry]);
    const missing = transportState();
    delete (missing.lineage as Partial<TransportLineage>).startedSessions;
    expect(() => parseTransportState(missing)).toThrow("lineage");
    expect(() => parseTransportState(transportState({ lineage: { startedSessions: [entry, { ...entry, sessionId: 42 }] } }))).toThrow("lineage.startedSessions[1].toolCallId");
    expect(() => parseTransportState(transportState({ lineage: { startedSessions: [{ ...entry, sessionId: 0 }] } }))).toThrow("lineage.startedSessions[0].sessionId");
    expect(() => parseTransportState(transportState({ lineage: { startedSessions: [{ ...entry, extra: 1 } as never] } }))).toThrow("lineage.startedSessions[0]");
  });

  it("rejects child output embedded in a parent delegation display", () => {
    const snapshot = withToolPart({presentation: "standalone",
      type: "tool-call", awaitingUser: false, toolCallId: "delegate-1", toolName: "delegate_task", status: "completed", args: {},
      displayData: { kind: "delegation-result", title: "审查代码", child_session_id: 501, status: "completed", final_output: "不应进入父级委派卡片" },
    });
    expect(() => parseTransportState(snapshot)).toThrow("已知字段");
  });

  it("rejects a top-level command error: command rejections are returned by HTTP, not the snapshot", () => {
    const snapshot = { ...transportState(), error: { code: "RUN_NOT_RESUMABLE", message: "x" } };
    expect(() => parseTransportState(snapshot)).toThrow("snapshot");
  });

  it("accepts a controlled outcome error payload and rejects one missing its message", () => {
    const failed = outcome("failed", {
      endReason: "model_insufficient_quota",
      error: { code: "model_insufficient_quota", message: "模型服务配额或余额不足，请充值或更换模型" },
    });
    const snapshot = transportState({ messages: [assistantMessage("assistant-turn-1", 1, [], failed)] });
    expect(parseTransportState(snapshot)).toBe(snapshot);
    const broken = transportState({
      messages: [assistantMessage("assistant-turn-1", 1, [], { ...failed, error: { code: "x" } as never })],
    });
    expect(() => parseTransportState(broken)).toThrow("messages[0].outcome.error");
  });

  // 目的：等待用户是后端每次显式写的事实，缺省会让「排队待执行」与「等你操作」再次混在 pending 里。
  it("工具调用的 awaitingUser 必须是布尔值，缺省或非布尔都拒绝", () => {
    const base = {presentation: "activity",  type: "tool-call", toolCallId: "h1", toolName: "ask_user", status: "pending", args: {} };
    expect(() => parseTransportState(withToolPart(base))).toThrow("messages[0].parts[0].awaitingUser");
    expect(() => parseTransportState(withToolPart({ ...base, awaitingUser: "true" }))).toThrow("awaitingUser");
    const awaiting = withToolPart({ ...base, awaitingUser: true });
    expect(parseTransportState(awaiting)).toBe(awaiting);
  });

  // 类别来自后端；文案、图标与标题仍由前端表达，不接受后端注入外壳。
  it("tool-call part 接受呈现枚举，拒绝外壳对象与 heading", () => {
    const base = {presentation: "activity",  type: "tool-call", awaitingUser: false, toolCallId: "r1", toolName: "read_file", status: "running", args: { path: "a.ts" } };
    const ok = withToolPart(base);
    expect(parseTransportState(ok)).toBe(ok);
    expect(() => parseTransportState(withToolPart({ ...base, presentation: { verb: "读取文件", icon: "eye" } }))).toThrow("工具呈现类别");
    expect(() => parseTransportState(withToolPart({ ...base, heading: { title: "读取文件", target: "a.ts" } }))).toThrow("已知字段");
  });

  it("结局带 durationMs（必填非负整数），活动带 ISO 的 startedAt", () => {
    const timed = transportState({ messages: [assistantMessage("a1", 1, [], outcome("completed", { durationMs: 192_000 }))] });
    expect(parseTransportState(timed)).toBe(timed);
    expect(() => parseTransportState(transportState({
      messages: [assistantMessage("a1", 1, [], outcome("completed", { durationMs: null as never }))],
    }))).toThrow("outcome.durationMs");
    expect(() => parseTransportState(transportState({
      messages: [assistantMessage("a1", 1, [], outcome("completed", { durationMs: -1 }))],
    }))).toThrow("outcome.durationMs");
    expect(() => parseTransportState(transportState({ messages: [assistantMessage("a1", 1, [], without(outcome("completed"), "durationMs") as never)] }))).toThrow("outcome");
    expect(() => parseTransportState(transportState({ activity: activity(1, "running", { startedAt: "not a date" }) }))).toThrow("activity.startedAt");
    expect(() => parseTransportState(transportState({ activity: without(activity(1, "running"), "startedAt") as never }))).toThrow("activity");
  });

  it("rejects an activity without the error field instead of tolerating a partial snapshot", () => {
    const partial = { ...activity(1, "running") } as Partial<ReturnType<typeof activity>>;
    delete partial.error;
    expect(() => parseTransportState(transportState({ activity: partial as never }))).toThrow("activity");
  });
});

describe("history window", () => {
  it("快照必须带非负整数的 messageOffset", () => {
    expect(parseTransportState(transportState({ messageOffset: 12 })).messageOffset).toBe(12);
    expect(() => parseTransportState(transportState({ messageOffset: -1 }))).toThrow("messageOffset");
    expect(() => parseTransportState(without(transportState(), "messageOffset"))).toThrow(TransportSnapshotValidationError);
  });

  it("更早的一页与已加载消息 id 不得重复", () => {
    const page = { messages: [userMessage("u0", 1), assistantMessage("a0", 1)], messageOffset: 0, revision: 3 };
    expect(parseHistoryPage(page, new Set(["u1"])).messages).toHaveLength(2);
    expect(() => parseHistoryPage(page, new Set(["a0"]))).toThrow(TransportSnapshotValidationError);
    expect(() => parseHistoryPage({ ...page, extra: 1 }, new Set())).toThrow(TransportSnapshotValidationError);
    expect(() => parseHistoryPage({ ...page, revision: -1 }, new Set())).toThrow("history.revision");
  });
});


describe("model activity boundary", () => {
  it("only running carries a valid phase and the phase never carries raw reasoning", () => {
    const modelActivity = { stepId: "step-2", phase: "reasoning" as const, startedAt: "2026-11-18T04:00:00.000Z" };
    const snapshot = transportState({ activity: activity(1, "running", { modelActivity }) });
    expect(parseTransportState(snapshot)).toBe(snapshot);
    expect(() => parseTransportState(transportState({ activity: activity(1, "cancelled", { modelActivity }) }))).toThrow();
    expect(() => parseTransportState(transportState({ activity: activity(1, "running", { modelActivity: { ...modelActivity, text: "private" } as never }) }))).toThrow();
    const withoutStart = { stepId: modelActivity.stepId, phase: modelActivity.phase };
    expect(() => parseTransportState(transportState({ activity: activity(1, "running", { modelActivity: withoutStart as never }) }))).toThrow();
    expect(() => parseTransportState(transportState({ messages: [assistantMessage("a", 1, [{ type: "reasoning", text: "private" } as never])] }))).toThrow();
  });
});

describe("配置提议的快照契约", () => {
  const proposalPart = (overrides: Record<string, unknown> = {}) => ({
    presentation: "standalone", type: "tool-call", awaitingUser: false, toolCallId: "p1", toolName: "propose_configuration", status: "completed", args: {},
    displayData: githubProposal(), ...overrides,
  });

  it("接受提议展示数据与结局字段", () => {
    const configurationOutcome = { state: "applied", items: [{ id: "i1", result: "applied", verification: "verified", message: "已连接 · 26 个工具", edited_fields: [] }] };
    expect(() => parseTransportState(withToolPart(proposalPart({ configurationOutcome })))).not.toThrow();
  });

  it("拒绝漂移的条目、密钥槽与结局", () => {
    const display = githubProposal();
    expect(() => parseTransportState(withToolPart(proposalPart({ displayData: { ...display, items: [{ ...display.items[0], type: "unknown" }] } })))).toThrow(TransportSnapshotValidationError);
    expect(() => parseTransportState(withToolPart(proposalPart({ displayData: { ...display, secrets: [{ ...display.secrets[0], value: "leak" }] } })))).toThrow(TransportSnapshotValidationError);
    expect(() => parseTransportState(withToolPart(proposalPart({ configurationOutcome: { state: "applying", items: [] } })))).toThrow(TransportSnapshotValidationError);
    // 已删掉的一键还原：结局里不再有 restored 状态与 restorable 字段。
    expect(() => parseTransportState(withToolPart(proposalPart({ configurationOutcome: { state: "restored", items: [] } })))).toThrow(TransportSnapshotValidationError);
    expect(() => parseTransportState(withToolPart(proposalPart({ configurationOutcome: { state: "applied", items: [], restorable: true } })))).toThrow(TransportSnapshotValidationError);
  });

  it("应用消息的绑定只在用户自己的输入上", () => {
    const configurationApplied = { toolCallId: "p1", title: "接入 GitHub MCP", applied: 2, failed: 0, needsLogin: 0 };
    expect(() => parseTransportState(transportState({ messages: [{ ...userMessage("1", 1), configurationApplied }] }))).not.toThrow();
    expect(() => parseTransportState(transportState({ messages: [{ ...agentMessage("1", 1), configurationApplied }] }))).toThrow(TransportSnapshotValidationError);
    expect(() => parseTransportState(transportState({ messages: [{ ...userMessage("1", 1), configurationApplied: { ...configurationApplied, failed: -1 } }] }))).toThrow(TransportSnapshotValidationError);
  });
});
