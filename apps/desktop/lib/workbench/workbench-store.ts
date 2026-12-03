import { create } from "zustand";

import { useDockStore } from "@/lib/layout/dock-store";
import type { BoardFocus, WorkbenchBackgroundTasksTab, WorkbenchConfigurationProposalTab, WorkbenchTab } from "./workbench-tab-types";

/**
 * 一个工作区的工作台：标签与激活项。面板显不显示是停靠区的事（`useDockStore`），不在这里：
 * 打开标签时顺带把停靠区切到工作台。
 */
type WorkspaceWorkbench = {
  tabs: WorkbenchTab[];
  activeTabId: string | null;
};

/** 打开「配置变更」标签：哪个会话的哪次提议，标题取提议摘要。 */
export type ProposalOpenInput = Pick<WorkbenchConfigurationProposalTab, "sessionId" | "toolCallId" | "title">;

type WorkbenchState = {
  /**
   * 按工作区分桶，与文件浏览器一致（终端按 Session 分桶）：切换工作区只是换一个桶显示，
   * 不销毁任何标签。标签只在关闭与删除工作区 / Session 时移除（配置变更的编辑态不在标签上，见 `proposal-draft-store`）。
   */
  byWorkspace: Record<number, WorkspaceWorkbench>;
  /** 打开「后台任务」标签：给 `focus` 进子会话视图，给 `revealRowKey`（看板行的 `key`）回到列表并定位那一条，都不给只回到列表。 */
  openBackgroundTasks: (workspaceId: number, input: BoardOpenInput) => void;
  setBoardFocus: (workspaceId: number, focus: BoardFocus | null) => void;
  /** 定位已完成；一次性意图不留在标签上，否则行重新挂载时会再定位一次。 */
  consumeBoardReveal: (workspaceId: number) => void;
  openConfigurationProposal: (workspaceId: number, input: ProposalOpenInput) => void;
  activateTab: (workspaceId: number, tabId: string) => void;
  closeTab: (workspaceId: number, tabId: string) => void;
  forgetWorkspace: (workspaceId: number) => void;
  /** 删除 Session 后移除属于它们的配置变更标签、退出指向它们的子会话视图。 */
  forgetSessions: (sessionIds: readonly number[]) => void;
};

export type BoardOpenInput = { ownerSessionId: number; focus?: Omit<BoardFocus, "ownerSessionId">; revealRowKey?: string };

const BOARD_TAB_ID = "background-tasks";

const EMPTY_WORKSPACE_WORKBENCH: WorkspaceWorkbench = { tabs: [], activeTabId: null };

/** 已有同 id 标签时只激活（并按 `refresh` 更新）；否则新建。 */
function openTab(
  workbench: WorkspaceWorkbench,
  id: string,
  create: () => WorkbenchTab,
  refresh?: (tab: WorkbenchTab) => WorkbenchTab,
): WorkspaceWorkbench {
  const existing = workbench.tabs.find((tab) => tab.id === id);
  if (existing) {
    return {
      ...workbench,
      tabs: refresh ? workbench.tabs.map((tab) => tab.id === id ? refresh(tab) : tab) : workbench.tabs,
      activeTabId: id,
    };
  }
  return { tabs: [...workbench.tabs, create()], activeTabId: id };
}

/** 移除标签并修正激活项（落到相邻标签）；没有标签被移除时返回原引用。 */
function withoutTabs(workbench: WorkspaceWorkbench, removed: (tab: WorkbenchTab) => boolean): WorkspaceWorkbench {
  const index = workbench.tabs.findIndex((tab) => tab.id === workbench.activeTabId);
  const tabs = workbench.tabs.filter((tab) => !removed(tab));
  if (tabs.length === workbench.tabs.length) return workbench;
  const activeTabId = tabs.some((tab) => tab.id === workbench.activeTabId)
    ? workbench.activeTabId
    : tabs[Math.min(Math.max(index, 0), tabs.length - 1)]?.id ?? null;
  return { ...workbench, tabs, activeTabId };
}

function updateBoard(workbench: WorkspaceWorkbench, change: Partial<WorkbenchBackgroundTasksTab>): WorkspaceWorkbench {
  return { ...workbench, tabs: workbench.tabs.map((tab) => tab.kind === "background-tasks" ? { ...tab, ...change } : tab) };
}

/** 看板正看着的子会话（或它所属的会话）被删了：回到列表。 */
function leaveDeletedFocus(workbench: WorkspaceWorkbench, sessionIds: readonly number[]): WorkspaceWorkbench {
  const board = workbench.tabs.find((tab) => tab.kind === "background-tasks");
  const focus = board?.focus;
  if (!focus || !(sessionIds.includes(focus.sessionId) || sessionIds.includes(focus.ownerSessionId))) return workbench;
  return updateBoard(workbench, { focus: null });
}

/** 工作台按工作区存放而调用 id 只在 Session 内唯一，标签身份要带上 Session。 */
const proposalTabId = (sessionId: number, toolCallId: string): WorkbenchConfigurationProposalTab["id"] => `configuration-proposal:${sessionId}:${toolCallId}`;

export const useWorkbenchStore = create<WorkbenchState>((set) => {
  const update = (workspaceId: number, change: (workbench: WorkspaceWorkbench) => WorkspaceWorkbench) => set((state) => ({
    byWorkspace: { ...state.byWorkspace, [workspaceId]: change(state.byWorkspace[workspaceId] ?? EMPTY_WORKSPACE_WORKBENCH) },
  }));
  // 打开或激活标签就是要看它：停靠区切到工作台。
  const reveal = (workspaceId: number, change: (workbench: WorkspaceWorkbench) => WorkspaceWorkbench) => {
    update(workspaceId, change);
    useDockStore.getState().show("workbench");
  };
  return {
    byWorkspace: {},
    openBackgroundTasks: (workspaceId, { ownerSessionId, focus, revealRowKey }) => {
      const view = (): Pick<WorkbenchBackgroundTasksTab, "focus" | "reveal"> => ({
        focus: focus ? { ownerSessionId, ...focus } : null,
        reveal: revealRowKey ? { ownerSessionId, rowKey: revealRowKey } : null,
      });
      reveal(workspaceId, (workbench) => openTab(
        workbench,
        BOARD_TAB_ID,
        () => ({ id: BOARD_TAB_ID, kind: "background-tasks", title: "后台任务", ...view() }),
        (tab) => ({ ...tab, ...view() }),
      ));
    },
    setBoardFocus: (workspaceId, focus) => update(workspaceId, (workbench) => updateBoard(workbench, { focus })),
    consumeBoardReveal: (workspaceId) => update(workspaceId, (workbench) => updateBoard(workbench, { reveal: null })),
    openConfigurationProposal: (workspaceId, { sessionId, toolCallId, title }) => reveal(workspaceId, (workbench) => openTab(
      workbench,
      proposalTabId(sessionId, toolCallId),
      () => ({ id: proposalTabId(sessionId, toolCallId), kind: "configuration-proposal", sessionId, toolCallId, title }),
    )),
    activateTab: (workspaceId, activeTabId) => update(workspaceId, (workbench) => ({ ...workbench, activeTabId })),
    closeTab: (workspaceId, tabId) => update(workspaceId, (workbench) => withoutTabs(workbench, (tab) => tab.id === tabId)),
    forgetWorkspace: (workspaceId) => set((state) => {
      const byWorkspace = { ...state.byWorkspace };
      delete byWorkspace[workspaceId];
      return { byWorkspace };
    }),
    forgetSessions: (sessionIds) => set((state) => ({
      byWorkspace: Object.fromEntries(Object.entries(state.byWorkspace).map(([workspaceId, workbench]) => [
        workspaceId,
        leaveDeletedFocus(withoutTabs(workbench, (tab) => tab.kind === "configuration-proposal" && sessionIds.includes(tab.sessionId)), sessionIds),
      ])),
    })),
  };
});

/** 当前工作区的工作台；没有工作区或尚未打开过时为空工作台（稳定引用）。 */
export function useWorkspaceWorkbench(workspaceId: number | null): WorkspaceWorkbench {
  return useWorkbenchStore((state) => workspaceId === null ? EMPTY_WORKSPACE_WORKBENCH : state.byWorkspace[workspaceId] ?? EMPTY_WORKSPACE_WORKBENCH);
}
