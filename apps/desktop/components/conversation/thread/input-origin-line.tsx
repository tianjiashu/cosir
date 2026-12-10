import { useOpenSession } from "@/components/links/use-open-session";
import type { TransportInputOrigin } from "@/lib/assistant/contract";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";

const RELATION_TEXT: Record<TransportInputOrigin["relation"], string> = { delegated: "委派", started: "开出" };

/**
 * 用户气泡上方的「这条不是你写的」：主人交代的工作和你发的消息画成同一种气泡，你也能在这个会话里说话时才分不清，所以只在
 * 可写的会话里画。子 Agent 详情是只读的，气泡只会来自派活的 Agent，标了是多余。
 */
export function InputOriginLine({ origin }: { origin: TransportInputOrigin }) {
  const openSession = useOpenSession();
  const name = sessionDisplayTitle(origin.name);
  return <div data-slot="input-origin" className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
    <span className="shrink-0">由</span>
    <button type="button" title={name} className="hover:text-foreground min-w-0 truncate underline-offset-2 hover:underline"
      onClick={() => void openSession(origin.sessionId, origin.name)}>{name}</button>
    <span className="shrink-0">{RELATION_TEXT[origin.relation]}</span>
  </div>;
}
