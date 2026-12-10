import { MessageSquarePlusIcon } from "lucide-react";

import { useTextSelectionContext } from "@/components/text-selection/use-text-selection";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { shortcutLabel } from "@/lib/keyboard/shortcuts";
import { useReadingCommand } from "@/lib/workspace-files/reading-commands";
import type { FileSource } from "@/lib/files/file-scope";
import { cn } from "@/lib/utils";

/**
 * 阅读工具栏的「添加到对话」，同时承接 Ctrl/Cmd+L：阅读器里有选区时把选中的文字作为摘录加入（见
 * `components/text-selection`），没有选区时添加整个文件（指针，正文由 Agent 按路径自己读：工作区文件是 `<ref>`，
 * 本机文件是 `<file>`，见 `FileScope.entryCapsule`）。
 * 选区状态由所在阅读器经 `TextSelectionContext` 提供；图片、二进制等没有选区的阅读器只添加整个文件。
 *
 * 名称恒为「添加到对话」（全应用同一个说法），有选区时按钮呈按下态、提示里说明加的是选中的文字。不能添加时
 * （没有前台会话、文件属于另一个工作区）置灰并把原因写进提示：用 `aria-disabled` 而不是 `disabled`，禁用的按钮
 * 收不到悬停，原因出不来；快捷键照样接住，由 `add` 的边界给出同一个原因。
 */
export function AddToChatButton({ source }: { source: FileSource }) {
  const workspace = source.scope.composerWorkspaceId;
  const bridge = useAddToConversation();
  const selection = useTextSelectionContext();
  const selected = !!selection?.pending;
  const unavailable = bridge ? bridge.unavailableReason(workspace) : "先打开一个会话";
  const add = () => {
    if (selection?.addToConversation()) return;
    void bridge?.add(workspace, [source.scope.entryCapsule(source.path, false)]);
  };
  useReadingCommand("addToChat", add);
  const shortcut = shortcutLabel("addToChat");
  return (
    <TooltipIconButton
      tooltip={unavailable ?? (selected ? `添加选中的文字到对话（${shortcut}）` : `添加到对话（${shortcut}）`)}
      aria-label="添加到对话"
      aria-disabled={unavailable !== null || undefined}
      data-selection={selected || undefined}
      className={cn("size-8 shrink-0 aria-disabled:cursor-default aria-disabled:opacity-50", selected && "bg-muted text-foreground")}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (unavailable === null) add();
      }}
    >
      <MessageSquarePlusIcon />
    </TooltipIconButton>
  );
}
