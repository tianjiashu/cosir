import type { ReactNode } from "react";
import { ActionBarPrimitive, useAuiState } from "@assistant-ui/react";

import { TurnDiagnosticsActions } from "@/components/conversation-runtime/turn-diagnostics-actions";
import { CopyIconButton } from "@/components/ui/copy-icon-button";
import type { TransportActivity, TransportOutcome } from "@/lib/assistant/contract";
import type { ClipboardContent } from "@/lib/clipboard";

export type TurnFooterProps = {
  sessionId: number;
  messageId: string;
  turn: number;
  inherited: boolean;
  outcome: TransportOutcome | null;
  activity: TransportActivity | null;
  /** 有可复制的回复正文；没有时复制不可用。 */
  hasAnswer: boolean;
  /** 点击时取「复制回复」的内容（渲染后的富文本 + 纯文本，见 `turnAnswerClipboard`），右键菜单共用。 */
  copyAnswer: (() => ClipboardContent) | null;
  hasFinalReply: boolean;
  /** 线程提供的回复级操作，由它自己判断是否可用。 */
  action?: ReactNode;
};

/**
 * 回合脚注：复制回复 · 回复级操作 · 诊断，一行。复制不用 assistant-ui 的 `ActionBarPrimitive.Copy`（它拼接
 * 全部正文 part，会把中间叙述一起复制）。token 用量不在这里：它说的是整个会话的上下文，见侧栏「上下文」卡。
 *
 * 脚注是次要操作：最后一条回复常显，其余悬停或键盘聚焦
 * 这条消息（`data-reveal-scope`，规则见 globals.css）才出现，弹层打开期间保持可见。只改透明度、不卸载：assistant-ui 的 `autohide`
 * 隐藏时返回 null，悬停会让行高跳动，也会打破估高里按常驻计的 `ASSISTANT_CHROME`。
 */
export function TurnFooter({ sessionId, messageId, turn, inherited, outcome, activity, hasAnswer, copyAnswer, hasFinalReply, action }: TurnFooterProps) {
  const status = outcome?.status ?? activity?.status ?? null;
  const isLast = useAuiState((state) => state.message.isLast);

  return (
    <ActionBarPrimitive.Root
      data-slot="turn-footer"
      data-reveal={!isLast || undefined}
      className="flex items-center gap-1 transition-opacity"
    >
      {copyAnswer && <CopyIconButton
        label={hasFinalReply ? "复制回复" : "复制已生成内容"}
        size="sm"
        disabled={!hasAnswer}
        getText={copyAnswer}
        logEvent="turn_answer_copy_failed"
        logData={{ sessionId, messageId }}
      />}
      {action}
      <TurnDiagnosticsActions
        sessionId={sessionId}
        turn={turn}
        inherited={inherited}
        status={status}
        endReason={outcome?.endReason ?? null}
        errorCode={outcome?.error?.code ?? null}
      />
    </ActionBarPrimitive.Root>
  );
}
