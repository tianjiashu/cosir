import { describe, expect, it } from "vitest";

import type { BackgroundTaskEntry } from "@/lib/assistant/contract";
import { boardOwnsSession, type BoardItem, type BoardRowModel } from "@/lib/background-tasks/board-items";
import { forkBlocker } from "@/lib/session-fork/fork-readiness";

function command(turn: number, status: "running" | "completed"): BoardItem {
  const entry: BackgroundTaskEntry = { kind: "command", toolCallId: `c${turn}`, turn, inherited: false, label: "make", status, startedAt: "2026-01-01", endedAt: null, sessionId: null, outstanding: null, subtasks: null };
  const row: BoardRowModel = { kind: "command", key: `command:1:c${turn}`, sessionId: 1, toolCallId: `c${turn}`, label: "make", status, startedAt: "2026-01-01", endedAt: null, owner: null };
  return { entry, row, subtasks: [] };
}

function child(sessionId: number, inherited: boolean): BoardItem {
  const entry: BackgroundTaskEntry = { kind: "session", toolCallId: `d${sessionId}`, turn: 1, inherited, label: "子", status: inherited ? "completed" : null, startedAt: null, endedAt: null, sessionId, outstanding: false, subtasks: [] };
  const row: BoardRowModel = { kind: "session", key: `session:${sessionId}`, sessionId, toolCallId: `d${sessionId}`, label: "子", status: "completed", selfRunning: false, owner: null };
  return { entry, row, subtasks: [] };
}

describe("分叉可用性（与后端 ForkSource.require_settled 同一条规则的预判）", () => {
  // 目的：入口不隐藏、置灰说明原因；潜在缺陷：后面回合的工作挡住前面回合的分叉，或还在跑的工作被放行。
  it("截至这一回合交出去的工作还在跑才挡住；之后回合的工作不挡", () => {
    const items = [command(3, "running")];
    expect(forkBlocker(items, 3, false)).toBe("work_running");
    expect(forkBlocker(items, 2, false)).toBeNull();
    expect(forkBlocker([command(1, "completed")], 3, false)).toBeNull();
  });

  it("回复自己还在进行时先说回复", () => {
    expect(forkBlocker([command(1, "running")], 3, true)).toBe("reply_running");
  });
});

describe("子会话视图的停止归属", () => {
  // 目的：分叉里点不停来源的子 Agent；潜在缺陷：从分叉打开继承来的子 Agent 还能停掉原会话的工作。
  it("只管自己派生的子 Agent，继承来的只能看", () => {
    expect(boardOwnsSession([child(9, false)], 9)).toBe(true);
    expect(boardOwnsSession([child(9, true)], 9)).toBe(false);
    expect(boardOwnsSession([child(9, false)], 10)).toBe(false);
  });
});
