import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));
const fake = vi.hoisted(() => ({ sessionType: "delegated", notified: [] as string[] }));
vi.mock("@/lib/api/sessions", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/sessions")>(),
  getSession: async (sessionId: number) => ({ session_id: sessionId, session_type: fake.sessionType }),
}));
vi.mock("@/lib/notify", () => ({ notify: { error: (message: string) => fake.notified.push(message) } }));

import { useOpenSession } from "@/components/links/use-open-session";
import type { BackgroundTaskEntry } from "@/lib/assistant/contract";
import { useBoardViewStore } from "@/lib/background-tasks/board-view-store";
import { DockActionsProvider, useDockActions } from "@/lib/dock/dock-actions-context";
import { useDockStore } from "@/lib/dock/dock-store";

/** 服务端渲染一次，拿出 hook 给的回调（回调只读 store，不依赖挂载）。 */
function capture<T>(useValue: () => T, wrap: (node: React.ReactNode) => React.ReactNode = (node) => node): T {
  let value: T | undefined;
  function Probe() { value = useValue(); return null; }
  renderToStaticMarkup(<MemoryRouter>{wrap(<Probe />)}</MemoryRouter>);
  return value as T;
}
const inSession = (node: React.ReactNode) => <DockActionsProvider sessionId={42}>{node}</DockActionsProvider>;
const board = () => useBoardViewStore.getState().bySession[42];

beforeEach(() => {
  useBoardViewStore.setState({ bySession: {} });
  useDockStore.setState({ open: false, maximized: false, bySession: {} });
  fake.notified.length = 0;
  fake.sessionType = "delegated";
});

describe("看板条目的去处", () => {
  // 目的：同一条目从时间线、侧栏点进去去处一样；潜在缺陷：子 Agent 只被定位在列表里，还把正在看的子会话详情踢回列表。
  it("子 Agent 进子会话详情，后台命令回到列表定位，都绑在聚焦会话上", () => {
    const open = capture(() => useDockActions()?.openBoardEntry, inSession)!;
    const child: BackgroundTaskEntry = { kind: "session", turn: 1, inherited: false, toolCallId: "d1", label: "审查代码", status: null, startedAt: null, endedAt: null, sessionId: 501, outstanding: false, subtasks: [] };
    open(child);
    expect(board()).toEqual({ focus: { sessionId: 501, title: "审查代码" }, reveal: null });
    expect(useDockStore.getState()).toMatchObject({ open: true, bySession: { 42: { active: "background-tasks" } } });
    const own: BackgroundTaskEntry = { kind: "command", turn: 1, inherited: false, toolCallId: "c1", label: "make", status: "running", startedAt: "2026-01-01", endedAt: null, sessionId: null, outstanding: null, subtasks: null };
    open(own);
    expect(board()).toEqual({ focus: null, reveal: "command:42:c1" });
    // 子项里孙会话的命令：调用 id 只在会话内唯一，定位带上所属会话。
    open({ kind: "command", sessionId: 77, toolCallId: "c1" });
    expect(board()).toEqual({ focus: null, reveal: "command:77:c1" });
  });

  it("没有聚焦会话时不给入口", () => {
    expect(capture(() => useDockActions())).toBeNull();
  });
});

describe("打开另一个会话", () => {
  it("委派会话进看板的子会话详情", async () => {
    await capture(() => useOpenSession(), inSession)(501, "审查代码");
    expect(board()?.focus).toMatchObject({ sessionId: 501 });
  });

  // 目的：铺满的停靠区里点开侧栏会话要看得到它；潜在缺陷：路由换了，主区仍被铺满的面板盖住。
  it("跳到侧栏会话时先还原铺满的停靠区", async () => {
    fake.sessionType = "user";
    useDockStore.setState({ open: true, maximized: true });
    await capture(() => useOpenSession(), inSession)(8, "另一段对话");
    expect(useDockStore.getState()).toMatchObject({ open: true, maximized: false });
  });

  // 目的：不静默无效（AGENTS.md「禁止的写法」）；潜在缺陷：没有聚焦会话时点了什么都不发生。
  it("没有聚焦会话时说明，不静默", async () => {
    await capture(() => useOpenSession())(501, "审查代码");
    expect(board()).toBeUndefined();
    expect(fake.notified).toEqual(["先打开一个会话，再查看子 Agent"]);
  });
});
