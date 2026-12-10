import { MessageSquarePlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import type { Capsule } from "@/lib/assistant/capsules";

/**
 * 把一组引用（文件名搜索里勾选的文件）添加到对话的按钮。文案以「添加到对话」开头（全应用同一个说法），可带件数。
 * 不能添加时（没有前台会话、属于另一个工作区）置灰并在提示里写明原因：用 `aria-disabled` 而不是 `disabled`，
 * 禁用的按钮收不到悬停，原因出不来；没有可加的东西时才真正禁用。
 */
export function AddReferenceButton({
  workspaceId,
  capsules,
  label,
}: {
  /** 要求输入框属于哪个工作区；任何对话都能加（本机文件）为 null。 */
  workspaceId: number | null;
  capsules: Capsule[];
  /** 按钮文字，如「添加到对话（3）」。 */
  label: string;
}) {
  const bridge = useAddToConversation();
  const unavailable = bridge ? bridge.unavailableReason(workspaceId) : "先打开一个会话";
  return (
    <Tooltip disabled={unavailable === null}>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!capsules.length}
            aria-disabled={unavailable !== null || undefined}
            className="aria-disabled:cursor-default aria-disabled:opacity-50"
            onClick={() => {
              if (unavailable === null) void bridge?.add(workspaceId, capsules);
            }}
          />
        }
      >
        <MessageSquarePlusIcon className="size-3.5" />
        {label}
      </TooltipTrigger>
      <TooltipContent side="bottom">{unavailable}</TooltipContent>
    </Tooltip>
  );
}
