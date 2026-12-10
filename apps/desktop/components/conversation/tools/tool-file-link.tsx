import { LinkTargetIcon } from "@/components/links/link-target-icon";
import { useOpenLink, type LinkOpener } from "@/components/links/use-open-link";
import { useReachableTarget } from "@/components/links/use-reachable-target";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { PathText } from "@/components/workspace-references/workspace-path-link";
import type { LineRange, LocalPathLink, WorkspaceLink } from "@/lib/links/resolve-link";
import { objectTargetRef, type ObjectTarget } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";

/**
 * 工具调用读写的那个文件指向哪里：工作区内进文件浏览器，工作区外（工具允许读写工作区外的绝对路径与 `~` 路径）进本机
 * 标签，去向规则只在 `resolveToolPath`；再过一遍「已确认不存在」。没有活动工作区、路径无处可去或点过确认不存在时
 * `target` 为 null，调用方不给入口（不给点了没反应的东西）。
 *
 * 行尾「打开」、文件变更的路径与回合改动卡共用这一处：同一个文件在三处指向同一个对象，右键菜单与拖出的也是它。
 */
export function useToolFileTarget(path: string, lines?: LineRange): { links: LinkOpener; target: WorkspaceLink | LocalPathLink | null } {
  const links = useOpenLink("tool");
  const target = useReachableTarget(links.resolveToolPath(path, lines), links.fileScope);
  return { links, target };
}

/**
 * 工具结果里一个文件的路径（文件变更逐文件的标题）：点击打开，登记为对象（右键是完整的文件菜单），可拖到访达或其他应用
 * （`useObjectDrag`）。与 `WorkspacePathLink` 的差别是去向按 `resolveToolPath`：文件变更可能落在工作区外（会话临时目录），
 * 那里的文件同样可开、可拖。打不开时退化为同样样式的纯文本。
 *
 * 只用在不是按钮的地方：调用行整行可能是按钮，那里打开文件走行尾的「打开」（`OpenFileButton`）。
 */
export function ToolFileLink({ path, className }: { path: string; className?: string }) {
  const { links, target } = useToolFileTarget(path);
  const object: ObjectTarget | null = target && { kind: "link", target };
  const drag = useObjectDrag(object);
  const content = (
    <>
      <LinkTargetIcon target={target ?? { kind: "workspace", path, directory: false }} className="mr-1.5 size-3.5" />
      <PathText path={path} />
    </>
  );
  if (target === null || object === null) return <span className={cn("truncate", className)} title={path}>{content}</span>;
  return (
    <button
      ref={objectTargetRef(object)}
      {...drag}
      type="button"
      title={`打开 ${path}`}
      onClick={() => links.open(target)}
      className={cn(
        "min-w-0 truncate text-left underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring",
        className,
      )}
    >
      {content}
    </button>
  );
}
