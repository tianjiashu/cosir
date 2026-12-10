import { useAuiState } from "@assistant-ui/react";

import { useThreadContext } from "@/components/conversation/thread/thread-context";
import { editMessageAgain } from "@/lib/assistant/message-actions";

/**
 * 当前用户消息的「再次编辑」：内容复制回本会话的输入框，原消息不动（规则与合并策略见 `editMessageAgain`）。只读线程
 * 没有这个会话的输入框，为 null。气泡上的按钮与右键菜单共用。只能在用户消息作用域里调用。
 */
export function useEditMessageAgain(): (() => void) | null {
  const { readonly, sessionId } = useThreadContext();
  const message = useAuiState((state) => state.message);
  if (readonly || message.role !== "user") return null;
  return () => void editMessageAgain(sessionId, message);
}
