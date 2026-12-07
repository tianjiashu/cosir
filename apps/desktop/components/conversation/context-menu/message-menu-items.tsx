import { useAui, useAuiState } from "@assistant-ui/react";

import { turnAnswerClipboard } from "@/components/conversation/turn/turn-answer-clipboard";
import { useWithdrawMessage } from "@/components/conversation/thread/use-withdraw-message";
import { turnAnswerMarkdown, type TurnLayout } from "@/lib/assistant/turn/turn-layout";
import { copyText } from "@/lib/clipboard";
import { MenuItem, useMenuHit } from "./message-context-menu";

/**
 * 助手回复的消息层：「复制回复」（渲染后的富文本 + 纯文本，与脚注的复制按钮同一份）与「复制为 Markdown」（源文）。
 * 回复正文为空（还没生成）时两项置灰。
 */
export function AssistantMessageMenuItems() {
  const { root } = useMenuHit();
  const layout = useAuiState((state) => state.message.metadata.custom.turnLayout as TurnLayout);
  const messageId = useAuiState((state) => state.message.id);
  const markdown = turnAnswerMarkdown(layout);
  const empty = markdown.trim() === "";
  const logData = { messageId };
  return (
    <>
      <MenuItem disabled={empty} onSelect={() => {
        const turn = root.querySelector('[data-slot="turn"]') ?? root;
        void copyText(turnAnswerClipboard(turn, layout), { success: "已复制回复", logEvent: "turn_answer_copy_failed", logData });
      }}>复制回复</MenuItem>
      <MenuItem disabled={empty} onSelect={() => {
        void copyText(markdown, { success: "已复制为 Markdown", logEvent: "turn_answer_markdown_copy_failed", logData });
      }}>复制为 Markdown</MenuItem>
    </>
  );
}

/**
 * 用户消息的消息层：「复制」与气泡下的复制按钮同一份文字（assistant-ui 的消息复制文本，胶囊保留标签，粘回输入框会还原成
 * 胶囊）；能撤回时加「撤回并放回输入框」（规则见 `useWithdrawMessage`）。
 */
export function UserMessageMenuItems() {
  const aui = useAui();
  const messageId = useAuiState((state) => state.message.id);
  const withdraw = useWithdrawMessage();
  return (
    <>
      <MenuItem onSelect={() => {
        void copyText(aui.message().getCopyText(), { success: "已复制消息", logEvent: "user_message_copy_failed", logData: { messageId } });
      }}>复制</MenuItem>
      {withdraw && <MenuItem disabled={withdraw.busy} onSelect={() => void withdraw.run()}>撤回并放回输入框</MenuItem>}
    </>
  );
}

/** Agent 来信的消息层：复制来信原文（与展开后的复制按钮同一份）。 */
export function AgentMessageMenuItems({ text }: { text: string }) {
  const messageId = useAuiState((state) => state.message.id);
  return (
    <MenuItem disabled={text.trim() === ""} onSelect={() => {
      void copyText(text, { success: "已复制消息原文", logEvent: "agent_message_copy_failed", logData: { messageId } });
    }}>复制消息原文</MenuItem>
  );
}
