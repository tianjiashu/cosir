import { MessageSquarePlusIcon } from "lucide-react";

import { useTextSelectionContext } from "@/components/text-selection/use-text-selection";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { shortcutLabel } from "@/lib/keyboard/shortcuts";
import { useReadingCommand } from "@/lib/workspace-files/reading-commands";
import type { FileSource } from "@/lib/files/file-scope";

/**
 * 阅读工具栏的「添加整个文件到对话」：有没有选中文字都只添加整个文件（指针，正文由 Agent 按路径自己读：工作区文件是 `<ref>`，本机文件是
 * `<file>`，见 `FileScope.entryCapsule`）；选中的文字走浮条的「摘录」。此刻不能添加时（没有前台会话、文件属于另一个
 * 工作区）按钮不出现。
 *
 * 同时替阅读器接住 ⌘L：选中文字时打开摘录的批注框（选区状态由所在阅读器经 `TextSelectionContext` 提供），没有选区才
 * 添加整个文件。有没有选区现读来源（浮条关了、选区还亮着也算选中）；选中的内容摘录不了（有图片、太长、只有空行）时不动作，
 * 不能退回去添加整个文件——那不是用户选中的东西。
 */
export function AddToChatButton({ source }: { source: FileSource }) {
  const workspace = source.scope.composerWorkspaceId;
  const bridge = useAddToConversation();
  const selection = useTextSelectionContext();
  const addFile = () => void bridge?.add(workspace, [source.scope.entryCapsule(source.path, false)]);
  useReadingCommand("addToChat", () => {
    if (selection?.pending || selection?.capture()) selection.startAnnotation();
    else addFile();
  });
  if (!bridge?.canAdd(workspace)) return null;
  return (
    <TooltipIconButton
      tooltip={`添加整个文件到对话（${shortcutLabel("addToChat")}）`}
      aria-label="添加整个文件到对话"
      className="size-8 shrink-0"
      onMouseDown={(event) => event.preventDefault()}
      onClick={addFile}
    >
      <MessageSquarePlusIcon />
    </TooltipIconButton>
  );
}
