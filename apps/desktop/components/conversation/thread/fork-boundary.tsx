import { useAuiState } from "@assistant-ui/react";

import { useOpenSession } from "@/components/links/use-open-session";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";

/**
 * 分叉的切点：复制来的历史与这个会话自己的对话之间的分隔行（三种分叉同一种，事实是快照的 `fork`）。靠位置说明
 * 「上面是复制来的」，来源可以点（来源已删除时由打开器提示），整段继承历史在这里收起或展开、默认收起
 * （`FORK_HISTORY_KEY`）。它是对话列表里的一行（`virtualized-thread-messages` 插入），不是消息，不进模型输入。
 */
export function ForkBoundary({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const openSession = useOpenSession();
  const fork = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.lineage.fork);
  if (!fork) return null;
  const title = sessionDisplayTitle(fork.sourceTitle);
  return (
    <div data-slot="fork-boundary" data-open={open || undefined} className="text-muted-foreground flex items-center gap-3 px-2 text-xs">
      <span className="bg-border h-px flex-1" aria-hidden="true" />
      <span className="flex shrink-0 items-center gap-1.5">
        <span>
          {open ? "以上复制自" : "复制自"}「<button type="button" className="hover:text-foreground underline-offset-2 hover:underline"
            onClick={() => void openSession(fork.sourceSessionId, title)}>{title}</button>」的对话
        </span>
        <button type="button" className="group/disclosure hover:text-foreground flex items-center gap-0.5 outline-none" aria-expanded={open} onClick={onToggle}>
          {open ? "收起" : "展开"}
          <DisclosureChevron open={open} />
        </button>
      </span>
      <span className="bg-border h-px flex-1" aria-hidden="true" />
    </div>
  );
}
