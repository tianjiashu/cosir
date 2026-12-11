import { beforeEach, describe, expect, it, vi } from "vitest";

const frontendLog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog }));
vi.mock("@/lib/browser/host-state-store", () => ({
  displayedBrowserTabIds: () => [],
  onBrowserTabsChange: () => () => {},
  useDisplayedBrowserTabs: () => [],
}));

import { beginCommand, reconcileCommands, useCommandRequests } from "@/lib/assistant/command-request-store";
import { readComposerDraft, saveComposerDraft, sessionDraftKey } from "@/lib/assistant/composer/composer-drafts";
import { useDisclosureStore } from "@/lib/assistant/turn/disclosure-store";
import { rememberedMessageHeight, rememberMessageHeight } from "@/lib/assistant/turn/message-height-cache";
import { useQuestionDraftStore } from "@/lib/assistant/turn/question-draft-store";
import { useBackgroundTasksStore } from "@/lib/background-tasks/background-tasks-store";
import { useBoardViewStore } from "@/lib/background-tasks/board-view-store";
import { setItemChecked, useProposalDraftStore } from "@/lib/configuration-proposal/proposal-draft-store";
import { useProposalMirrorStore } from "@/lib/configuration-proposal/proposal-session-mirror";
import { useContextUsageStore } from "@/lib/context-usage/context-usage-store";
import { useOutputsStore } from "@/lib/outputs/outputs-store";
import { useDockStore } from "@/lib/dock/dock-store";
import { WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { useFileBrowserStore, workspaceBrowserKey } from "@/lib/files/file-browser-store";
import { WorkspaceFileScope } from "@/lib/files/file-scope";
import { useReadingStateStore } from "@/lib/files/reading-state-store";
import { useModelSelectionStore } from "@/lib/model/model-selection-store";
import { usePinnedSessionsStore } from "@/lib/pinned-sessions-store";
import { sessionRemoval, workspaceRemoval } from "@/lib/removal/removal-registry";
import { useSessionStatusStore } from "@/lib/session-status/session-status-store";
import { parseSessionFeedFrame } from "@/lib/session-feed/use-session-feed";
import { useTerminalPanelStore } from "@/lib/terminal/terminal-panel-store";
import { usage } from "./transport-fixtures";

const STATUS = { executionStatus: null, awaitingDecisions: 0, awaitingApprovals: 0, unread: false };

/** 给一个会话在每个登记的 store 里都留下状态。 */
function touchSession(sessionId: number): void {
  useTerminalPanelStore.getState().setOpen(sessionId, true);
  useDockStore.getState().show(sessionId, WorkspaceFilesDockTab.KEY);
  useBoardViewStore.getState().open(sessionId, { revealRowKey: "row" });
  useBackgroundTasksStore.setState((state) => ({
    sessions: { ...state.sessions, [sessionId]: null },
    foregroundWaits: { ...state.foregroundWaits, [sessionId]: null },
    parts: { ...state.parts, [sessionId]: null },
  }));
  useOutputsStore.getState().sync(sessionId, []);
  useContextUsageStore.getState().sync(sessionId, { usage: usage({ input_tokens: 5 }), windowTotal: 10 });
  rememberMessageHeight(sessionId, 600, "m1", 120);
  beginCommand(sessionId, "session");
  reconcileCommands(sessionId, null);
  setItemChecked(sessionId, "call", "item", false);
  useProposalMirrorStore.setState((state) => ({ sessions: { ...state.sessions, [sessionId]: null } }));
  useQuestionDraftStore.setState((state) => ({ sessions: { ...state.sessions, [sessionId]: {} } }));
  useModelSelectionStore.getState().choose({ sessionId, workspaceId: 1 }, { modelConfigId: "c/m", reasoningEffort: null });
  usePinnedSessionsStore.getState().setPinned(sessionId, true);
  useDisclosureStore.getState().set(sessionId, "fork-history", true);
  useDisclosureStore.getState().setTerminalPosition(sessionId, "call", 3);
  saveComposerDraft(sessionDraftKey(sessionId), { text: "草稿", attachments: [] });
  useSessionStatusStore.getState().merge({ [sessionId]: STATUS });
}

/** 这个会话在各 store 里还剩什么（键为登记名）；全部释放时为空数组。 */
function leftovers(sessionId: number): string[] {
  const held: Record<string, boolean> = {
    "terminal-panel": sessionId in useTerminalPanelStore.getState().bySession,
    dock: sessionId in useDockStore.getState().bySession,
    "board-view": sessionId in useBoardViewStore.getState().bySession,
    "background-tasks": [useBackgroundTasksStore.getState().sessions, useBackgroundTasksStore.getState().foregroundWaits, useBackgroundTasksStore.getState().parts]
      .some((table) => sessionId in table),
    outputs: sessionId in useOutputsStore.getState().sessions,
    "context-usage": sessionId in useContextUsageStore.getState().sessions,
    "message-heights": rememberedMessageHeight(sessionId, 600, "m1") !== undefined,
    "command-requests": sessionId in useCommandRequests.getState().sessions,
    "proposal-drafts": sessionId in useProposalDraftStore.getState().sessions,
    "proposal-mirror": sessionId in useProposalMirrorStore.getState().sessions,
    "question-drafts": sessionId in useQuestionDraftStore.getState().sessions,
    "model-selection": sessionId in useModelSelectionStore.getState().sessions,
    "pinned-sessions": usePinnedSessionsStore.getState().ids.includes(sessionId),
    disclosure: sessionId in useDisclosureStore.getState().sessions || sessionId in useDisclosureStore.getState().terminalPositions,
    "composer-drafts": readComposerDraft(sessionDraftKey(sessionId)) !== undefined,
    "session-status": sessionId in useSessionStatusStore.getState().sessions,
  };
  return Object.entries(held).filter(([, present]) => present).map(([owner]) => owner);
}

const ALL_OWNERS = [
  "terminal-panel", "dock", "board-view", "background-tasks", "outputs", "context-usage", "message-heights", "command-requests",
  "proposal-drafts", "proposal-mirror", "question-drafts", "model-selection", "pinned-sessions", "disclosure",
  "composer-drafts", "session-status",
];

function releaseLog() {
  const calls = frontendLog.mock.calls.filter(([, event]) => event === "session_state_released");
  return calls.map(([, , , options]) => (options as { data: Record<string, unknown> }).data);
}

beforeEach(() => {
  sessionRemoval.removed([7, 8, 12, 30]);
  workspaceRemoval.removed([1, 2, 3]);
  frontendLog.mockClear();
});

// 目的：删除会话后，按会话存放的前端状态由各 store 自己登记的释放一次清干净；潜在缺陷：删除动作点名的清单漏掉
// 某个 store（提问草稿、提议镜像曾从不释放），或只认得侧栏上看得见的会话。
describe("sessionRemoval", () => {
  it("删除帧：点名的会话在全部登记的 store 里释放，其他会话不动，只记一条日志", () => {
    touchSession(7);
    touchSession(8);
    expect(leftovers(7)).toEqual(ALL_OWNERS);

    sessionRemoval.removed([7]);

    expect(leftovers(7)).toEqual([]);
    expect(leftovers(8)).toEqual(ALL_OWNERS);
    const logs = releaseLog();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ source: "removed", removedCount: 1, releasedCount: 1 });
    expect([...(logs[0].owners as string[])].sort()).toEqual([...ALL_OWNERS].sort());
  });

  it("整表帧：不在清单里且不大于最大 id 的释放；比清单新的会话（id 更大）保留", () => {
    touchSession(7);
    touchSession(8);
    touchSession(30);

    sessionRemoval.reconcile([8, 12], "full");

    expect(leftovers(7)).toEqual([]);
    expect(leftovers(8)).toEqual(ALL_OWNERS);
    expect(leftovers(30)).toEqual(ALL_OWNERS);
    expect(releaseLog()).toEqual([expect.objectContaining({ source: "full", presentCount: 2, releasedCount: 1 })]);
  });

  it("空的整表帧无从判断，不清理也不记日志", () => {
    touchSession(7);
    sessionRemoval.reconcile([], "full");
    expect(leftovers(7)).toEqual(ALL_OWNERS);
    expect(releaseLog()).toEqual([]);
  });

  it("没有可释放的整表帧不写 store、不记日志（整表会周期性到达）", () => {
    touchSession(8);
    const before = useTerminalPanelStore.getState().bySession;
    sessionRemoval.reconcile([8], "full");
    expect(useTerminalPanelStore.getState().bySession).toBe(before);
    expect(releaseLog()).toEqual([]);
  });

  it("提议镜像：释放后离开会话页的 sync(null) 不把键写回来", () => {
    touchSession(7);
    sessionRemoval.removed([7]);
    useProposalMirrorStore.getState().sync(7, null, null);
    expect(7 in useProposalMirrorStore.getState().sessions).toBe(false);
  });
});

// 目的：工作区级状态按目录的工作区列表对账；潜在缺陷：删除工作区只清了删除动作知道的那一份，或把比列表新的工作区当成已删除。
describe("workspaceRemoval", () => {
  function touchWorkspace(workspaceId: number): void {
    useFileBrowserStore.getState().open(workspaceBrowserKey(workspaceId), "main.py");
    useReadingStateStore.getState().position(WorkspaceFileScope.of(workspaceId, `/ws/${workspaceId}`).source("main.py"), { offset: 3 });
    useModelSelectionStore.getState().choose({ sessionId: 100 + workspaceId, workspaceId }, { modelConfigId: "c/m", reasoningEffort: null });
  }
  function held(workspaceId: number): string[] {
    const fileKey = WorkspaceFileScope.of(workspaceId, `/ws/${workspaceId}`).source("main.py").key;
    return [
      workspaceBrowserKey(workspaceId) in useFileBrowserStore.getState().byKey ? "file-browser" : null,
      fileKey in useReadingStateStore.getState().positions ? "reading-state" : null,
      workspaceId in useModelSelectionStore.getState().workspaces ? "model-selection" : null,
    ].filter((owner): owner is string => owner !== null);
  }

  it("目录对账：不在列表里且不大于最大 id 的工作区释放，更新的保留", () => {
    touchWorkspace(1);
    touchWorkspace(2);
    touchWorkspace(3);
    workspaceRemoval.reconcile(new Set([2]), "catalog");
    expect(held(1)).toEqual([]);
    expect(held(2)).toEqual(["file-browser", "reading-state", "model-selection"]);
    expect(held(3)).toEqual(["file-browser", "reading-state", "model-selection"]);
    sessionRemoval.removed([101, 102, 103]);
  });

  it("空的工作区列表不清理", () => {
    touchWorkspace(1);
    workspaceRemoval.reconcile([], "catalog");
    expect(held(1)).toEqual(["file-browser", "reading-state", "model-selection"]);
    sessionRemoval.removed([101]);
  });
});

describe("session feed removed frame", () => {
  it("删除帧带实际删除的 Session id", () => {
    expect(parseSessionFeedFrame({ type: "removed", sessionIds: [3, 4] })).toEqual({ type: "removed", sessionIds: [3, 4] });
    expect(() => parseSessionFeedFrame({ type: "removed" })).toThrow();
    expect(() => parseSessionFeedFrame({ type: "removed", sessionIds: ["3"] })).toThrow();
    expect(() => parseSessionFeedFrame({ type: "removed", sessionIds: [0] })).toThrow();
  });
});
