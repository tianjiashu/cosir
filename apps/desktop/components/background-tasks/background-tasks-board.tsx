import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { BoardRow } from "@/components/background-tasks/board-row";
import { resolveCallView } from "@/components/conversation/tools/call-view-registry";
import { DeferredDetail } from "@/components/conversation/tools/deferred-detail";
import { RenderErrorCard } from "@/components/render-isolation/render-error-card";
import { RenderIsolationBoundary } from "@/components/render-isolation/render-isolation-boundary";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { EmptyState } from "@/components/ui/state-panel";
import type { BackgroundCommandEntry, TransportToolCallPart } from "@/lib/assistant/contract";
import { toToolCallPart } from "@/lib/assistant/transport-message-converter";
import { readToolArtifact } from "@/lib/assistant/tools/tool-artifact";
import { callKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { useBackgroundTaskPart } from "@/lib/background-tasks/background-tasks-store";
import { boardItemActive, useBoardItems, type BoardItem, type BoardRowModel } from "@/lib/background-tasks/board-items";
import { useBoardView, useBoardViewStore, type BoardFocus } from "@/lib/background-tasks/board-view-store";
import { cn } from "@/lib/utils";
import { useDockContentVisible } from "@/lib/dock/dock-content-visibility";
import { frontendLog } from "@/lib/logging/frontend-log";

import { BoardChildSession } from "./board-child-session";

/**
 * 「后台任务」：一个会话的看板。列表分「运行中」「已结束」两段，命令就地展开看命令与输出（与时间线同一个 kind 视图），
 * 子 Agent 进子会话详情（只读过程）。看板只有这一个阅读面：侧栏卡只做摘要，时间线与侧栏都定位到这里。
 *
 * 看哪里（列表或哪个子会话、一次性定位）记在 `board-view-store`，按所属会话存放。进详情时列表只隐藏不卸载，
 * 返回时滚动位置与开合都在。定位只在看板被看着、且停在列表时执行，否则留到看见时再滚。
 */
export function BackgroundTasksBoard({ sessionId, workspaceId }: { sessionId: number; workspaceId: number }) {
  const { focus, reveal } = useBoardView(sessionId);
  const visible = useDockContentVisible();
  const leave = useCallback(() => useBoardViewStore.getState().setFocus(sessionId, null), [sessionId]);
  const consumeReveal = useCallback(() => useBoardViewStore.getState().consumeReveal(sessionId), [sessionId]);
  const openSession = useCallback((target: BoardFocus) => {
    void frontendLog("INFO", "board_child_session_opened", "看板进入子会话详情", { data: { sessionId, childSessionId: target.sessionId } });
    useBoardViewStore.getState().setFocus(sessionId, target);
  }, [sessionId]);
  return (
    // 详情叠在列表之上，列表只是看不见（不是 display:none）：那样滚动位置会被清零，返回时回到顶部。
    <div className="relative flex h-full min-h-0 flex-col">
      <BoardList sessionId={sessionId} hidden={focus !== null} revealRowKey={visible && focus === null ? reveal : null}
        onRevealed={consumeReveal} onOpenSession={openSession} />
      {focus && (
        <div data-slot="board-child-session" className="bg-background absolute inset-0 flex min-h-0 flex-col">
          <BoardChildSession key={focus.sessionId} ownerSessionId={sessionId} workspaceId={workspaceId} focus={focus} onBack={leave} />
        </div>
      )}
    </div>
  );
}

type OpenSession = (target: BoardFocus) => void;

function BoardList({ sessionId, hidden, revealRowKey, onRevealed, onOpenSession }: {
  sessionId: number; hidden: boolean; revealRowKey: string | null; onRevealed: () => void; onOpenSession: OpenSession;
}) {
  const items = useBoardItems(sessionId);
  const active = items.filter(boardItemActive);
  const ended = items.filter((item) => !boardItemActive(item));
  if (items.length === 0) return (
    <div className={cn("min-h-0 flex-1", hidden && "invisible")} inert={hidden}>
      <EmptyState className="h-full" title="还没有后台任务" />
    </div>
  );
  const holds = (item: BoardItem) => item.row.key === revealRowKey || item.subtasks.some((row) => row.key === revealRowKey);
  const section = (title: string, list: readonly BoardItem[]) => list.length > 0 && (
    <BoardSection title={title} count={list.length} failed={list.filter((item) => item.row.status === "failed").length} revealInside={list.some(holds)}>
      {list.map((item) => item.entry.kind === "command"
        ? <CommandBoardRow key={item.row.key} sessionId={sessionId} item={item} entry={item.entry}
            revealed={item.row.key === revealRowKey} onRevealed={onRevealed} />
        : <SessionBoardRow key={item.row.key} item={item} revealRowKey={revealRowKey} onRevealed={onRevealed} onOpenSession={onOpenSession} />)}
    </BoardSection>
  );
  return (
    <div className={cn("min-h-0 flex-1 overflow-y-auto p-3", hidden && "invisible")} inert={hidden} aria-hidden={hidden || undefined} data-slot="background-tasks-board">
      {section("运行中", active)}
      {section("已结束", ended)}
    </div>
  );
}

/** 可折叠的一段；定位目标在这一段里时先展开，行挂载后才接得住定位。 */
function BoardSection({ title, count, failed, revealInside, children }: {
  title: string; count: number; failed: number; revealInside: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  useEffect(() => { if (revealInside) setOpen(true); }, [revealInside]);
  return (
    <section className="mb-3" aria-label={title}>
      <button type="button" data-reveal-scope className="text-muted-foreground hover:text-foreground flex h-9 items-center gap-1.5 px-1 text-sm outline-none"
        aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {title} {count}
        {failed > 0 && <span className="text-destructive">· {failed} 失败</span>}
        <DisclosureChevron open={open} reveal />
      </button>
      {open && <ul className="flex flex-col gap-0.5">{children}</ul>}
    </section>
  );
}

/** 时间线或侧栏点过来定位到这一行：滚到可见、交还请求；`onReveal` 是这一行被定位时要做的（命令展开详情）。 */
function useRevealedRow(revealed: boolean, onRevealed: () => void, onReveal?: () => void) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!revealed) return;
    onReveal?.();
    ref.current?.scrollIntoView({ block: "nearest" });
    onRevealed();
  }, [revealed, onRevealed, onReveal]);
  return ref;
}

/**
 * 子 Agent 一行：点它进子会话详情；名下此刻在跑的子项嵌在下面（对齐 Claude Code 的「N tasks, M running」），
 * 每项同一种行、可以单停。
 */
function SessionBoardRow({ item, revealRowKey, onRevealed, onOpenSession }: {
  item: BoardItem; revealRowKey: string | null; onRevealed: () => void; onOpenSession: OpenSession;
}) {
  const ref = useRevealedRow(item.row.key === revealRowKey, onRevealed);
  return (
    <BoardRow rowRef={ref} row={item.row} opens="drill" onOpen={() => onOpenSession({ sessionId: item.row.sessionId, title: item.row.label })}>
      {item.subtasks.length > 0 && (
        <SubtaskGroup rows={item.subtasks} revealRowKey={revealRowKey} onRevealed={onRevealed} onOpenSession={onOpenSession} />
      )}
    </BoardRow>
  );
}

/** 子项组：默认展开，定位目标在组里时随之展开。子项的命令没有就地详情（详情在所属会话里），点它进所属会话。 */
function SubtaskGroup({ rows, revealRowKey, onRevealed, onOpenSession }: {
  rows: readonly BoardRowModel[]; revealRowKey: string | null; onRevealed: () => void; onOpenSession: OpenSession;
}) {
  const [open, setOpen] = useState(true);
  const revealInside = rows.some((row) => row.key === revealRowKey);
  useEffect(() => { if (revealInside) setOpen(true); }, [revealInside]);
  return (
    <div className="ml-6" data-slot="board-subtasks">
      <button type="button" data-reveal-scope className="text-muted-foreground hover:text-foreground flex items-center gap-1.5 px-1 py-0.5 text-xs outline-none"
        aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {rows.length} 项运行中
        <DisclosureChevron open={open} reveal />
      </button>
      {open && (
        <ul className="flex flex-col gap-0.5">
          {rows.map((row) => <SubtaskRow key={row.key} row={row} revealed={row.key === revealRowKey} onRevealed={onRevealed} onOpenSession={onOpenSession} />)}
        </ul>
      )}
    </div>
  );
}

function SubtaskRow({ row, revealed, onRevealed, onOpenSession }: {
  row: BoardRowModel; revealed: boolean; onRevealed: () => void; onOpenSession: OpenSession;
}) {
  const ref = useRevealedRow(revealed, onRevealed);
  const target = row.kind === "session" ? { sessionId: row.sessionId, title: row.label } : { sessionId: row.sessionId, title: row.owner ?? "子 Agent" };
  return <BoardRow rowRef={ref} row={row} opens="drill" onOpen={() => onOpenSession(target)} />;
}

/**
 * 后台命令一行：展开后是这次调用的详情。详情读同一个 snapshot 工具 part（按 `toolCallId` 镜像，见
 * `useBackgroundTaskPart`），由 kind 视图注册表按 `displayData.kind` 决定长什么样，以只读方式解析，同一调用只留
 * 外壳上这一个停止入口。对应 part 已不在对话里（如那一回合被撤回）时只剩外壳。开合与调用行共用 `call:` 键：时间线
 * 的后台行没有展开体，这个键只归看板，运行中转到已结束重挂载也不丢。
 */
function CommandBoardRow({ sessionId, item, entry, revealed, onRevealed }: {
  sessionId: number; item: BoardItem; entry: BackgroundCommandEntry; revealed: boolean; onRevealed: () => void;
}) {
  const part = useBackgroundTaskPart(sessionId, entry.toolCallId);
  const [expanded, setExpanded] = useDisclosure(sessionId, callKey(entry.toolCallId), false);
  const ref = useRevealedRow(revealed, onRevealed, () => setExpanded(true));
  const view = part && boardCallView(sessionId, part, entry.status);
  const open = expanded && view?.detail !== undefined;
  return (
    <BoardRow rowRef={ref} row={item.row}
      opens={view?.detail ? "expand" : undefined} expanded={open} onOpen={view?.detail ? () => setExpanded(!expanded) : undefined}
      extra={<>{(view?.meta || view?.status) && <span className="text-muted-foreground shrink-0 text-xs">{view.meta}{view.status}</span>}{view?.actions}</>}>
      {part && view && (
        <RenderIsolationBoundary
          scope="part"
          resetKey={part.toolCallId}
          metadata={{ partId: part.toolCallId, partType: "tool-call", renderer: "后台任务详情" }}
          fallback={({ onRetry }) => <RenderErrorCard scope="tool" label={part.toolName} onRetry={onRetry} />}
        >
          {open && <div className="mt-1 mb-2"><DeferredDetail visible render={view.detail!.render} /></div>}
          {view.overlay}
        </RenderIsolationBoundary>
      )}
    </BoardRow>
  );
}

function boardCallView(sessionId: number, part: TransportToolCallPart, workStatus: BackgroundCommandEntry["status"]) {
  const converted = toToolCallPart(part);
  if (converted.type !== "tool-call") return null;
  const artifact = readToolArtifact(converted.artifact);
  return resolveCallView({ sessionId, toolCallId: part.toolCallId, toolName: part.toolName, artifact, args: part.args ?? {}, interactive: false, sessionCancelling: false, surface: "details", workStatus });
}
