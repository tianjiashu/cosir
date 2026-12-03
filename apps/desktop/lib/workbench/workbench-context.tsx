import { createContext, useContext, useMemo, type ReactNode } from "react";

import { commandRowKey } from "@/lib/background-tasks/board-items";
import { frontendLog } from "@/lib/logging/frontend-log";

import type { BoardOpenInput } from "./workbench-store";
import { useWorkbenchStore, type ProposalOpenInput } from "./workbench-store";

type WorkbenchContextValue = {
  /** 工作台当前显示的工作区；工具卡片据此决定能否打开标签，以及打开到哪个工作区的桶。 */
  workspaceId: number;
  /** 打开「后台任务」标签，看板就是聚焦会话的（见 `WorkbenchBackgroundTasksTab`）；没有聚焦会话时为 null。 */
  openBackgroundTasks: ((input: Omit<BoardOpenInput, "ownerSessionId">) => void) | null;
  /**
   * 打开看板上的一条（时间线的行、侧栏卡的叶子共用）：会话直接进它的子会话视图，后台命令回到列表定位并展开。
   * 同一条目从哪里点进去去处都一样。命令的 `sessionId` 是所属会话，顶层条目为 null（属于看板所在的会话）。
   */
  openBoardEntry: ((target: BoardTarget) => void) | null;
  /** 打开配置提议的「配置变更」标签（同一提议只开一个）。 */
  openConfigurationProposal: (input: ProposalOpenInput) => void;
};

/** 看板上能打开的一条：快照里的顶层条目与看板的行（`BoardRowModel`）都满足它。 */
type BoardTarget =
  | { kind: "session"; sessionId: number; label: string }
  | { kind: "command"; sessionId: number | null; toolCallId: string };

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

/**
 * 把对话里的工具卡片绑定到当前工作区的工作台。没有工作区（归属尚未确定）时不提供动作，卡片隐藏或禁用入口。
 * 只做绑定：标签与草稿按工作区存放在 store，切换工作区不销毁任何内容。`boardSessionId` 是聚焦会话（对话页的会话，
 * 其余页面保活的那个），看板标签显示的就是它，所以打开看板的入口不用各自说是谁的看板。
 */
export function WorkbenchProvider({ workspaceId, boardSessionId, children }: { workspaceId: number | null; boardSessionId: number | null; children: ReactNode }) {
  const value = useMemo<WorkbenchContextValue | null>(() => {
    if (workspaceId === null) return null;
    const store = useWorkbenchStore.getState();
    const openBackgroundTasks = boardSessionId === null ? null : (input: Omit<BoardOpenInput, "ownerSessionId">) => {
      void frontendLog("INFO", "workbench_board_opened", "打开后台任务标签", { data: { workspaceId, boardSessionId, childSessionId: input.focus?.sessionId, revealRowKey: input.revealRowKey } });
      store.openBackgroundTasks(workspaceId, { ...input, ownerSessionId: boardSessionId });
    };
    return {
      workspaceId,
      openBackgroundTasks,
      openBoardEntry: boardSessionId === null || openBackgroundTasks === null ? null : (target) => openBackgroundTasks(target.kind === "session"
        ? { focus: { sessionId: target.sessionId, title: target.label } }
        : { revealRowKey: commandRowKey(target.sessionId ?? boardSessionId, target.toolCallId) }),
      openConfigurationProposal: (input) => {
        void frontendLog("INFO", "workbench_proposal_opened", "打开配置变更标签", { data: { workspaceId, sessionId: input.sessionId, toolCallId: input.toolCallId } });
        store.openConfigurationProposal(workspaceId, input);
      },
    };
  }, [workspaceId, boardSessionId]);
  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>;
}

export function useWorkbenchActions() {
  return useContext(WorkbenchContext);
}
