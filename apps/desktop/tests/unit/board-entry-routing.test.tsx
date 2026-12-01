import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));
const fake = vi.hoisted(() => ({ sessionType: "delegated", notified: [] as string[] }));
vi.mock("@/lib/api/workspaces", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/workspaces")>(),
  getSession: async (sessionId: number) => ({ session_id: sessionId, session_type: fake.sessionType }),
}));
vi.mock("@/lib/notify", () => ({ notify: { error: (message: string) => fake.notified.push(message) } }));

import { useOpenSession } from "@/components/links/use-open-session";
import type { BackgroundTaskEntry } from "@/lib/assistant/contract";
import { useDockStore } from "@/lib/layout/dock-store";
import { useWorkbenchActions, WorkbenchProvider } from "@/lib/workbench/workbench-context";
import { useWorkbenchStore } from "@/lib/workbench/workbench-store";
import type { WorkbenchBackgroundTasksTab } from "@/lib/workbench/workbench-tab-types";

/** 服务端渲染一次，拿出 hook 给的回调（回调只读 store，不依赖挂载）。 */
function capture<T>(useValue: () => T, wrap: (node: React.ReactNode) => React.ReactNode = (node) => node): T {
  let value: T | undefined;
  function Probe() { value = useValue(); return null; }
  renderToStaticMarkup(<MemoryRouter>{wrap(<Probe />)}</MemoryRouter>);
  return value as T;
}
const inWorkbench = (node: React.ReactNode) => <WorkbenchProvider workspaceId={7} boardSessionId={42}>{node}</WorkbenchProvider>;
const board = () => useWorkbenchStore.getState().byWorkspace[7]?.tabs[0] as WorkbenchBackgroundTasksTab | undefined;

beforeEach(() => {
  useWorkbenchStore.setState({ byWorkspace: {} });
  useDockStore.setState({ panel: null, maximized: false });
  fake.notified.length = 0;
  fake.sessionType = "delegated";
});

describe("看板条目的去处", () => {
  // 目的：同一条目从时间线、侧栏点进去去处一样；潜在缺陷：子 Agent 只被定位在列表里，还把正在看的子会话视图踢回列表。
  it("子 Agent 进子会话视图，后台命令回到列表定位，都绑在聚焦会话上", () => {
    const open = capture(() => useWorkbenchActions()?.openBoardEntry, inWorkbench)!;
    const child: BackgroundTaskEntry = { kind: "session", turn: 1, inherited: false, toolCallId: "d1", label: "审查代码", status: null, startedAt: null, endedAt: null, sessionId: 501, outstanding: false, subtasks: [] };
    open(child);
    expect(board()).toMatchObject({ focus: { ownerSessionId: 42, sessionId: 501, title: "审查代码" }, reveal: null });
    const own: BackgroundTaskEntry = { kind: "command", turn: 1, inherited: false, toolCallId: "c1", label: "make", status: "running", startedAt: "2026-01-01", endedAt: null, sessionId: null, outstanding: null, subtasks: null };
    open(own);
    expect(board()).toMatchObject({ focus: null, reveal: { ownerSessionId: 42, rowKey: "command:42:c1" } });
    // 子项里孙会话的命令：调用 id 只在会话内唯一，定位带上所属会话。
    open({ kind: "command", sessionId: 77, toolCallId: "c1" });
    expect(board()).toMatchObject({ focus: null, reveal: { ownerSessionId: 42, rowKey: "command:77:c1" } });
  });

  it("工作台没绑定工作区时不给入口", () => {
    expect(capture(() => useWorkbenchActions())).toBeNull();
  });
});

describe("打开另一个会话", () => {
  it("委派会话进看板的子会话视图", async () => {
    await capture(() => useOpenSession(), inWorkbench)(501, "审查代码");
    expect(board()?.focus).toMatchObject({ sessionId: 501 });
  });

  // 目的：铺满的工作台里点开侧栏会话要看得到它；潜在缺陷：路由换了，主区仍被铺满的面板盖住。
  it("跳到侧栏会话时先还原铺满的停靠面板", async () => {
    fake.sessionType = "user";
    useDockStore.setState({ panel: "workbench", maximized: true });
    await capture(() => useOpenSession(), inWorkbench)(8, "另一段对话");
    expect(useDockStore.getState()).toMatchObject({ panel: "workbench", maximized: false });
  });

  // 目的：不静默无效（AGENTS.md「禁止的写法」）；潜在缺陷：工作台还没就绪时点了什么都不发生。
  it("工作台还没就绪时说明，不静默", async () => {
    await capture(() => useOpenSession())(501, "审查代码");
    expect(board()).toBeUndefined();
    expect(fake.notified).toEqual(["工作台尚未就绪，请稍后再试"]);
  });
});
