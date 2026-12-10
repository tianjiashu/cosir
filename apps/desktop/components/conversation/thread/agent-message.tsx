import { MessagePrimitive, useAuiState, useScrollLock } from "@assistant-ui/react";
import { BotIcon } from "lucide-react";
import { useMemo, useRef } from "react";
import { AgentMessageMenuItems } from "@/components/conversation/context-menu/message-menu-items";
import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { useOpenSession } from "@/components/links/use-open-session";
import { StaticMarkdown } from "@/components/markdown/static-markdown";
import { CopyIconButton } from "@/components/ui/copy-icon-button";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import type { TransportAgentReport, TransportMessageSource } from "@/lib/assistant/contract";
import { messageDelivery } from "@/lib/assistant/composer/action-policy";
import { agentKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { markdownDocumentExcerpt } from "@/lib/text-selection/excerpt-blocks";
import { excerptSession, excerptSource } from "@/lib/text-selection/excerpt-origin";

/** 还没并入的来信：与回复里的来信同一个样子，并入时机不对用户说。`data-waiting` 只供测试与诊断。 */
export function AgentInboundMessage({ source, sessionId }: { source: TransportMessageSource; sessionId: number }) {
  const id = useAuiState((state) => state.message.id);
  const parts = useAuiState((state) => state.message.parts);
  const waiting = useAuiState((state) => messageDelivery(state.message.metadata.custom) !== null);
  const text = useMemo(() => parts.map((part) => part.type === "text" ? part.text : "").filter(Boolean).join("\n\n"), [parts]);
  return <MessagePrimitive.Root data-role="agent-message" data-waiting={waiting || undefined} className="px-2">
    <AgentMessageRow hostId={id} id={id} text={text} source={source} sessionId={sessionId} />
  </MessagePrimitive.Root>;
}

/**
 * 一封来信。汇报的结局读 `source.report`，不从正文猜。`hostId` 是所在消息：开合按它分桶，行高缓存据此失效。
 *
 * 右键菜单归来信这一行自己（对象 → 选区 → 「复制消息原文」），单独成条（还没并入）与并入回复后同一个菜单：来信不是
 * 回复，「复制回复」「从这里分叉」说的是助手回复，不该在来信上出现。并入后这一行嵌在回复的消息菜单里，右键事件在这里
 * 截住、不再冒泡到外层：外层只认 `defaultPrevented` 不再打开，但仍会记一条误导的「打开菜单」日志。
 */
export function AgentMessageRow({ hostId, id, text, source, sessionId }: { hostId: string; id: string; text: string; source: TransportMessageSource; sessionId: number }) {
  const openSession = useOpenSession();
  const [open, setOpen] = useDisclosure(sessionId, agentKey(hostId, id), false);
  const ref = useRef<HTMLDivElement>(null);
  const lock = useScrollLock(ref, 0);
  return <ObjectContextMenu surface="agent_message" linkSource="message" items={<AgentMessageMenuItems id={id} text={text} />}>
  <div ref={ref} data-slot="agent-message" {...excerptSource("reply")} {...excerptSession(source.sessionId, source.name)} className="flex min-w-0 flex-col gap-3" onContextMenu={(event) => event.stopPropagation()}>
    <button type="button" data-slot="agent-message-toggle" aria-expanded={open}
      onClick={() => { lock(); setOpen(!open); }} className="text-muted-foreground hover:text-foreground flex min-w-0 items-center gap-1.5 text-left text-2sm leading-6">
      <BotIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate" title={source.name}>来自 {source.name}</span>
      {source.report && <ReportBadge report={source.report} />}
      <DisclosureChevron open={open} />
    </button>
    {open && <div data-slot="agent-message-body" className="min-w-0 pl-5 wrap-break-word">
      {/* 来信正文是可摘录的整篇 Markdown（见 `excerpt-blocks`）。 */}
      <div {...markdownDocumentExcerpt(text)}><StaticMarkdown>{text}</StaticMarkdown></div>
      <div className="text-muted-foreground mt-2 flex items-center gap-2 text-xs">
        <CopyIconButton label="复制消息原文" getText={() => text} logEvent="agent_message_copy_failed" logData={{ sessionId, messageId: id }} />
        <button type="button" className="hover:text-foreground" onClick={() => void openSession(source.sessionId, source.name)}>打开来源会话</button>
      </div>
    </div>}
  </div>
  </ObjectContextMenu>;
}

/**
 * 汇报的结局：完成不说话；失败醒目；中间结果说明还会再汇报；已暂停说明它名下的工作还在跑、但不会自己继续
 * （失败或自动续跑用完），由派生方决定。失败与已暂停可以同时成立。
 */
export function ReportBadge({ report }: { report: TransportAgentReport }) {
  return <>
    {report.status === "failed" ? <span className="text-destructive shrink-0">· 失败</span> : null}
    {report.ending === "interim" ? <span className="shrink-0">· 中间结果</span> : null}
    {report.ending === "paused"
      ? <span className="shrink-0" title="它交出去的工作还在跑，但它不会自己继续；派生方可以让它继续或收回">· 已暂停，名下工作仍在跑</span>
      : null}
  </>;
}
