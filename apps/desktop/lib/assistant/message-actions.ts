import type { ThreadUserMessage } from "@assistant-ui/react";
import { create } from "zustand";

import { recoverComposerDraft, sessionDraftKey } from "@/lib/assistant/composer/composer-drafts";
import { editableDocumentAttachments } from "@/lib/assistant/composer/editable-user-document";
import { deleteQueuedSessionMessage, sendQueuedSessionMessageNow, withdrawSessionMessage } from "@/lib/assistant/session-commands";
import { toEditableUserMessageDraft } from "@/lib/assistant/transport-message-converter";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";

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

sessionRemoval.register("message-actions", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useMessageActions.getState().sessions, isGone);
  if (released.length) useMessageActions.setState({ sessions: kept as PendingMessages });
  return released;
});
