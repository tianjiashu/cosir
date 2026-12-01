import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeftIcon } from "lucide-react";

import { BoardRow, SessionStopButton } from "@/components/background-tasks/board-row";
import { resolveCallView } from "@/components/conversation/tools/call-view-registry";
import { DeferredDetail } from "@/components/conversation/tools/deferred-detail";
import { RenderErrorCard } from "@/components/render-isolation/render-error-card";
import { RenderIsolationBoundary } from "@/components/render-isolation/render-isolation-boundary";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { EmptyState } from "@/components/ui/state-panel";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import type { BackgroundCommandEntry, TransportToolCallPart } from "@/lib/assistant/contract";
import { toToolCallPart } from "@/lib/assistant/transport-message-converter";
import { readToolArtifact } from "@/lib/assistant/tools/tool-artifact";
import { callKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { useBackgroundTaskPart } from "@/lib/background-tasks/background-tasks-store";
import { boardItemActive, boardOwnsSession, sessionBoardStatus, useBoardItems, type BoardItem, type BoardRowModel } from "@/lib/background-tasks/board-items";
import { frontendLog } from "@/lib/logging/frontend-log";
import { useSessionStatus } from "@/lib/session-status/session-status-store";
import { useWorkbenchStore } from "@/lib/workbench/workbench-store";
import type { BoardFocus, WorkbenchBackgroundTasksTab } from "@/lib/workbench/workbench-tab-types";

import { WorkbenchAgentRunSurface } from "./agent-run-surface";

/**
 * 工作台「后台任务」标签：聚焦会话的看板。列表分「运行中」「已结束」两段，命令就地展开看命令与输出（与时间线同一个
 * kind 视图），子 Agent 进子会话视图（只读过程）。看板只有这一个阅读面：侧栏卡只做摘要，时间线与侧栏都定位到这里。
 * 子会话视图只在它属于此刻的看板时显示（`BoardFocus`），换到别的会话回到列表。
 */
export function BackgroundTasksSurface({ workspaceId, tab, boardSessionId }: {
  workspaceId: number;
  tab: WorkbenchBackgroundTasksTab;
  boardSessionId: number | null;
}) {
  if (boardSessionId === null) return <EmptyState className="h-full" title="打开一个会话查看它的后台任务" />;
  const focus = tab.focus?.ownerSessionId === boardSessionId ? tab.focus : null;
  const leave = () => useWorkbenchStore.getState().setBoardFocus(workspaceId, null);
  return focus
    ? <ChildSessionView key={focus.sessionId} workspaceId={workspaceId} focus={focus} onBack={leave} />
    : <BoardList workspaceId={workspaceId} sessionId={boardSessionId} revealRowKey={tab.reveal?.ownerSessionId === boardSessionId ? tab.reveal.rowKey : null} />;
}

function BoardList({ workspaceId, sessionId, revealRowKey }: { workspaceId: number; sessionId: number; revealRowKey: string | null }) {
  const items = useBoardItems(sessionId);
  const active = items.filter(boardItemActive);
  const ended = items.filter((item) => !boardItemActive(item));
  if (items.length === 0) return <EmptyState className="h-full" title="还没有后台任务" description="后台命令与委派的子 Agent 会出现在这里" />;
  const consumeReveal = () => useWorkbenchStore.getState().consumeBoardReveal(workspaceId);
  const openSession = (target: Omit<BoardFocus, "ownerSessionId">) => {
    void frontendLog("INFO", "workbench_board_child_opened", "看板进入子会话视图", { data: { sessionId, childSessionId: target.sessionId } });
    useWorkbenchStore.getState().setBoardFocus(workspaceId, { ownerSessionId: sessionId, ...target });
  };
  const holds = (item: BoardItem) => item.row.key === revealRowKey || item.subtasks.some((row) => row.key === revealRowKey);
  const section = (title: string, list: readonly BoardItem[]) => list.length > 0 && (
    <BoardSection title={title} count={list.length} revealInside={list.some(holds)}>
      {list.map((item) => item.entry.kind === "command"
        ? <CommandBoardRow key={item.row.key} sessionId={sessionId} item={item} entry={item.entry}
            revealed={item.row.key === revealRowKey} onRevealed={consumeReveal} />
        : <SessionBoardRow key={item.row.key} item={item} revealRowKey={revealRowKey} onRevealed={consumeReveal} onOpenSession={openSession} />)}
    </BoardSection>
  );
  return (
    <div className="h-full overflow-y-auto p-3" data-slot="background-tasks-board">
      {section("运行中", active)}
      {section("已结束", ended)}
    </div>
  );
}

/** 可折叠的一段；定位目标在这一段里时先展开，行挂载后才接得住定位。 */
function BoardSection({ title, count, revealInside, children }: { title: string; count: number; revealInside: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  useEffect(() => { if (revealInside) setOpen(true); }, [revealInside]);
  return (
    <section className="mb-3" aria-label={title}>
      <button type="button" className="group/disclosure text-muted-foreground hover:text-foreground flex items-center gap-1.5 px-1 py-1 text-xs outline-none"
        aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {title} {count}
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

type OpenSession = (target: Omit<BoardFocus, "ownerSessionId">) => void;

/**
 * 子 Agent 一行：点它进子会话视图；名下此刻在跑的子项嵌在下面（对齐 Claude Code 的「N tasks, M running」），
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
      <button type="button" className="group/disclosure text-muted-foreground hover:text-foreground flex items-center gap-1.5 px-1 py-0.5 text-xs outline-none"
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
 * `useBackgroundTaskPart`），由 kind 视图注册表按 `display_data.kind` 决定长什么样，以只读方式解析，同一调用只留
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

/**
 * 子会话视图（对齐 Claude Code 进入子 Agent）：头部「‹ 返回 · 名字 · 停止」，下面是它的只读过程，任务说明是过程里第一条
 * （可折叠的「来自 X」）。看的可以是任意委派会话：子会话里再打开孙会话时替换这里，返回回到列表。停止只给看板所属会话
 * 管得着的（`boardOwnsSession`）且它自己的 Run 在跑时：分叉里继承来的子 Agent、读取或来信打开的会话都属于别的会话，
 * 从这里只能看，头部注明。
 */
function ChildSessionView({ workspaceId, focus, onBack }: { workspaceId: number; focus: BoardFocus; onBack: () => void }) {
  const owned = boardOwnsSession(useBoardItems(focus.ownerSessionId), focus.sessionId);
  const running = sessionBoardStatus(useSessionStatus(focus.sessionId)?.executionStatus) === "running";
  return (
    <WorkbenchAgentRunSurface sessionId={focus.sessionId} workspaceId={workspaceId} onLeave={onBack} header={(
      <div data-slot="board-child-header" className="border-border/60 flex h-10 shrink-0 items-center gap-2 border-b px-2">
        <TooltipIconButton tooltip="返回后台任务" className="size-7" onClick={onBack}>
          <ChevronLeftIcon aria-hidden="true" />
        </TooltipIconButton>
        <span className="min-w-0 truncate text-sm font-medium" title={focus.title}>{focus.title}</span>
        {!owned && <span data-slot="board-child-readonly" className="text-muted-foreground shrink-0 text-xs">只读 · 属于其他会话</span>}
        <span className="flex-1" aria-hidden="true" />
        {owned && running && <SessionStopButton sessionId={focus.sessionId} />}
      </div>
    )} />
  );
}
