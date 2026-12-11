import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({
  withdraw: vi.fn<() => Promise<void>>(),
  delete: vi.fn<() => Promise<void>>(),
  sendNow: vi.fn<() => Promise<void>>(),
}));
const notify = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }));
vi.mock("@/lib/assistant/session-commands", () => ({
  withdrawSessionMessage: commands.withdraw,
  deleteQueuedSessionMessage: commands.delete,
  sendQueuedSessionMessageNow: commands.sendNow,
}));
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/notify", () => ({ notify }));

import { bindComposerDraft, readComposerDraft, saveComposerDraft, sessionDraftKey } from "@/lib/assistant/composer/composer-drafts";
import type { TransportMessage } from "@/lib/assistant/contract";
import { editMessageAgain, favoritePromptText, saveMessageAsFavoritePrompt } from "@/lib/assistant/message-actions";
import { toThreadMessageWithRenderContext as toThreadMessage, type TransportMessageRenderContext } from "@/lib/assistant/transport-message-converter";
import { useFavoritePromptsStore } from "@/lib/favorite-prompts-store";
import { sessionRemoval } from "@/lib/removal/removal-registry";
import { outcome } from "./transport-fixtures";

const context: TransportMessageRenderContext = { turn: 1, inherited: false, source: null, origin: null, outcome: outcome("completed"), activity: null };
const imageLocator = `cosir-attachment://${"b".repeat(64)}`;
const sessionId = 99301;

function message(parts: TransportMessage["parts"], id = "m1") {
  const canonical: TransportMessage = { id, role: "user", composition: null, turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts };
  const thread = toThreadMessage(canonical, context);
  if (thread.role !== "user") throw new Error("expected user message");
  return thread;
}

const mixed = () => message([
  { type: "text", text: '请看 <file path="/tmp/notes.md" /> 的第二节', status: "completed" },
  { type: "image", image: imageLocator },
  { type: "text", text: '\n再对照 <ref path="src/a.py" lines="1-2" />', status: "completed" },
]);

beforeEach(() => {
  useFavoritePromptsStore.setState({ prompts: [] });
});
afterEach(() => {
  sessionRemoval.removed([sessionId]);
  vi.clearAllMocks();
});

describe("再次编辑", () => {
  it("不发任何消息命令，正文胶囊与图片放回草稿", async () => {
    await editMessageAgain(sessionId, mixed());
    expect(commands.withdraw).not.toHaveBeenCalled();
    expect(commands.delete).not.toHaveBeenCalled();
    const draft = readComposerDraft(sessionDraftKey(sessionId));
    expect(draft?.text).toBe('请看 <file path="/tmp/notes.md" /> 的第二节\n再对照 <ref path="src/a.py" lines="1-2" />');
    expect(draft?.attachments.map((attachment) => attachment.id)).toEqual([imageLocator]);
  });

  it("已有草稿时放回的内容排在前面，草稿保留，同一张图不重复", async () => {
    saveComposerDraft(sessionDraftKey(sessionId), { text: "我正在写的", attachments: [] });
    await editMessageAgain(sessionId, mixed());
    await editMessageAgain(sessionId, mixed());
    const draft = readComposerDraft(sessionDraftKey(sessionId));
    expect(draft?.text.endsWith("我正在写的")).toBe(true);
    expect(draft?.text.startsWith("请看")).toBe(true);
    expect(draft?.attachments).toHaveLength(1);
  });

  it("输入框在场时交给它的绑定（与撤回同一条恢复），写入失败给出提示", async () => {
    const recover = vi.fn().mockResolvedValue({ expectedCount: 1, addedCount: 0, removedCount: 0, superseded: false, error: new Error("boom") });
    const unbind = bindComposerDraft(sessionDraftKey(sessionId), recover);
    try {
      await editMessageAgain(sessionId, mixed());
    } finally {
      unbind();
    }
    expect(recover).toHaveBeenCalledOnce();
    expect(recover.mock.calls[0][0].attachments.map((attachment: { id: string }) => attachment.id)).toEqual([imageLocator]);
    expect(notify.error).toHaveBeenCalledOnce();
  });
});

describe("存为常用提示词", () => {
  it("只存文字：胶囊与图片不进提示词，名称取第一行", () => {
    const value = mixed();
    expect(favoritePromptText(value)).toBe("请看 的第二节\n再对照");
    saveMessageAsFavoritePrompt(value);
    const [prompt] = useFavoritePromptsStore.getState().prompts;
    expect(prompt).toMatchObject({ title: "请看 的第二节", content: "请看 的第二节\n再对照" });
    expect(notify.success).toHaveBeenCalledOnce();
  });

  it("同样正文已存在时提示、不重复存", () => {
    saveMessageAsFavoritePrompt(mixed());
    saveMessageAsFavoritePrompt(message([{ type: "text", text: '  请看 <file path="/tmp/other.md" /> 的第二节\n再对照  ', status: "completed" }], "m2"));
    expect(useFavoritePromptsStore.getState().prompts).toHaveLength(1);
    expect(notify.info).toHaveBeenCalledWith("常用提示词里已有这条");
  });

  it("没有文字（只有胶囊或图片）时不存", () => {
    const capsulesOnly = message([{ type: "text", text: '<ref path="src/a.py" />', status: "completed" }, { type: "image", image: imageLocator }]);
    expect(favoritePromptText(capsulesOnly)).toBe("");
    saveMessageAsFavoritePrompt(capsulesOnly);
    expect(useFavoritePromptsStore.getState().prompts).toHaveLength(0);
  });

  it("长的第一行截断成名称", () => {
    saveMessageAsFavoritePrompt(message([{ type: "text", text: "一".repeat(40), status: "completed" }]));
    expect(useFavoritePromptsStore.getState().prompts[0].title).toBe(`${"一".repeat(24)}…`);
  });
});
