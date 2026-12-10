import type { ThreadUserMessage } from "@assistant-ui/react";
import { create } from "zustand";

import { parseCapsules } from "@/lib/assistant/capsules";
import { recoverComposerDraft, sessionDraftKey } from "@/lib/assistant/composer/composer-drafts";
import { focusSessionComposer } from "@/lib/assistant/composer/composer-prefill";
import { editableDocumentAttachments } from "@/lib/assistant/composer/editable-user-document";
import { deleteQueuedSessionMessage, sendQueuedSessionMessageNow, withdrawSessionMessage } from "@/lib/assistant/session-commands";
import { toEditableUserMessageDraft } from "@/lib/assistant/transport-message-converter";
import { useFavoritePromptsStore } from "@/lib/favorite-prompts-store";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";
import { codePointPrefix } from "@/electron/shared/code-point-prefix";

export type MessageAction = "withdraw" | "send_now" | "edit" | "delete";
type Pending = { action: MessageAction };
type PendingMessages = Record<number, Record<string, Pending>>;

/** 非幂等消息命令的进程内占用。按消息而非组件定位，卸载和切会话都不会放开请求。 */
export const useMessageActions = create<{ sessions: PendingMessages }>(() => ({ sessions: {} }));

export function useMessageAction(sessionId: number, messageId: string): MessageAction | null {
  return useMessageActions((state) => state.sessions[sessionId]?.[messageId]?.action ?? null);
}

const FAILURE: Record<MessageAction, string> = {
  withdraw: "撤回失败", send_now: "立即发送失败", edit: "编辑失败", delete: "删除失败",
};

/**
 * 同步占用覆盖同一事件轮中的重复点击，也覆盖撤回按钮、右键菜单和排队消息的两个呈现入口。
 * 后端拒绝时不改草稿；删除已提交后即使原消息行卸载，仍继续恢复。Session 删除则释放占用，迟到结果失效。
 */
export async function runMessageAction(options: {
  sessionId: number;
  message: ThreadUserMessage;
  action: MessageAction;
  delivery?: string;
}): Promise<void> {
  const { sessionId, message, action, delivery } = options;
  const messageId = message.id;
  if (useMessageActions.getState().sessions[sessionId]?.[messageId]) return;
  // 转换发生在占用前：若输入本身不符合消息契约，异常不能留下永不释放的槽位。
  const draft = action === "withdraw" || action === "edit" ? toEditableUserMessageDraft(message) : null;
  const pending: Pending = { action };
  useMessageActions.setState((state) => ({
    sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], [messageId]: pending } },
  }));

  // 删除或撤回成功后原气泡会消失，正文和附件须在发请求前提取。
  const current = () => useMessageActions.getState().sessions[sessionId]?.[messageId] === pending;
  try {
    if (action === "withdraw") await withdrawSessionMessage(sessionId, messageId);
    else if (action === "send_now") await sendQueuedSessionMessageNow(sessionId, messageId);
    else await deleteQueuedSessionMessage(sessionId, messageId);

    if (draft && current()) {
      const result = await recoverComposerDraft(sessionDraftKey(sessionId), {
        text: draft.text,
        attachments: editableDocumentAttachments(draft.document),
      });
      if (result?.error && current()) void frontendLog("ERROR", "message_composer_restore_failed", "消息放回输入框时附件恢复失败", {
        data: { sessionId, messageId, addedCount: result.addedCount, expectedCount: result.expectedCount }, error: result.error,
      });
    }
    if (current()) void frontendLog("INFO", action === "withdraw" ? "message_withdrawn" : "queued_message_command_accepted", "消息命令已受理", {
      data: { sessionId, messageId, action, delivery },
    });
  } catch (error) {
    if (current()) {
      notify.error(FAILURE[action], { error, fallback: action === "withdraw" ? "这条消息可能已不是最新一条，请以对话内容为准" : "这条消息可能已开始处理，请以对话内容为准" });
      void frontendLog("WARNING", action === "withdraw" ? "message_withdraw_failed" : "queued_message_command_failed", "消息命令失败", {
        data: { sessionId, messageId, action, delivery }, error,
      });
    }
  } finally {
    useMessageActions.setState((state) => {
      if (state.sessions[sessionId]?.[messageId] !== pending) return state;
      const bucket = { ...state.sessions[sessionId] };
      delete bucket[messageId];
      const sessions = { ...state.sessions };
      if (Object.keys(bucket).length) sessions[sessionId] = bucket;
      else delete sessions[sessionId];
      return { sessions };
    });
  }
}

/**
 * 「再次编辑」：把一条已发送的用户消息复制回输入框（正文连同胶囊、图片附件），不撤回原消息、不发后端命令，所以不占用
 * 上面的消息槽位，也不受「只能撤回最新一条」的限制。
 *
 * 与撤回走同一条恢复（`recoverComposerDraft`）：输入框在场就同步写入，不在场（切走了）就并进它的草稿。输入框已有草稿时
 * 按恢复的合并规则把放回的内容排在已有内容之前、图片按 id 去重：用户正在写的东西不被覆盖也不被打散，要舍弃哪一段由
 * 用户自己删——替换会丢草稿，追加在后又会把引文块（摘录）与正文拆到两处，恢复规则已把这两种情形处理好。
 */
export async function editMessageAgain(sessionId: number, message: ThreadUserMessage): Promise<void> {
  try {
    const draft = toEditableUserMessageDraft(message);
    const result = await recoverComposerDraft(sessionDraftKey(sessionId), {
      text: draft.text,
      attachments: editableDocumentAttachments(draft.document),
    });
    if (result?.error) {
      notify.error("部分图片没能放回输入框", { error: result.error });
      void frontendLog("ERROR", "message_edit_again_restore_failed", "再次编辑时图片放回输入框失败", {
        data: { sessionId, messageId: message.id, addedCount: result.addedCount, expectedCount: result.expectedCount }, error: result.error,
      });
      return;
    }
    focusSessionComposer();
    void frontendLog("INFO", "message_edit_again", "已发送消息复制回输入框", {
      data: { sessionId, messageId: message.id, images: draft.attachments.length, here: result !== null },
    });
  } catch (error) {
    notify.error("再次编辑失败", { error });
    void frontendLog("WARNING", "message_edit_again_failed", "已发送消息复制回输入框失败", { data: { sessionId, messageId: message.id }, error });
  }
}

/**
 * 一条用户消息作为常用提示词时的正文：只要用户写的文字。胶囊（文件、引用、Skill、摘录）指向的是这一次的对象，
 * 提示词插入输入框时按纯文字插入，留下标签只会变成一串字面量；图片不进提示词库。没有文字时为空串。
 */
export function favoritePromptText(message: ThreadUserMessage): string {
  const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  let result = "";
  let afterCapsule = false;
  for (const segment of parseCapsules(text)) {
    if (segment.type !== "text") {
      afterCapsule = true;
      continue;
    }
    // 拿掉胶囊后两侧的空格会并成两个（「看 <file/> 的」→「看  的」），只留一个；其余空白（缩进、换行）原样。
    result += afterCapsule && /[ \t]$/.test(result) ? segment.text.replace(/^[ \t]+/, "") : segment.text;
    afterCapsule = false;
  }
  return result.trim();
}

/** 提示词名称：正文第一行，过长截断。 */
const FAVORITE_TITLE_LIMIT = 24;

/**
 * 「存为常用提示词」：只存文字（`favoritePromptText`），名称取第一行；同样正文已在库里时提示、不重复存。提示词库是
 * 本机偏好，日志不记正文。
 */
export function saveMessageAsFavoritePrompt(message: ThreadUserMessage): void {
  const content = favoritePromptText(message);
  if (!content) return;
  const firstLine = content.split("\n").find((line) => line.trim())!.trim();
  const title = firstLine.length > FAVORITE_TITLE_LIMIT ? `${codePointPrefix(firstLine, FAVORITE_TITLE_LIMIT)}…` : firstLine;
  const added = useFavoritePromptsStore.getState().addIfAbsent({ title, content });
  if (added) notify.success("已存为常用提示词", { description: "在输入框「+」菜单的常用提示词里使用" });
  else notify.info("常用提示词里已有这条");
  void frontendLog("INFO", "message_saved_as_favorite_prompt", "用户消息存为常用提示词", {
    data: { messageId: message.id, added, length: content.length },
  });
}

sessionRemoval.register("message-actions", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useMessageActions.getState().sessions, isGone);
  if (released.length) useMessageActions.setState({ sessions: kept as PendingMessages });
  return released;
});
