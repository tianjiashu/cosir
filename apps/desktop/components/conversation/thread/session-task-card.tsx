import { MessagePrimitive } from "@assistant-ui/react";
import { useState } from "react";

import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import type { TransportMessageSource, TransportSessionTask } from "@/lib/assistant/contract";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";

/**
 * 按提议开出的会话收到的任务说明：画成任务卡（标题、任务、全新还是带着对话，背景默认折叠），取代那一行折叠的
 * 「来自 X」——这条消息就是这个会话要做的事，打开会话的人第一眼要看到它。结构来自后端的展示绑定（`task`），
 * 不解析正文；模型读到的仍是那条 Agent 消息的正文。
 */
export function SessionTaskCard({ task, source }: { task: TransportSessionTask; source: TransportMessageSource }) {
  const [backgroundOpen, setBackgroundOpen] = useState(false);
  return <MessagePrimitive.Root data-role="agent-message" className="px-2">
    <section data-slot="session-task-card" aria-label={`任务：${task.title}`} className="border-border bg-card flex min-w-0 max-w-flow-card flex-col gap-2 rounded-xl border px-4 py-3">
      <div className="text-muted-foreground flex items-center justify-between gap-3 text-xs">
        <span>任务 · 来自 {sessionDisplayTitle(source.name)}</span>
        <span>{task.context === "fork" ? "带着当前对话" : "全新会话"}</span>
      </div>
      <h3 className="text-foreground text-2sm font-medium">{task.title}</h3>
      <p className="text-foreground text-2sm leading-6 whitespace-pre-wrap break-words">{task.message}</p>
      {task.background && <div className="border-border border-t pt-2">
        <button type="button" aria-expanded={backgroundOpen} onClick={() => setBackgroundOpen(!backgroundOpen)}
          className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs">
          背景<DisclosureChevron open={backgroundOpen} />
        </button>
        {backgroundOpen && <p className="text-muted-foreground mt-1.5 text-2sm leading-6 whitespace-pre-wrap break-words">{task.background}</p>}
      </div>}
    </section>
  </MessagePrimitive.Root>;
}
