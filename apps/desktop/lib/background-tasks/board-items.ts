import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import type { BackgroundSubtask, BackgroundTaskEntry } from "@/lib/assistant/contract";
import { useBackgroundTasks } from "@/lib/background-tasks/background-tasks-store";
import { useSessionStatusStore } from "@/lib/session-status/session-status-store";

/**
 * 看板一行此刻的状态。后台命令取条目自己的；子 Agent 与子项里的会话取应用级会话状态推送里它当前 Run 的状态——
 * 那是会话状态的事实源，快照不复制。继承的子 Agent 例外：它属于分叉来源，此刻的状态不代表这个分叉，取条目上
 * 冻结在分叉那一刻的结局，不订阅推送。合并只在这一处，看板、侧栏、角标与停止都读它。
 */
export type BoardStatus = "running" | "settling" | "completed" | "cancelled" | "failed";

/**
 * 看板上的一行：顶层条目（这个会话交出去的）或子项（子 Agent 名下的），都按同一形状渲染、停止与定位。
 * `sessionId`：命令所属的会话（按它单停）、或会话行就是这个会话。`owner`：子项所属会话的名字，顶层为 null。
 */
export type BoardRowModel =
  | {
      kind: "command";
      key: string;
      sessionId: number;
      toolCallId: string;
      label: string;
      status: BoardStatus;
      startedAt: string;
      endedAt: string | null;
      owner: string | null;
    }
  | {
      kind: "session";
      key: string;
      sessionId: number;
      /** 顶层子 Agent 是派生它的委派调用；子项里的会话没有。 */
      toolCallId: string | null;
      label: string;
      status: BoardStatus;
      /** 它自己的 Run 在跑（或还没开出第一个 Run）：只有这时它自己可停；子项还在跑时它也算进行中，但不给停止。 */
      selfRunning: boolean;
      owner: string | null;
    };

/** 命令行的 `key`：调用 id 只在会话内唯一，子项可能来自孙会话，带上所属会话。定位也按它找行。 */
export function commandRowKey(sessionId: number, toolCallId: string): string {
  return `command:${sessionId}:${toolCallId}`;
}

/** 会话行的 `key`。 */
export function sessionRowKey(sessionId: number): string {
  return `session:${sessionId}`;
}

/** 看板的一个顶层条目：它自己的一行，子 Agent 另带名下此刻在跑的子项（命令与自己在跑的会话）。 */
export type BoardItem = { entry: BackgroundTaskEntry; row: BoardRowModel; subtasks: readonly BoardRowModel[] };

/**
 * 会话的 Run 状态折成看板状态：运行或挂起（在等它自己的下级）都算运行中；还没有 Run（任务说明刚投递）或推送
 * 还没到也按运行中——委派当场完成，接下来就是它开跑。
 */
export function sessionBoardStatus(executionStatus: string | null | undefined): BoardStatus {
  if (executionStatus === "completed" || executionStatus === "failed" || executionStatus === "cancelled") return executionStatus;
  return "running";
}

export function boardItemActive(item: BoardItem): boolean {
  return rowActive(item.row);
}

function rowActive(row: BoardRowModel): boolean {
  return row.status === "running" || row.status === "settling";
}

/**
 * 此刻在跑、能停的每一项（侧栏卡按它平铺，对齐 Claude Code）：进行中的命令（含子项里的）、自己在跑的会话。
 * 「已答完、底下还在跑」的子 Agent 本身不算——它底下在跑的那几项已各自列出。
 */
export function boardLeaves(items: readonly BoardItem[]): BoardRowModel[] {
  return items.flatMap((item) => [item.row, ...item.subtasks].filter((row) =>
    row.kind === "command" ? rowActive(row) : row.selfRunning));
}

/** 运行中的叶子数（页头角标）；收尾中的不算。 */
export function countRunning(items: readonly BoardItem[]): number {
  return boardLeaves(items).filter((row) => row.status === "running").length;
}

/** 某 Session 的看板，会话状态已合进来；只订阅看板上会话的状态，别的会话变了不重渲染。 */
export function useBoardItems(sessionId: number | null): readonly BoardItem[] {
  const entries = useBackgroundTasks(sessionId);
  const sessionIds = useMemo(() => entries.flatMap((entry) => entry.kind === "session" && !entry.inherited
    ? [entry.sessionId, ...entry.subtasks.filter((subtask) => subtask.kind === "session").map((subtask) => subtask.sessionId)]
    : []), [entries]);
  const statuses = useSessionStatusStore(useShallow((state) => sessionIds.map((id) => state.sessions[id]?.executionStatus ?? null)));
  return useMemo(() => {
    const statusOf = new Map(sessionIds.map((id, index) => [id, statuses[index]]));
    return entries.map((entry) => boardItem(entry, sessionId as number, (id) => sessionBoardStatus(statusOf.get(id))));
  }, [entries, sessionId, sessionIds, statuses]);
}

/** `boardSessionId`：看板所属的会话，它自己的命令按它单停（条目非空时它一定存在）。 */
function boardItem(entry: BackgroundTaskEntry, boardSessionId: number, statusOf: (sessionId: number) => BoardStatus): BoardItem {
  if (entry.kind === "command") {
    return {
      entry,
      subtasks: [],
      row: { kind: "command", key: commandRowKey(boardSessionId, entry.toolCallId), sessionId: boardSessionId, toolCallId: entry.toolCallId, label: entry.label,
        status: entry.status, startedAt: entry.startedAt, endedAt: entry.endedAt, owner: null },
    };
  }
  if (entry.inherited) {
    // 分叉只复制已了结的历史：继承的子 Agent 停在冻结结局，没有子项，不能停。
    return { entry, subtasks: [], row: { kind: "session", key: sessionRowKey(entry.sessionId), sessionId: entry.sessionId, toolCallId: entry.toolCallId,
      label: entry.label, status: entry.status ?? "completed", selfRunning: false, owner: null } };
  }
  const names = new Map<number, string>([[entry.sessionId, entry.label], ...entry.subtasks
    .filter((subtask) => subtask.kind === "session").map((subtask) => [subtask.sessionId, subtask.label] as const)]);
  const subtasks = entry.subtasks
    .map((subtask) => subtaskRow(subtask, statusOf, names.get(subtask.sessionId) ?? null))
    .filter((row) => row.kind === "command" || row.selfRunning);
  const self = statusOf(entry.sessionId);
  return {
    entry,
    subtasks,
    row: { kind: "session", key: sessionRowKey(entry.sessionId), sessionId: entry.sessionId, toolCallId: entry.toolCallId, label: entry.label,
      // 进行中：它自己在跑，或它交出去的工作还没了结（后端 `OutstandingWork` 一处定义，前端不自己推导）。
      status: self === "running" || entry.outstanding ? "running" : self, selfRunning: self === "running", owner: null },
  };
}

/** 子项：命令总是在跑（结束即从快照的子项里消失）；会话按它自己的 Run，只留自己在跑的。 */
function subtaskRow(subtask: BackgroundSubtask, statusOf: (sessionId: number) => BoardStatus, ownerName: string | null): BoardRowModel {
  if (subtask.kind === "command") {
    return { kind: "command", key: commandRowKey(subtask.sessionId, subtask.toolCallId), sessionId: subtask.sessionId, toolCallId: subtask.toolCallId,
      label: subtask.label, status: "running", startedAt: subtask.startedAt, endedAt: null, owner: ownerName };
  }
  const status = statusOf(subtask.sessionId);
  return { kind: "session", key: sessionRowKey(subtask.sessionId), sessionId: subtask.sessionId, toolCallId: null, label: subtask.label,
    status, selfRunning: status === "running", owner: null };
}

/**
 * 这个会话能不能管这个子会话（子会话视图给不给停止）：它是看板上自己派生的子 Agent，或挂在它名下此刻在跑的子项。
 * 继承的子 Agent 属于分叉来源，从分叉打开只能看；看板之外打开的会话（读取、来信的来源）同样只能看。
 */
export function boardOwnsSession(items: readonly BoardItem[], sessionId: number): boolean {
  return items.some((item) => !item.entry.inherited && (
    (item.row.kind === "session" && item.row.sessionId === sessionId) || item.subtasks.some((row) => row.kind === "session" && row.sessionId === sessionId)));
}
