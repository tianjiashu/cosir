import { ContextMenu } from "radix-ui";
import { EyeOffIcon } from "lucide-react";
import { MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import { cn } from "@/lib/utils";

/**
 * 文件浏览器的「忽略」能力（目录树与文件名搜索结果的右键、目录内容全被忽略时的「管理忽略项」），两种来源都有。
 * `change` 收来源自己的路径，换成绝对路径写进系统级规则由 `FileBrowser` 一处完成（`FileScope.visibilityPath`）。
 */
export type FileIgnoring = {
  pending: boolean;
  change: (paths: string[], ignored: boolean) => Promise<boolean>;
  onManage: () => void;
};

export function IgnoreMenuItem({
  paths,
  directory = false,
  pending,
  onIgnore,
}: {
  paths: string[];
  directory?: boolean;
  pending: boolean;
  onIgnore: (paths: string[]) => void;
}) {
  if (!paths.length) return null;
  return (
    <>
      <ContextMenu.Separator className="my-1 h-px bg-border" />
      <ContextMenu.Item
        disabled={pending}
        className={cn(MENU_ITEM_CLASS, "flex items-center gap-2 data-[disabled]:opacity-50")}
        onSelect={() => onIgnore(paths)}
      >
        <EyeOffIcon className="size-4 text-muted-foreground" />
        {paths.length > 1
          ? `忽略所选 ${paths.length} 项`
          : directory
            ? "忽略此目录"
            : "忽略此文件"}
      </ContextMenu.Item>
    </>
  );
}
