import { BotIcon, MessageSquareWarningIcon } from "lucide-react";

import { WebPageIcon } from "@/components/links/link-target-icon";
import { Spinner } from "@/components/ui/spinner";
import type { BrowserTabSummary } from "@/electron/shared/host-contract";

/**
 * 停靠区标签条上一个网页的图标，按「最需要你注意」取一个：弹窗待答 > Agent 正在操作 > 加载中 > 站点图标。
 * 子 Agent 的网页（所属 Session 不是显示会话）另加一个小 Bot 角标：它显示在父会话页上，但不是这个会话的 Agent 开的。
 */
export function BrowserTabIcon({ tab }: { tab: BrowserTabSummary }) {
  const delegated = tab.sessionId !== tab.displaySessionId;
  return (
    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
      {tab.dialog
        ? <MessageSquareWarningIcon className="text-info size-4" aria-label="网页弹窗待处理" />
        : tab.agentBusy
          ? <BotIcon className="text-info size-4 animate-pulse" aria-label="Agent 正在操作" />
          : tab.loading
            ? <Spinner className="size-4" />
            : <WebPageIcon url={tab.url} className="size-4" />}
      {delegated && (
        <span className="bg-background absolute -right-1 -bottom-1 inline-flex size-2.5 items-center justify-center rounded-full" title="由子 Agent 打开">
          <BotIcon className="text-muted-foreground size-2" aria-label="由子 Agent 打开" />
        </span>
      )}
    </span>
  );
}
