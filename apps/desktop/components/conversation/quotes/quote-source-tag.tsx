import type { QuoteCapsule } from "@/lib/assistant/capsules";
import { useOpenLink } from "@/components/links/use-open-link";
import { useOpenSession } from "@/components/links/use-open-session";
import { useOpenWorkspacePath } from "@/components/workspace-references/use-open-workspace-path";
import { refLineRange } from "@/lib/workspace-references/ref-capsule";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";
import { quoteSourceLabel } from "@/lib/text-selection/quote-source";
import { cn } from "@/lib/utils";

/**
 * 摘录的出处（输入框摘录条与已发送消息里的引文块共用）：来自文件、网页、别的会话且当前能打开时是一个按钮，点它回到原处——
 * 文件进文件浏览器并选中那几行（PDF 跳到那一页），网页按链接的规则打开，会话按类型跳过去或进看板；其余（终端、打不开的路径）是文字；不必标的（`quoteSourceLabel` 为 null）不渲染。
 * 打开一律经 `useOpenLink` / `useOpenWorkspacePath` / `useOpenSession`，确认存在与提示缺失都在那里，这里不另判。
 */
export function QuoteSourceTag({ capsule, className }: { capsule: QuoteCapsule; className?: string }) {
  const source = quoteSourceLabel(capsule);
  const open = useOpenQuoteSource(capsule);
  if (!source) return null;
  if (!open) return <span className={className} title={source.title}>{source.label}</span>;
  return (
    <button
      type="button"
      data-slot="quote-source"
      title={source.title ? `打开 ${source.title}` : undefined}
      className={cn("hover:text-foreground cursor-pointer underline-offset-2 hover:underline", className)}
      onClick={open}
    >
      {source.label}
    </button>
  );
}

/** 回到摘录原处的动作；当前界面打不开（没有工作区、越界、没有地址）时为 null。 */
function useOpenQuoteSource(capsule: QuoteCapsule): (() => void) | null {
  const links = useOpenLink("message");
  const files = useOpenWorkspacePath();
  const openSession = useOpenSession();
  if (capsule.path !== undefined) {
    // 页码只有文件浏览器认（链接目标不带页码）：工作区里的 PDF 直接按页打开。
    const workspacePath = capsule.page !== undefined ? files?.resolve(capsule.path) ?? null : null;
    if (files && workspacePath !== null) return () => void files.openFile(workspacePath, { page: Number(capsule.page) });
    const lines = refLineRange({ kind: "ref", path: capsule.path, lines: capsule.lines });
    const target = links.resolveToolPath(capsule.path, lines ?? undefined);
    return target && (() => links.open(target));
  }
  if (capsule.session !== undefined) return () => void openSession(Number(capsule.session), sessionDisplayTitle(capsule.name ?? ""));
  if (capsule.source === "web" && capsule.url) {
    const target = links.resolve(capsule.url);
    return target && (() => links.open(target));
  }
  return null;
}
