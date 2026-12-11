import type { APIRequestContext } from "@playwright/test";

import type { TransportState } from "@/lib/assistant/contract";
import type { FixtureMessage, FixturePart } from "../support/compose-reply.mjs";
import { API_ORIGIN } from "./e2e-env";

/** 夹具里的快照：消息不写编排清单，模拟后端统一补（`compose-reply.mjs`）；文字标 `body: true` 表示最终正文。 */
export type FixtureState = Omit<TransportState, "messages"> & { messages: FixtureMessage[] };

/** E2E 共用的 Session 视角 snapshot 构造器，与 tests/e2e/test-server.mjs 的契约一致。 */
const LAUNCH = { modelConfigId: null, reasoningEffort: null };

/** 一个已完成回合的快照；第一个参数是回合号（回复 id 按它编码）。 */
export function completedState(
  turn: number,
  user: { id: string; parts: FixturePart[] },
  assistantParts: FixturePart[],
): FixtureState {
  // `durationMs` 只属于结局；activity 是固定字段的白名单，多一个键整份快照就无效。
  const activityOutcome = { status: "completed" as const, endReason: "end", error: null };
  const outcome = { ...activityOutcome, durationMs: 0 };
  return {
    title: "测试对话",
    messages: [
      { id: user.id, role: "user", parts: user.parts, turn, inherited: false, origin: null, clientMessageId: null, outcome: null },
      { id: `assistant-turn-${turn}`, role: "assistant", parts: assistantParts, turn, inherited: false, origin: null, clientMessageId: null, outcome },
    ],
    messageOffset: 0, activity: { modelActivity: null, turn, resumable: false, ...activityOutcome, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
    queuedMessages: [], contextUsage: null, outputs: [],
    lineage: { startedSessions: [] },
    terminal: { permissionMode: "request_approval", sessions: [], approvals: [] },
    background: { tasks: [], foregroundWaits: [] },
  };
}

/**
 * 种子 state 可省略模拟后端会补上的事实：排队消息、交付清单、上下文占用（没写时还没测到）与 `messageOffset`（按历史窗口裁剪），各组也可以只给
 * 要改的字段（终端会话、看板、前台等待始终由模拟后端注入，见 test-server.mjs 的 `wireState`）。
 */
type SeedState = Omit<FixtureState, "queuedMessages" | "contextUsage" | "outputs" | "messageOffset" | "lineage" | "terminal" | "background"> & {
  queuedMessages?: TransportState["queuedMessages"];
  contextUsage?: TransportState["contextUsage"];
  messageOffset?: number;
  lineage?: Partial<TransportState["lineage"]>;
  terminal?: Partial<Pick<TransportState["terminal"], "permissionMode" | "approvals">>;
};

/** 让模拟后端持有这份 state：attach 首帧与 `readState` 读到的是同一份事实。 */
export async function seedState(request: APIRequestContext, sessionId: number, state: SeedState): Promise<void> {
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId, state } });
}

/** 模拟后端此刻的 canonical state（attach 首帧会带的那份），供断言后端事实。 */
export async function readState(request: APIRequestContext, sessionId: number): Promise<TransportState> {
  return await (await request.get(`${API_ORIGIN}/__test__/state?sessionId=${sessionId}`)).json() as TransportState;
}
