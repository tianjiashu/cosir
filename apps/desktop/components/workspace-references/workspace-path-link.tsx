import type { ReactNode } from "react";
import { LinkTargetIcon } from "@/components/links/link-target-icon";
import { MiddleTruncate } from "@/components/ui/middle-truncate";
import { useOpenLink } from "@/components/links/use-open-link";
import { useReachableTarget } from "@/components/links/use-reachable-target";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { objectTargetRef } from "@/lib/object-actions/object-targets";
import type { LineRange, WorkspaceLink } from "@/lib/links/resolve-link";
import { cn } from "@/lib/utils";
import { useOpenWorkspacePath } from "./use-open-workspace-path";

/**
 * 可在文件浏览器打开的路径文本（工具卡片共用）。
 *
 * 路径不在当前工作区内、没有活动工作区或点过确认不存在时退化为同样样式的纯文本，不给出点了没反应的入口。
 * `children` 缺省时显示路径（`PathText`：放不下时省略中间目录、保住文件名）；`line` 给出时打开后定位到该行
 * （搜索命中、读取起始行）。
 * 可点时把目标登记给右键菜单（`object-targets`），并可拖到访达或其他应用（`useObjectDrag`：按当前工作区换出绝对路径，
 * 换不出或没有桌面宿主时不可拖），与其他文件对象同一组表现。
 * 路径前带对象图标。不放进调用行：行可能整行是按钮，那里打开文件走行尾的「打开」（`OpenFileButton`）。
 */
export function WorkspacePathLink({
  path,
  directory = false,
  line,
  children,
  className,
}: {
  path: string;
  /** 目录在文件树里展开定位，文件打开为标签。 */
  directory?: boolean;
  line?: number;
  children?: ReactNode;
  className?: string;
}) {
  const files = useOpenWorkspacePath();
  const links = useOpenLink("tool");
  const resolved = files?.resolve(path) ?? null;
  const lines: LineRange | undefined = line && !directory ? { start: line, end: line } : undefined;
  const link = useReachableTarget<WorkspaceLink>(
    resolved === null ? null : { kind: "workspace", path: resolved, directory, ...(lines ? { lines } : {}) },
    links.fileScope,
  );
  const drag = useObjectDrag(link && { kind: "link", target: link });
  const content = (
    <>
      <LinkTargetIcon target={{ kind: "workspace", path, directory }} className="mr-1.5 size-3.5" />
      {children ?? <PathText path={path} />}
    </>
  );
  if (link === null) {
    return <span className={cn("truncate", className)} title={path}>{content}</span>;
  }
  return (
    <button
      ref={objectTargetRef({ kind: "link", target: link })}
      {...drag}
      type="button"
      title={`在文件浏览器打开 ${link.path || "."}`}
      onClick={() => links.open(link)}
      className={cn(
        "min-w-0 truncate text-left underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring",
        className,
      )}
    >
      {content}
    </button>
  );
}

/**
 * 放不下时先省略目录、保住文件名：文件名是最有用的部分，从尾部截断会最先丢掉它。目录段收缩系数极大，先被挤到
 * 只剩省略号；文件名本身还放不下时按全仓唯一的文件名截断规则（`MiddleTruncate`，保住扩展名）截；`suffix`
 * （行号 `:42`）不参与截断。不测量，纯弹性收缩。
 */
export function PathText({ path, suffix }: { path: string; suffix?: string }) {
  const cut = path.lastIndexOf("/") + 1;
  return (
    <span className="inline-flex max-w-full min-w-0 align-bottom">
      {/* 分段的 flex 子项在无障碍名称里会被空格隔开（「src/ re view.py」），所以显示部分对读屏隐藏、另给一份完整的。 */}
      <span aria-hidden="true" className="inline-flex min-w-0">
        {cut > 0 && <span className="min-w-0 shrink-[1000] truncate">{path.slice(0, cut)}</span>}
        <MiddleTruncate text={path.slice(cut)} className="min-w-0" />
        {suffix && <span className="shrink-0">{suffix}</span>}
      </span>
      <span className="sr-only">{path}{suffix}</span>
    </span>
  );
}

