import { afterEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({
  withdraw: vi.fn<() => Promise<void>>(),
  delete: vi.fn<() => Promise<void>>(),
  sendNow: vi.fn<() => Promise<void>>(),
}));
vi.mock("@/lib/assistant/session-commands", () => ({
  withdrawSessionMessage: commands.withdraw,
  deleteQueuedSessionMessage: commands.delete,
  sendQueuedSessionMessageNow: commands.sendNow,
}));
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn() } }));

import { readComposerDraft, sessionDraftKey } from "@/lib/assistant/composer/composer-drafts";
import type { TransportMessage } from "@/lib/assistant/contract";
import { runMessageAction, useMessageActions } from "@/lib/assistant/message-actions";
import { toThreadMessageWithRenderContext as toThreadMessage, type TransportMessageRenderContext } from "@/lib/assistant/transport-message-converter";
import { sessionRemoval } from "@/lib/removal/removal-registry";
import { outcome } from "./transport-fixtures";

const context: TransportMessageRenderContext = { turn: 1, inherited: false, source: null, origin: null, outcome: outcome("completed"), activity: null };
const imageLocator = `cosir-attachment://${"a".repeat(64)}`;
const sessionId = 99201;
const messageId = "m1";
function message() {
  const canonical: TransportMessage = {
    id: messageId, role: "user", composition: null, turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null,
    parts: [
      { type: "text", text: '<file path="/tmp/m1.md" />看 ', status: "completed" },
      { type: "image", image: imageLocator },
      { type: "text", text: '和 <ref path="src/a.py" lines="1-2" />', status: "completed" },
    ],
  };
  const thread = toThreadMessage(canonical, context);
  if (thread.role !== "user") throw new Error("expected user message");
  return thread;
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => {
  sessionRemoval.removed([sessionId, sessionId + 1]);
  vi.clearAllMocks();
});

describe("message actions", () => {
  it.each(["withdraw", "edit"] as const)("%s 成功后恢复正文胶囊与图片", async (action) => {
    commands.withdraw.mockResolvedValue();
    commands.delete.mockResolvedValue();
    await runMessageAction({ sessionId, message: message(), action });
    expect(action === "withdraw" ? commands.withdraw : commands.delete).toHaveBeenCalledOnce();
    const draft = readComposerDraft(sessionDraftKey(sessionId));
    expect(draft?.text).toBe('<file path="/tmp/m1.md" />看 和 <ref path="src/a.py" lines="1-2" />');
    expect(draft?.attachments.map((attachment) => attachment.id)).toEqual([imageLocator]);
  });

  it("同消息的多个调用者同步重入只提交一次", async () => {
    const request = deferred();
    commands.delete.mockReturnValue(request.promise);
    const thread = message();
    const first = runMessageAction({ sessionId, message: thread, action: "edit" });
    expect(useMessageActions.getState().sessions[sessionId]?.[messageId]?.action).toBe("edit");
    await runMessageAction({ sessionId, message: thread, action: "delete" });
    await runMessageAction({ sessionId, message: thread, action: "edit" });
    expect(commands.delete).toHaveBeenCalledOnce();
    expect(commands.sendNow).not.toHaveBeenCalled();
    request.resolve();
    await first;
    expect(useMessageActions.getState().sessions[sessionId]).toBeUndefined();
  });

  it("没有绑定输入框时仍持有占用，请求返回后只恢复原会话草稿", async () => {
    const request = deferred();
    commands.withdraw.mockReturnValue(request.promise);
    const first = runMessageAction({ sessionId, message: message(), action: "withdraw" });
    expect(useMessageActions.getState().sessions[sessionId]?.[messageId]?.action).toBe("withdraw");
    request.resolve();
    await first;
    expect(readComposerDraft(sessionDraftKey(sessionId))?.text).toContain("看 和");
    expect(readComposerDraft(sessionDraftKey(sessionId + 1))).toBeUndefined();
  });

  it("会话删除后迟到的成功不恢复草稿，也不清掉别的会话", async () => {
    const request = deferred();
    commands.delete.mockReturnValue(request.promise);
    const first = runMessageAction({ sessionId, message: message(), action: "edit" });
    commands.sendNow.mockReturnValue(new Promise<void>(() => {}));
    void runMessageAction({ sessionId: sessionId + 1, message: message(), action: "send_now" });
    sessionRemoval.removed([sessionId]);
    request.resolve();
    await first;
    expect(readComposerDraft(sessionDraftKey(sessionId))).toBeUndefined();
    expect(useMessageActions.getState().sessions[sessionId]).toBeUndefined();
    expect(useMessageActions.getState().sessions[sessionId + 1]?.[messageId]?.action).toBe("send_now");
  });

  it("后端拒绝时不改草稿，立即发送和删除均走对应命令", async () => {
    commands.withdraw.mockRejectedValue(new Error("409"));
    await runMessageAction({ sessionId, message: message(), action: "withdraw" });
    expect(readComposerDraft(sessionDraftKey(sessionId))).toBeUndefined();
    commands.sendNow.mockResolvedValue();
    commands.delete.mockResolvedValue();
    await runMessageAction({ sessionId, message: message(), action: "send_now" });
    await runMessageAction({ sessionId, message: message(), action: "delete" });
    expect(commands.sendNow).toHaveBeenCalledOnce();
    expect(commands.delete).toHaveBeenCalledOnce();
  });
});
