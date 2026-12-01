import { SquareIcon } from "lucide-react";

import { BoardRow } from "@/components/background-tasks/board-row";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { commandPending, stopTarget, useCommandRequests } from "@/lib/assistant/command-request-store";
import { cancelSession, cancelToolCall } from "@/lib/assistant/session-commands";
import { useBackgroundTasks } from "@/lib/background-tasks/background-tasks-store";
import { boardItemActive, boardLeaves, countRunning, useBoardItems, type BoardItem } from "@/lib/background-tasks/board-items";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { useWorkbenchActions } from "@/lib/workbench/workbench-context";

/**
 * 「后台任务」卡（会话侧栏）：这个 Session 交出去的工作——后台命令与直接派生的子 Agent 同列（对齐 Claude Code
 * 的 Background tasks）。条目读 snapshot `background.tasks`，子 Agent 的状态合自会话状态推送（`useBoardItems`）。
 * 卡片只做摘要与入口：详情在工作台的「后台任务」标签，点行、点已结束、点标题行的打开都进标签（点行定位到那一条）。
 * 这个 Session 交出去过工作（含已结束的）才算有内容，所以一个 Session 里它只出现一次、不来回闪；没有时卡片
 * 不渲染。折叠、拖拽由侧栏的卡片外壳负责，这里只给内容判定、摘要与正文。
 */

export function useBackgroundTasksHasContent(sessionId: number | null): boolean {
  return useBackgroundTasks(sessionId).length > 0;
}

/** 折叠时标题行右侧的一句话：有运行中的报运行数，其次是收尾中，否则报已结束数（与失败数）。 */
export function BackgroundTasksSummary({ sessionId }: { sessionId: number }) {
  const items = useBoardItems(sessionId);
  const running = countRunning(items);
  if (running > 0) return <>{running} 个运行中</>;
  if (items.some(boardItemActive)) return <>收尾中</>;
  return <EndedLabel items={items} />;
}

/** 「N 已结束 · M 失败」（按顶层条目）：失败单独点出来（Claude Code 的 finished · failed），没有失败只说已结束。 */
function EndedLabel({ items }: { items: readonly BoardItem[] }) {
  const failed = items.filter((item) => item.row.status === "failed").length;
  return <>{items.length} 已结束{failed > 0 && <span className="text-destructive"> · {failed} 失败</span>}</>;
}

/**
 * 标题行的「全部停止」：对每个运行中的叶子（与卡上的行同一批，见 `boardLeaves`）发一次单停，与逐行停止是同一个
 * 命令、同一个「停止中」槽位，后端没有批量命令。后台命令按所属会话的调用停（`cancelToolCall`），会话按会话停
 * （`cancelSession`，委派子会话连同它的下游一起收回）。只停点下那一刻看到的这些。
 */
export function BackgroundTasksActions({ sessionId }: { sessionId: number }) {
  const running = boardLeaves(useBoardItems(sessionId)).filter((row) => row.status === "running");
  const requests = useCommandRequests((state) => state.sessions);
  if (running.length === 0) return null;
  const busy = running.every((row) => row.kind === "command"
    ? commandPending(requests[row.sessionId]?.[stopTarget(row.toolCallId)])
    : commandPending(requests[row.sessionId]?.session));

  const stopAll = async () => {
    void frontendLog("INFO", "background_stop_all_requested", "用户停止全部后台任务", { data: { sessionId, count: running.length } });
    const failures = await Promise.all(running.map((row) => row.kind === "command"
      ? cancelToolCall(row.sessionId, row.toolCallId)
      : cancelSession(row.sessionId).then((result) => result.accepted ? null : result.message)));
    const failure = failures.find((item) => item !== null);
    if (failure) notify.error(failure);
  };

  return (
    <TooltipIconButton tooltip={busy ? "正在停止" : "全部停止"} className="size-6 shrink-0" disabled={busy} onClick={() => void stopAll()}>
      <SquareIcon aria-hidden="true" />
    </TooltipIconButton>
  );
}

/**
 * 此刻在跑、能停的每一项平铺成行（`boardLeaves`，对齐 Claude Code：子 Agent 名下的命令也各占一行，名字后带所属
 * 会话），已结束的顶层条目收成一行「N 已结束 · M 失败」；点任何一处都进工作台的标签（点行定位到那一项）。耗时由
 * 各行自己的计时叶子刷新（只有运行中的命令起计时器），列表本身不随时钟重渲染。
 */
export function BackgroundTasksBody({ sessionId }: { sessionId: number }) {
  const items = useBoardItems(sessionId);
  const workbench = useWorkbenchActions();
  const openEntry = workbench?.openBoardEntry;
  const openBoard = workbench?.openBackgroundTasks;
  const ended = items.filter((item) => !boardItemActive(item));
  return (
    <>
      <ul className="flex flex-col gap-0.5">
        {boardLeaves(items).map((row) => (
          <BoardRow key={row.key} row={row} onOpen={openEntry ? () => openEntry(row) : undefined} />
        ))}
      </ul>
      {ended.length > 0 && (
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground mt-1 flex items-center gap-1.5 rounded-sm px-1 py-1 text-xs outline-none"
          disabled={!openBoard}
          onClick={() => openBoard?.({})}
        >
          <EndedLabel items={ended} />
        </button>
      )}
    </>
  );
}
