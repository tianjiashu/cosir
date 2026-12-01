import { MessagePrimitive, useAuiState, useScrollLock } from "@assistant-ui/react";
import { BotIcon } from "lucide-react";
import { useMemo, useRef } from "react";
import { useOpenSession } from "@/components/links/use-open-session";
import { StaticMarkdown } from "@/components/markdown/static-markdown";
import { CopyIconButton } from "@/components/ui/copy-icon-button";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import type { TransportAgentReport, TransportMessageSource } from "@/lib/assistant/contract";
import { messageDelivery } from "@/lib/assistant/composer/action-policy";
import { agentKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";

/**
 * 开启回合的 Agent 消息：独立成行，正文就是这条 user 消息的文本。还没并入的（排队投影里带来源的那几条：中间汇报、
 * 自动续跑额度用完扣下的）同样画在这里、与已并入的一样：并入时机是 Agent 的事，不对用户说。`data-waiting` 只供测试与诊断。
 */
export function AgentInboundMessage({ source, sessionId }: { source: TransportMessageSource; sessionId: number }) {
  const id = useAuiState((state) => state.message.id);
  const parts = useAuiState((state) => state.message.parts);
  const waiting = useAuiState((state) => messageDelivery(state.message.metadata.custom) !== null);
  const text = useMemo(() => parts.map((part) => part.type === "text" ? part.text : "").filter(Boolean).join("\n\n"), [parts]);
  return <MessagePrimitive.Root data-role="agent-message" data-waiting={waiting || undefined} className="px-2">
    <AgentMessageRow id={id} text={text} source={source} sessionId={sessionId} />
  </MessagePrimitive.Root>;
}

/**
 * 带来源的输入：行上只说来自谁，正文、复制与跳转都在展开后；不画成用户消息。派生 Session 的汇报在行上另标
 * 结局（失败醒目）与「中间结果」：汇报由编排在 Run 落定时生成，结局是事实，不从正文猜。
 */
export function AgentMessageRow({ id, text, source, sessionId }: { id: string; text: string; source: TransportMessageSource; sessionId: number }) {
  const openSession = useOpenSession();
  const [open, setOpen] = useDisclosure(sessionId, agentKey(id), false);
  const ref = useRef<HTMLDivElement>(null);
  const lock = useScrollLock(ref, 0);
  return <div ref={ref} data-slot="agent-message" className="flex min-w-0 flex-col gap-3">
    <button type="button" data-slot="agent-message-toggle" aria-expanded={open}
      onClick={() => { lock(); setOpen(!open); }} className="text-muted-foreground hover:text-foreground flex min-w-0 items-center gap-1.5 text-left text-2sm leading-6">
      <BotIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate" title={source.name}>来自 {source.name}</span>
      {source.report && <ReportBadge report={source.report} />}
      <DisclosureChevron open={open} />
    </button>
    {open && <div data-slot="agent-message-body" className="min-w-0 pl-5 wrap-break-word">
      <StaticMarkdown>{text}</StaticMarkdown>
      <div className="text-muted-foreground mt-2 flex items-center gap-2 text-xs">
        <CopyIconButton label="复制消息原文" getText={() => text} logEvent="agent_message_copy_failed" logData={{ sessionId, messageId: id }} />
        <button type="button" className="hover:text-foreground" onClick={() => void openSession(source.sessionId, source.name)}>打开来源会话</button>
      </div>
    </div>}
  </div>;
}

/**
 * 汇报的结局：完成不说话；失败醒目；中间结果说明还会再汇报；已暂停说明它名下的工作还在跑、但不会自己继续
 * （失败或自动续跑用完），由派生方决定。失败与已暂停可以同时成立。
 */
function ReportBadge({ report }: { report: TransportAgentReport }) {
  return <>
    {report.status === "failed" ? <span className="text-destructive shrink-0">· 失败</span> : null}
    {report.ending === "interim" ? <span className="shrink-0">· 中间结果</span> : null}
    {report.ending === "paused"
      ? <span className="shrink-0" title="它交出去的工作还在跑，但它不会自己继续；派生方可以让它继续或收回">· 已暂停，名下工作仍在跑</span>
      : null}
  </>;
}
