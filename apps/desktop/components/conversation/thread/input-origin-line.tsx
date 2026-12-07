import { useOpenSession } from "@/components/links/use-open-session";
import type { TransportInputOrigin } from "@/lib/assistant/contract";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";

const RELATION_TEXT: Record<TransportInputOrigin["relation"], string> = { delegated: "委派", started: "开出" };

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
