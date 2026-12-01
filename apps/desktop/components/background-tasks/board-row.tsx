import type { ReactNode, Ref } from "react";
import { BotIcon, ChevronRightIcon, CircleMinusIcon, SquareIcon, TerminalIcon, XCircleIcon } from "lucide-react";

import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { REVEAL_ON_DISCLOSURE_HOVER } from "@/components/ui/reveal-on-hover";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { useElapsedSince } from "@/hooks/use-elapsed-since";
import { commandPending, stopTarget, useCommandRequest } from "@/lib/assistant/command-request-store";
import { cancelSession, cancelToolCall } from "@/lib/assistant/session-commands";
import type { BoardRowModel } from "@/lib/background-tasks/board-items";
import { formatDuration } from "@/lib/format/duration";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { cn } from "@/lib/utils";

/**
 * 看板的一行外壳：图标 · 名字 ·（子项的）所属会话 · 附注 · 耗时 · 停止或结局。会话侧栏的摘要卡与工作台「后台任务」
 * 标签共用，顶层条目与子 Agent 名下的子项同一形状；点名字做什么由调用方给（侧栏进标签定位，标签里命令就地展开、
 * 会话进子会话视图），详情（`children`）只有标签传入。状态与停止只发命令、不乐观改状态，等 snapshot 或会话状态
 * 推送回推。命令按所属会话单停（子项可能属于孙会话）。
 */
export function BoardRow({ row, onOpen, opens, expanded = false, extra, rowRef, children }: {
  row: BoardRowModel;
  onOpen?: () => void;
  /** 名字后的指示：就地展开详情，或进入子会话视图；两种都悬停才显示，侧栏不给。 */
  opens?: "expand" | "drill";
  expanded?: boolean;
  extra?: ReactNode;
  rowRef?: Ref<HTMLLIElement>;
  children?: ReactNode;
}) {
  const Icon = row.kind === "command" ? TerminalIcon : BotIcon;
  return (
    <li ref={rowRef} className="flex flex-col" data-background-task={row.toolCallId ?? row.key} data-kind={row.kind}
      data-session-id={row.sessionId} data-status={row.status}>
      <div className="group/disclosure hover:bg-muted/60 flex h-[31px] items-center gap-2 rounded-md px-1">
        <Icon className="text-muted-foreground size-[17px] shrink-0" aria-hidden="true" />
        {onOpen ? (
          <button type="button" className="flex min-w-0 flex-1 items-center gap-1 text-left outline-none" title={row.label}
            aria-expanded={opens === "expand" ? expanded : undefined} onClick={onOpen}>
            <span className="truncate">{row.label}</span>
            {opens === "expand" && <DisclosureChevron open={expanded} reveal className="text-muted-foreground" />}
            {opens === "drill" && <ChevronRightIcon className={cn("text-muted-foreground size-3.5 shrink-0", REVEAL_ON_DISCLOSURE_HOVER)} aria-hidden="true" />}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate" title={row.label}>{row.label}</span>
        )}
        {row.owner && <span className="text-muted-foreground max-w-[40%] shrink truncate text-xs" title={row.owner}>{row.owner}</span>}
        {extra}
        {row.kind === "command" && <BackgroundElapsed row={row} />}
        <BoardRowState row={row} />
      </div>
      {children}
    </li>
  );
}

/**
 * 行尾：运行中给停止，收尾中（工作已结束、占位还没落定）不能停，其余报结局。会话行只在它自己的 Run 在跑时可停；
 * 「已答完、底下还在跑」时它算进行中却不给停止（对齐 Claude Code），停底下的具体某一项。
 */
function BoardRowState({ row }: { row: BoardRowModel }) {
  if (row.status === "settling") return <span className="text-muted-foreground shrink-0 text-xs">收尾中</span>;
  if (row.status === "running") {
    if (row.kind === "command") return <CommandStopButton sessionId={row.sessionId} toolCallId={row.toolCallId} />;
    return row.selfRunning ? <SessionStopButton sessionId={row.sessionId} /> : null;
  }
  if (row.status === "failed") return <span className="text-destructive shrink-0 text-xs">失败</span>;
  if (row.status === "completed") return <CircleMinusIcon className="text-muted-foreground size-3.5 shrink-0" aria-label="已结束" />;
  return <XCircleIcon className="text-muted-foreground size-3.5 shrink-0" aria-label="已停止" />;
}

/** 停止按钮的实心方块（对齐 Claude Code 的后台任务）：行上的停止与卡片的「全部停止」共用。 */
export function StopGlyph() {
  return <SquareIcon className="text-foreground fill-current" aria-hidden="true" />;
}

/** 后台命令按调用停（回执照常交给 Agent、不开新 Run）。 */
function CommandStopButton({ sessionId, toolCallId }: { sessionId: number; toolCallId: string }) {
  const request = useCommandRequest(sessionId, stopTarget(toolCallId));
  const busy = commandPending(request);
  const stop = async () => {
    const failure = await cancelToolCall(sessionId, toolCallId);
    if (failure !== null) notify.error(failure);
  };
  return (
    <TooltipIconButton tooltip={busy ? "正在停止" : request?.error ? "重试停止" : "停止"} className="size-6" disabled={busy} onClick={() => void stop()}>
      <StopGlyph />
    </TooltipIconButton>
  );
}

/** 子 Agent 按会话停（委派子会话连同下游一起收回）；看板行与子会话视图的头部共用。 */
export function SessionStopButton({ sessionId }: { sessionId: number }) {
  const request = useCommandRequest(sessionId, "session");
  const busy = commandPending(request);
  const stop = async () => {
    void frontendLog("INFO", "delegation_child_run_cancel_requested", "用户在看板停止子 Agent", { data: { child_session_id: sessionId } });
    const result = await cancelSession(sessionId);
    if (!result.accepted) notify.error(result.message);
  };
  return (
    <TooltipIconButton tooltip={busy ? "正在停止子 Agent" : request?.error ? "重试停止子 Agent" : "停止子 Agent"} className="size-6" disabled={busy} onClick={() => void stop()}>
      <StopGlyph />
    </TooltipIconButton>
  );
}

/**
 * 命令耗时：运行中每秒刷新，已结束的取冻结的起止时间，收尾中不计时。计时只在这个叶子里，时钟走动不重渲染整行
 * （展开的终端详情随行重建的代价不小）。子 Agent 没有耗时：会话状态推送不带起止时间。
 */
function BackgroundElapsed({ row }: { row: Extract<BoardRowModel, { kind: "command" }> }) {
  const ticking = row.status === "running" && row.endedAt === null;
  const live = useElapsedSince(row.startedAt, ticking);
  if (row.status === "settling") return null;
  const elapsed = row.endedAt === null ? live : Date.parse(row.endedAt) - Date.parse(row.startedAt);
  if (elapsed === null) return null;
  return <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{formatDuration(elapsed)}</span>;
}
