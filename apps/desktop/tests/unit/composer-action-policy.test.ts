import { describe, expect, it } from "vitest";

import {
  deriveComposerAction,
  isWithdrawableLatestUserMessage,
  isWithdrawableRenderedUserMessage,
  messageDelivery,
  queueBarMessageIdsKey,
} from "@/lib/assistant/composer/action-policy";
import { activity, agentMessagePart, assignmentMessage, assistantMessage, queuedMessage, transportState, userMessage } from "./transport-fixtures";

describe("conversation actions", () => {
  it("只在 Session 已停下时允许撤回最新一条已并入的用户消息，只看活动是否已落定", () => {
    const snapshot = transportState({
      messages: [userMessage("u1", 1), assistantMessage("assistant-u1", 1), userMessage("u2", 2)],
      activity: activity(2, "completed"),
    });
    expect(isWithdrawableLatestUserMessage(snapshot, "u1")).toBe(false);
    expect(isWithdrawableLatestUserMessage(snapshot, "u2")).toBe(true);
    for (const status of ["running", "suspended"] as const) {
      expect(isWithdrawableLatestUserMessage({ ...snapshot, activity: activity(2, status) }, "u2")).toBe(false);
    }
    expect(isWithdrawableLatestUserMessage({ ...snapshot, activity: null }, "u2")).toBe(false);
  });

  it("最新一条是来信或主人交代的工作时没有可撤回的消息，也不能越过它撤回更早的用户消息", () => {
    const report = transportState({
      messages: [userMessage("u1", 1), assistantMessage("assistant-u1", 1), assistantMessage("assistant-turn-2", 2, [agentMessagePart("a2")])],
      activity: activity(2, "completed"),
    });
    expect(isWithdrawableLatestUserMessage(report, "u1")).toBe(false);
    const assignment = transportState({
      messages: [userMessage("u1", 1), assistantMessage("assistant-u1", 1), assignmentMessage("a2", 2)],
      activity: activity(2, "completed"),
    });
    expect(isWithdrawableLatestUserMessage(assignment, "a2")).toBe(false);
    expect(isWithdrawableLatestUserMessage(assignment, "u1")).toBe(false);
  });

  it("途中来信之后用户消息不可撤回：后端把它算作最新输入", () => {
    const snapshot = transportState({
      messages: [userMessage("u1", 1), assistantMessage("assistant-u1", 1, [agentMessagePart("a2")])],
      activity: activity(1, "completed"),
    });
    expect(isWithdrawableLatestUserMessage(snapshot, "u1")).toBe(false);
    const inherited = transportState({
      messages: [userMessage("u1", 1), assistantMessage("assistant-u1", 1, [agentMessagePart("a2")])],
      activity: activity(1, "completed"),
    });
    inherited.messages[1] = { ...inherited.messages[1], inherited: true, origin: null, clientMessageId: null };
    expect(isWithdrawableLatestUserMessage(inherited, "u1")).toBe(true);
  });

  it("keeps the composer button states deterministic", () => {
    expect(deriveComposerAction({ isRunning: true, isDraftEmpty: true, canResume: true })).toBe("stop");
    expect(deriveComposerAction({ isRunning: true, isDraftEmpty: true, canResume: true, isCancelling: true })).toBe("cancelling");
    expect(deriveComposerAction({ isRunning: false, isDraftEmpty: true, canResume: true })).toBe("resume");
    expect(deriveComposerAction({ isRunning: false, isDraftEmpty: false, canResume: true })).toBe("send");
    expect(deriveComposerAction({ isRunning: false, isDraftEmpty: true, canResume: false })).toBe("send");
  });
});

it("queued messages are not withdrawable and do not block withdrawing the latest consumed message", () => {
  const snapshot = transportState({
    messages: [userMessage("consumed", 1)],
    activity: activity(1, "cancelled"),
    queuedMessages: [queuedMessage("q1", "a", "next_run"), queuedMessage("q2", "b", "immediate")],
  });
  expect(isWithdrawableLatestUserMessage(snapshot, "consumed")).toBe(true);
  expect(isWithdrawableLatestUserMessage(snapshot, "q2")).toBe(false);
});

it("界面上的撤回：snapshot 允许且仍是最新一条已渲染的用户消息；乐观渲染的新消息挡住旧的，排队与插话不挡", () => {
  const snapshot = transportState({
    messages: [userMessage("u1", 1), assistantMessage("assistant-u1", 1)],
    activity: activity(1, "completed"),
  });
  const rendered = (id: string, custom: Record<string, unknown> = {}, role = "user") => ({ id, role, metadata: { custom } });
  const settled = [rendered("u1"), rendered("assistant-u1", {}, "assistant")];
  expect(isWithdrawableRenderedUserMessage(snapshot, settled, "u1")).toBe(true);
  expect(isWithdrawableRenderedUserMessage(snapshot, [...settled, rendered("optimistic", { pending: true })], "u1")).toBe(false);
  expect(isWithdrawableRenderedUserMessage(snapshot, [
    ...settled,
    rendered("q1", { delivery: "next_run" }),
    rendered("i1", { delivery: "immediate" }),
  ], "u1")).toBe(true);
  expect(isWithdrawableRenderedUserMessage({ ...snapshot, activity: activity(1, "running") }, settled, "u1")).toBe(false);
});

it("还没并入的消息按去向分流：排队的进排队条（含正在提交的），插话与已并入的留在对话流", () => {
  const message = (id: string, custom: Record<string, unknown>) => ({ id, role: "user", metadata: { custom } });
  expect(messageDelivery({ delivery: "next_run" })).toBe("next_run");
  expect(messageDelivery({ delivery: "immediate" })).toBe("immediate");
  expect(messageDelivery({ source: null })).toBeNull();
  expect(messageDelivery(undefined)).toBeNull();
  expect(queueBarMessageIdsKey([
    message("done", { source: null }),
    message("interject", { delivery: "immediate", origin: null, clientMessageId: null }),
    message("q1", { delivery: "next_run", origin: null, clientMessageId: null }),
    message("pending-q", { pending: true, delivery: "next_run", origin: null, clientMessageId: null }),
    message("pending", { pending: true }),
  ])).toBe("q1|pending-q");
});
