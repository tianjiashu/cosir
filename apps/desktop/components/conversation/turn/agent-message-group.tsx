import { useScrollLock } from "@assistant-ui/react";
import { BotIcon } from "lucide-react";
import { useRef } from "react";
import { AgentMessageRow } from "@/components/conversation/thread/agent-message";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { agentKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { describeAgentGroup, type AgentGroup } from "@/lib/assistant/turn/turn-layout";

export function AgentMessageGroup({ sessionId, messageId, group }: { sessionId: number; messageId: string; group: AgentGroup }) {
  const [open, setOpen] = useDisclosure(sessionId, agentKey(messageId, `group-${group.index}`), false);
  const ref = useRef<HTMLDivElement>(null);
  const lockScroll = useScrollLock(ref, 0);
  const rows = group.messages.map(({ part }) => <AgentMessageRow key={part.id} hostId={messageId} id={part.id} text={part.text} source={part.source} sessionId={sessionId} />);
  if (group.messages.length === 1) return rows[0];
  const { senders, failed } = describeAgentGroup(group);
  return <div ref={ref} data-slot="agent-message-group" className="flex min-w-0 flex-col gap-1">
    <button type="button" data-slot="agent-message-group-head" aria-expanded={open} onClick={() => { lockScroll(); setOpen(!open); }}
      className="text-muted-foreground hover:text-foreground flex min-h-6 min-w-0 items-center gap-1.5 text-left text-2sm leading-6">
      <BotIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate" title={senders}>{group.messages.length} 封来信 · 来自 {senders}</span>
      {failed > 0 && <span className="text-destructive shrink-0">· {failed} 个失败</span>}
      <DisclosureChevron open={open} />
    </button>
    <div data-slot="agent-message-group-rows" hidden={!open} className="border-border ml-[6.5px] flex min-w-0 flex-col gap-1 border-l pl-[12.5px]">
      {rows}
    </div>
  </div>;
}
