import { beforeEach, describe, expect, it } from "vitest";
import { useDockStore } from "@/lib/layout/dock-store";
import { useWorkbenchStore } from "@/lib/workbench/workbench-store";

const workbench = (workspaceId: number) => useWorkbenchStore.getState().byWorkspace[workspaceId];
const proposal = (sessionId: number, toolCallId: string) => ({ sessionId, toolCallId, title: "接入 GitHub MCP" });

describe("workbench store", () => {
  beforeEach(() => useWorkbenchStore.setState({ byWorkspace: {} }));

  it("按工作区分桶：切换工作区不影响另一个工作区的标签", () => {
    const store = useWorkbenchStore.getState();
    store.openBackgroundTasks(7, { ownerSessionId: 20 });
    store.openBackgroundTasks(7, { ownerSessionId: 20 });
    store.openConfigurationProposal(7, proposal(20, "call-1"));
    store.openConfigurationProposal(8, proposal(30, "call-1"));

    expect(workbench(7).tabs.map((tab) => tab.id)).toEqual(["background-tasks", "configuration-proposal:20:call-1"]);
    expect(workbench(8).tabs.map((tab) => tab.id)).toEqual(["configuration-proposal:30:call-1"]);
  });

  it("关闭标签时激活项落到相邻标签；关完后没有标签（面板随之不显示，见 useDockPanels）", () => {
    const store = useWorkbenchStore.getState();
    store.openConfigurationProposal(7, proposal(20, "a"));
    store.openConfigurationProposal(7, proposal(20, "b"));
    store.openBackgroundTasks(7, { ownerSessionId: 20 });
    store.activateTab(7, "configuration-proposal:20:b");
    store.closeTab(7, "configuration-proposal:20:b");
    expect(workbench(7).activeTabId).toBe("background-tasks");
    store.closeTab(7, "configuration-proposal:20:a");
    store.closeTab(7, "background-tasks");
    expect(workbench(7)).toMatchObject({ tabs: [], activeTabId: null });
  });

  it("同一个提议只开一个标签，再次打开只激活它", () => {
    const store = useWorkbenchStore.getState();
    store.openConfigurationProposal(7, proposal(20, "call-1"));
    store.openBackgroundTasks(7, { ownerSessionId: 20 });
    store.openConfigurationProposal(7, proposal(20, "call-1"));
    expect(workbench(7).tabs.map((tab) => tab.id)).toEqual(["configuration-proposal:20:call-1", "background-tasks"]);
    expect(workbench(7).activeTabId).toBe("configuration-proposal:20:call-1");
  });

  it("两个 Session 的同号调用各开各的标签", () => {
    const store = useWorkbenchStore.getState();
    store.openConfigurationProposal(7, proposal(20, "call_0"));
    store.openConfigurationProposal(7, proposal(21, "call_0"));
    expect(workbench(7).tabs.map((tab) => tab.id)).toEqual(["configuration-proposal:20:call_0", "configuration-proposal:21:call_0"]);
  });

  it("删除 Session 时移除属于它的配置变更标签、看板标签保留，未受影响的桶保持原引用，删除工作区时丢弃整个桶", () => {
    const store = useWorkbenchStore.getState();
    store.openBackgroundTasks(7, { ownerSessionId: 22 });
    store.openConfigurationProposal(7, proposal(20, "call-1"));
    store.openConfigurationProposal(8, proposal(31, "call-1"));
    const untouched = workbench(8);

    store.forgetSessions([20, 21]);
    expect(workbench(7).tabs.map((tab) => tab.id)).toEqual(["background-tasks"]);
    expect(workbench(8)).toBe(untouched);

    store.forgetWorkspace(7);
    expect(workbench(7)).toBeUndefined();
  });

  // 目的：打开标签就是要看它；潜在缺陷：标签加进去了，停靠区却还停在文件或浏览器面板。
  it("打开标签把停靠区切到工作台，激活与关闭不改动停靠区", () => {
    useDockStore.getState().show("browser");
    useWorkbenchStore.getState().openBackgroundTasks(7, { ownerSessionId: 21 });
    expect(useDockStore.getState().panel).toBe("workbench");
    useDockStore.getState().show("files");
    useWorkbenchStore.getState().closeTab(7, "background-tasks");
    expect(useDockStore.getState().panel).toBe("files");
  });
});
