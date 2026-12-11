import { MessageSquarePlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import type { Capsule } from "@/lib/assistant/capsules";

/**
 * 把一组引用（文件名搜索里勾选的文件）添加到对话的按钮。文案以「添加到对话」开头（全应用同一个说法），可带件数。
 * 此刻不能添加时（没有前台会话、属于另一个工作区）不出现。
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
  if (!bridge?.canAdd(workspaceId)) return null;
  return (
    <Button type="button" size="sm" variant="ghost" onClick={() => void bridge.add(workspaceId, capsules)}>
      <MessageSquarePlusIcon className="size-3.5" />
      {label}
    </Button>
  );
}
