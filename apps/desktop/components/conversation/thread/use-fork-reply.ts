import { useAuiState } from "@assistant-ui/react";

import { useThreadContext } from "@/components/conversation/thread/thread-context";
import { isActiveRunStatus, type TransportActivity } from "@/lib/assistant/contract";
import { FORK_BLOCKER_TEXT, useForkBlocker } from "@/lib/session-fork/fork-readiness";

/** 「从这里分叉」的说明：可用时讲后果（开新会话、当前会话不变），不可用时讲原因。 */
export const FORK_REPLY_HINT = "开一个新会话，当前会话保持不变";

export type ForkReply = {
  /** 现在能分叉：没被挡住，也没有别的分叉正在进行。 */
  available: boolean;
  /** 被挡住时的原因（规则见 `fork-readiness`），用于置灰说明；没被挡住为 null。 */
  blockedReason: string | null;
  /** 这条回复正在分叉。 */
  forking: boolean;
  /** 不可用（被挡住或已有分叉在进行）时什么都不做。 */
  run: () => void;
};

/**
 * 当前助手消息的「从这里分叉」：回复脚注的按钮与右键菜单共用这一份判断。只读线程或线程没有分叉入口时为 null
 * （根本不提供，不是暂时不可用）；这一回合还没了结时入口不隐藏、置灰并说明原因。只能在助手消息作用域里调用。
 */
export function useForkReply(): ForkReply | null {
  const { readonly, onForkMessage, forkingMessageId, sessionId } = useThreadContext();
  const id = useAuiState((state) => state.message.id);
  const turn = useAuiState((state) => state.message.metadata.custom?.turn as number);
  const inProgress = useAuiState((state) => isActiveRunStatus((state.message.metadata.custom?.activity as TransportActivity | null | undefined)?.status));
  const blocker = useForkBlocker(sessionId, turn, inProgress);
  if (readonly || !onForkMessage) return null;
  const available = blocker === null && forkingMessageId == null;
  return {
    available,
    blockedReason: blocker === null ? null : FORK_BLOCKER_TEXT[blocker],
    forking: forkingMessageId === id,
    run: () => { if (available) onForkMessage(id); },
  };
}
