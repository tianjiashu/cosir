import { describe, expect, it } from "vitest";

import type { TerminalApproval } from "@/lib/assistant/contract";
import { conversationPageStatus } from "@/lib/session-status/conversation-page-status";
import { sessionAttention } from "@/lib/session-status/session-attention";
import { activity, assistantMessage, toolCallPart, transportState, userMessage } from "./transport-fixtures";

const approval = (id: string): TerminalApproval => ({
  id, originSessionId: 1, originTitle: "", toolCallId: `call-${id}`, command: "rm -v a.png", shell: "zsh", cwd: "/w", intent: "删除截图", escalation: "in_sandbox",
});

// 目的：会话页箭头与侧栏说同一类提醒，且只从本页 snapshot 读；潜在缺陷：箭头漏报等你的卡片、把历史里的等待算进来，或落定已看过仍提醒。
describe("conversationPageStatus", () => {
  it("页面上的终端批准与最后一条回复里等你决定的调用分别计数，待审批优先", () => {
    const state = transportState({
      activity: activity(2, "suspended"),
      messages: [userMessage("u2", 2), assistantMessage("assistant-turn-2", 2, [toolCallPart("q", "ask_user", { status: "pending", awaitingUser: true })])],
      terminal: { approvals: [approval("a"), approval("b")] },
    });
    const status = conversationPageStatus(state, false);
    expect(status).toEqual({ executionStatus: "suspended", awaitingApprovals: 2, awaitingDecisions: 1, unread: false });
    expect(sessionAttention(status)).toBe("approval");
  });

  it("只看最后一条回复：更早回复里残留的等待标记不算，回复后面跟着插话也找得到它", () => {
    const state = transportState({
      activity: activity(2, "suspended"),
      messages: [
        assistantMessage("assistant-turn-1", 1, [toolCallPart("old", "ask_user", { status: "pending", awaitingUser: true })]),
        assistantMessage("assistant-turn-2", 2, [toolCallPart("q", "ask_user", { status: "pending", awaitingUser: true })]),
        userMessage("u3", 3),
      ],
    });
    expect(conversationPageStatus(state, false).awaitingDecisions).toBe(1);
    expect(sessionAttention(conversationPageStatus(state, false))).toBe("answer");
  });

  it("运行中是进行中；落定后只有页面记下「没看过」才按结局提醒", () => {
    expect(sessionAttention(conversationPageStatus(transportState({ activity: activity(1, "running") }), false))).toBe("working");
    expect(sessionAttention(conversationPageStatus(transportState({ activity: activity(1, "completed") }), true))).toBe("unread");
    expect(sessionAttention(conversationPageStatus(transportState({ activity: activity(1, "failed") }), true))).toBe("failed");
    expect(sessionAttention(conversationPageStatus(transportState({ activity: activity(1, "completed") }), false))).toBeNull();
    expect(sessionAttention(conversationPageStatus(transportState(), false))).toBeNull();
  });
});
