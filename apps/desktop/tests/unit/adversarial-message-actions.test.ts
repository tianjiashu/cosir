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

import { bindComposerDraft, readComposerDraft, saveComposerDraft, sessionDraftKey } from "@/lib/assistant/composer/composer-drafts";
import { applyEditDraftToComposer, editableDraftAttachments, type EditDraftComposerTarget } from "@/lib/assistant/composer/edit-composer-draft";
import type { TransportMessage } from "@/lib/assistant/contract";
import { runMessageAction, useMessageActions } from "@/lib/assistant/message-actions";
import { toThreadMessageWithRenderContext, type TransportMessageRenderContext } from "@/lib/assistant/transport-message-converter";
import { sessionRemoval } from "@/lib/removal/removal-registry";
import { outcome } from "./transport-fixtures";

const sessionId = 99271;
const messageId = "adversarial-m1";
const context: TransportMessageRenderContext = { turn: 1, inherited: false, source: null, origin: null, outcome: outcome("completed"), activity: null };

function message() {
  const canonical: TransportMessage = {
    id: messageId, role: "user", composition: null, turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null,
    parts: [{ type: "text", text: "recover me", status: "completed" },
      { type: "image", image: `cosir-attachment://${"a".repeat(64)}` }],
  };
  const thread = toThreadMessageWithRenderContext(canonical, context);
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
  sessionRemoval.removed([sessionId]);
  commands.withdraw.mockReset();
  commands.delete.mockReset();
  commands.sendNow.mockReset();
});

describe("message action adversarial scheduling", () => {
  it("deletion during bound attachment recovery clears the draft and pending action without a late rewrite", async () => {
    const attachment = deferred();
    const added: string[] = [];
    let text = "new input";
    const composer: EditDraftComposerTarget = {
      getState: () => ({ text, attachments: added.map(id => ({ id })) }),
      setText: value => { text = value; },
      addAttachment: item => { added.push(item.id ?? "missing"); return attachment.promise; },
      attachment: () => ({ remove: () => {} }),
    };
    const key = sessionDraftKey(sessionId);
    const unbind = bindComposerDraft(key, recovered => {
      const result = applyEditDraftToComposer({ composer, text: recovered.text,
        attachments: editableDraftAttachments(recovered.attachments), mode: "prepend", isStillCurrent: () => true });
      const state = composer.getState();
      saveComposerDraft(key, { text: state.text, attachments: [] });
      return result;
    });
    try {
      commands.delete.mockResolvedValue();
      const action = runMessageAction({ sessionId, message: message(), action: "edit" });
      await vi.waitFor(() => expect(added).toHaveLength(1));
      expect(text).toBe("recover me\n\nnew input");
      expect(readComposerDraft(key)?.text).toBe(text);
      await runMessageAction({ sessionId, message: message(), action: "delete" });
      expect(commands.delete).toHaveBeenCalledOnce();

      sessionRemoval.removed([sessionId]);
      expect(readComposerDraft(key)).toBeUndefined();
      attachment.resolve();
      await action;
      expect(readComposerDraft(key)).toBeUndefined();
      expect(useMessageActions.getState().sessions[sessionId]).toBeUndefined();
      expect(added).toHaveLength(1);
    } finally {
      unbind();
    }
  });

  it("a rejected command releases its slot so the same message can be retried", async () => {
    const first = deferred();
    commands.withdraw.mockReturnValueOnce(first.promise).mockResolvedValueOnce();
    const pending = runMessageAction({ sessionId, message: message(), action: "withdraw" });
    expect(useMessageActions.getState().sessions[sessionId]?.[messageId]?.action).toBe("withdraw");
    first.reject(new Error("409"));
    await pending;
    expect(useMessageActions.getState().sessions[sessionId]).toBeUndefined();
    await runMessageAction({ sessionId, message: message(), action: "withdraw" });
    expect(commands.withdraw).toHaveBeenCalledTimes(2);
    expect(readComposerDraft(sessionDraftKey(sessionId))?.text).toBe("recover me");
  });
});
