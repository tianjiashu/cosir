import { useAuiState } from "@assistant-ui/react";

import { useThreadContext } from "@/components/conversation/thread/thread-context";
import { isWithdrawableRenderedUserMessage } from "@/lib/assistant/composer/action-policy";
import { runMessageAction, useMessageAction } from "@/lib/assistant/message-actions";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";

export type WithdrawMessage = { busy: boolean; run: () => Promise<void> };

/**
 * 当前用户消息的「撤回」：撤回这条消息开启的回合，把正文与附件放回输入框（编辑即撤回后改完再发）。只对 Session 已停下时
 * 界面上最新一条已并入的用户消息可用（规则见 `isWithdrawableRenderedUserMessage`），不可用时为 null；撤回不通知模型、
 * 不撤销已经做过的事。气泡上的按钮与右键菜单共用。只能在用户消息作用域里调用。
 */
export function useWithdrawMessage(): WithdrawMessage | null {
  const { readonly, sessionId } = useThreadContext();
  const message = useAuiState((state) => state.message);
  const available = useAuiState((state) => readonly !== true && isWithdrawableRenderedUserMessage(
    readRuntimeTransportState(state.thread.state), state.thread.messages, state.message.id));
  const busy = useMessageAction(sessionId, message.id) !== null;
  if (!available) return null;
  const run = async () => {
    if (message.role !== "user") return;
    await runMessageAction({ sessionId, message, action: "withdraw" });
  };
  return { busy, run };
}
