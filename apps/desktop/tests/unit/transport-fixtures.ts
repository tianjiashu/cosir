import { ToolCallIndex } from "@/lib/assistant/tools/tool-call-index";
import type {
  TerminalSessionEntry,
  TransportDeliverable,
  TransportActivity,
  TransportBackground,
  TransportLineage,
  TransportMessage,
  TransportMessagePart,
  TransportOutcome,
  TransportQueuedMessage,
  TransportRunLaunch,
  TransportRunStatus,
  TransportState,
  TransportTerminal,
  TransportTerminalRunStatus,
  TransportToolCallPart,
} from "@/lib/assistant/contract";
import type { TokenUsage } from "@/lib/model/token-usage";
import { composeMessage, composeState, type FixtureMessage, type FixturePart } from "../support/compose-reply.mjs";

const EMPTY_LAUNCH: TransportRunLaunch = { modelConfigId: null, reasoningEffort: null };

/** 构造器的覆盖项：组可以只给要改的字段，其余取空默认值。 */
export type TransportStateOverrides = Partial<Omit<TransportState, "lineage" | "terminal" | "background" | "messages">> & {
  /** 编排清单不用写，这里按当前活动统一补（`compose-reply.mjs`）。 */
  messages?: FixtureMessage[];
  lineage?: Partial<TransportLineage>;
  terminal?: Partial<TransportTerminal>;
  background?: Partial<TransportBackground>;
};

/** 单测共用的 Session 视角 snapshot 构造器：只填契约必填字段，调用方覆盖需要的部分。 */
export function transportState(overrides: TransportStateOverrides = {}): TransportState {
  const { lineage, terminal, background, ...rest } = overrides;
  const state: Omit<TransportState, "messages"> & { messages: FixtureMessage[] } = {
    title: "测试对话", messages: [], messageOffset: 0, queuedMessages: [], activity: null, contextUsage: null, outputs: [], ...rest,
    lineage: { startedSessions: [], ...lineage },
    terminal: { permissionMode: "request_approval", sessions: [], approvals: [], ...terminal },
    background: { tasks: [], foregroundWaits: [], ...background },
  };
  return composeState(state);
}

function textPart(text: string): TransportMessagePart {
  return { type: "text", text };
}

/** 工具调用 part 构造器：默认 running、不等用户，调用方覆盖需要的部分。 */
export function toolCallPart(toolCallId: string, toolName: string, overrides: Partial<TransportToolCallPart> = {}): TransportToolCallPart {
  return { type: "tool-call", toolCallId, toolName, status: "running", args: {}, awaitingUser: false, ...overrides };
}

/** 用户消息；第二个参数是它所在的回合（夹具里常与回复、活动的回合号一一对应）。 */
export function userMessage(id: string, turn: number, text = "hello"): TransportMessage {
  return { id, role: "user", parts: [textPart(text)], composition: null, turn, inherited: false, origin: null, clientMessageId: null, outcome: null };
}

/** 主人交代的工作：带来源的用户输入（委派方给子 Agent 的任务）。 */
export function assignmentMessage(id: string, turn: number, text = "请完成子会话", originSessionId = 9): TransportMessage {
  return { id, role: "user", parts: [textPart(text)], composition: null, turn, inherited: false, origin: { sessionId: originSessionId, name: "主会话", relation: "delegated" }, clientMessageId: null, outcome: null };
}

/** 回复里的来信（Agent 消息）。 */
export function agentMessagePart(id: string, text = "追加要求"): TransportMessagePart {
  return { type: "agent-message", id, text, source: { sessionId: 9, name: "主会话", report: null } };
}

/** 回复；第二个参数是它所在的回合。 */
export function assistantMessage(
  id: string,
  turn: number,
  parts: FixturePart[] = [textPart("answer")],
  outcome: TransportOutcome | null = null,
): TransportMessage {
  return composeMessage({ id, role: "assistant", parts, turn, inherited: false, origin: null, clientMessageId: null, outcome });
}

export function outcome(
  status: TransportTerminalRunStatus,
  overrides: Partial<TransportOutcome> = {},
): TransportOutcome {
  return { status, endReason: status === "completed" ? "end" : null, error: null, durationMs: 0, ...overrides };
}

/** 当前活动；第一个参数是它最后一个可见回合（当前回复所在的回合），可否恢复默认按状态。 */
export function activity(
  turn: number | null,
  status: TransportRunStatus,
  overrides: Partial<TransportActivity> = {},
): TransportActivity {
  return {modelActivity: null,
    status,
    turn,
    resumable: status === "cancelled" || status === "failed",
    endReason: null,
    error: null,
        launch: EMPTY_LAUNCH,
    startedAt: "2026-10-27T00:00:00.000Z",
    ...overrides,
  };
}

export function queuedMessage(id: string, text = "queued", delivery: TransportQueuedMessage["delivery"] = "next_run"): TransportQueuedMessage {
  return { id, role: "user", parts: [textPart(text)], delivery, clientMessageId: null, source: null, origin: null };
}

export function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
  return {
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    cache_hit_tokens: null,
    cache_write_tokens: null,
    cache_miss_tokens: null,
    reasoning_tokens: null,
    ...overrides,
  };
}

/** snapshot `terminal.sessions` 条目：默认是用户新建、运行中的 zsh 会话。 */
export function terminalSession(terminalSessionId: string, overrides: Partial<TerminalSessionEntry> = {}): TerminalSessionEntry {
  return {
    terminalSessionId,
    shellKind: "zsh",
    status: "running",
    endReason: null,
    exitCode: null,
    integration: "ready",
    commandRunning: false,
    prefillPending: false,
    createdAt: "2026-10-27T00:00:00.000Z",
    ...overrides,
  };
}

/** 与 frame store 相同的完整快照派生入口，供独立镜像/命令单测使用。 */
/** 后台结果 store 的输入：快照的 `background` 组加上它的工具调用索引（与 Assistant 会话写入时同形）。 */
export function indexedState(state: TransportState) {
  const index = new ToolCallIndex();
  index.replace(state.messages);
  return { ...state.background, toolCalls: index.snapshot };
}

/** 交付记录（wire 形状）：`key` 默认取绝对路径或网址，与后端的判等值同一来源。 */
export function deliveredFile(workspacePath: string | null, overrides: Partial<Extract<TransportDeliverable, { type: "file" }>> = {}): TransportDeliverable {
  const absolutePath = overrides.absolutePath ?? `/w/${workspacePath ?? "outside"}`;
  return { type: "file", key: absolutePath, caption: null, workspacePath, absolutePath, kind: "text", size: 2048, width: null, height: null, ...overrides };
}
export function deliveredDirectory(workspacePath: string | null, absolutePath = `/w/${workspacePath}`): TransportDeliverable {
  return { type: "directory", key: absolutePath, caption: null, workspacePath, absolutePath };
}
export function deliveredUrl(url: string, key = url): TransportDeliverable {
  return { type: "url", key, caption: null, url };
}
