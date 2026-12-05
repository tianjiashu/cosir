import { MessageSquarePlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useReferenceBridge } from "./reference-bridge";
import type { Capsule } from "@/lib/assistant/capsules";
export function AddReferenceButton({
  workspaceId,
  capsules,
  label,
}: {
  /** 要求输入框属于哪个工作区；任何对话都能加（本机文件）为 null。 */
  workspaceId: number | null;
  capsules: Capsule[];
  label: string;
}) {
  const bridge = useReferenceBridge();
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={!bridge?.canAdd(workspaceId) || !capsules.length}
      onClick={() => void bridge?.add(workspaceId, capsules)}
    >
      <MessageSquarePlusIcon className="size-3.5" />
      {label}
    </Button>
  );
}
