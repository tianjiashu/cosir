import { useAui, useAuiState } from "@assistant-ui/react";

import { isImageOnlyAnswer, turnAnswerClipboard } from "@/components/conversation/turn/turn-answer-clipboard";
import { useEditMessageAgain } from "@/components/conversation/thread/use-edit-message-again";
import { useWithdrawMessage } from "@/components/conversation/thread/use-withdraw-message";
import { turnAnswerMarkdown, type TurnLayout } from "@/lib/assistant/turn/turn-layout";
import { favoritePromptText, saveMessageAsFavoritePrompt } from "@/lib/assistant/message-actions";
import { copyText } from "@/lib/clipboard";
import { MenuItem, useObjectMenuHit } from "@/components/object-actions/object-context-menu";

/**
 * 助手回复的消息层：「复制回复」（渲染后的富文本 + 纯文本，与脚注的复制按钮同一份）与「复制为 Markdown」（源文）。
 * 回复正文为空（还没生成）时两项置灰；回复里只有图片时没有「复制回复」。
 */
export function AssistantMessageMenuItems() {
  const { root } = useObjectMenuHit();
  const layout = useAuiState((state) => state.message.metadata.custom.turnLayout as TurnLayout);
  const messageId = useAuiState((state) => state.message.id);
  const markdown = turnAnswerMarkdown(layout);
  const empty = markdown.trim() === "";
  const logData = { messageId };
  return (
    <>
      {!isImageOnlyAnswer(markdown) && <MenuItem disabled={empty} onSelect={() => {
        const turn = root.querySelector('[data-slot="turn"]') ?? root;
        void copyText(turnAnswerClipboard(turn, layout), { success: "已复制回复", logEvent: "turn_answer_copy_failed", logData });
      }}>复制回复</MenuItem>}
      <MenuItem disabled={empty} onSelect={() => {
        void copyText(markdown, { success: "已复制为 Markdown", logEvent: "turn_answer_markdown_copy_failed", logData });
      }}>复制为 Markdown</MenuItem>
    </>
  );
}

/**
 * 用户消息的消息层：
 * - 「复制消息」与气泡下的复制按钮同一份文字（assistant-ui 的消息复制文本，胶囊保留标签，粘回输入框会还原成胶囊）；
 *   名字写明是整条：选中几个字后右键，上面还有一个只管选区的「复制」；
 * - 「再次编辑」把内容复制回输入框、原消息不动（与气泡上的按钮同一个动作，见 `useEditMessageAgain`），只读线程没有；
 * - 「存为常用提示词」只存文字（`favoritePromptText`），没有文字时置灰并写出原因；
 * - 能撤回时加「撤回并放回输入框」（规则见 `useWithdrawMessage`）。
 */
export function UserMessageMenuItems() {
  const aui = useAui();
  const messageId = useAuiState((state) => state.message.id);
  const message = useAuiState((state) => state.message);
  const withdraw = useWithdrawMessage();
  const editAgain = useEditMessageAgain();
  const hasText = message.role === "user" && favoritePromptText(message) !== "";
  return (
    <>
      <MenuItem onSelect={() => {
        void copyText(aui.message().getCopyText(), { success: "已复制消息", logEvent: "user_message_copy_failed", logData: { messageId } });
      }}>复制消息</MenuItem>
      {editAgain && <MenuItem onSelect={editAgain}>再次编辑</MenuItem>}
      <MenuItem disabled={!hasText} hint={hasText ? null : "这条消息没有文字"} onSelect={() => { if (message.role === "user") saveMessageAsFavoritePrompt(message); }}>
        存为常用提示词
      </MenuItem>
      {withdraw && <MenuItem disabled={withdraw.busy} onSelect={() => void withdraw.run()}>撤回并放回输入框</MenuItem>}
    </>
  );
}

/** Agent 来信这一行的菜单层：复制来信原文（与展开后的复制按钮同一份）。`id` 是这封来信（并入回复后不是所在消息）。 */
export function AgentMessageMenuItems({ id, text }: { id: string; text: string }) {
  return (
    <MenuItem disabled={text.trim() === ""} onSelect={() => {
      void copyText(text, { success: "已复制消息原文", logEvent: "agent_message_copy_failed", logData: { messageId: id } });
    }}>复制消息原文</MenuItem>
  );
}
