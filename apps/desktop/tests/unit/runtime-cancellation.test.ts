import { beforeEach, describe, expect, it } from "vitest";
import { sessionRemoval } from "@/lib/removal/removal-registry";
import { backgroundTarget, beginCommand, commandPending, decisionTarget, finishCommand, markSessionRequestsUnsynced, reconcileCommands, reconcileSessionStatuses, releaseCommandObservation, stopTarget, useCommandRequests } from "@/lib/assistant/command-request-store";
import { activity } from "./transport-fixtures";

const current = () => useCommandRequests.getState().sessions[1];
beforeEach(() => sessionRemoval.removed([1]));

describe("跨界面的请求生命周期", () => {
  it("已发信号的停止保持到 canonical 落定，并跨挂载去重", () => {
    reconcileCommands(1, activity(7, "running"));
    const request = beginCommand(1, "session")!;
    finishCommand(1, "session", request, "accepted");
    expect(current()?.session?.phase).toBe("syncing");
    expect(beginCommand(1, "session")).toBeNull();
    reconcileCommands(1, activity(7, "cancelled"));
    expect(current()?.session).toBeUndefined();
  });

  it("停下后新开的运行与迟到的 HTTP 响应不能复活旧的「停止中」", () => {
    reconcileCommands(1, activity(7, "running"));
    const request = beginCommand(1, "session")!;
    reconcileCommands(1, activity(7, "cancelled"));
    reconcileCommands(1, activity(8, "running"));
    finishCommand(1, "session", request, "accepted");
    expect(current()?.session).toBeUndefined();
  });

  it("对话订阅断开时只把这个 Session 的停止转为待确认", () => {
    reconcileCommands(1, activity(7, "running"));
    reconcileCommands(2, activity(3, "running"));
    beginCommand(1, "session");
    beginCommand(2, "session");
    markSessionRequestsUnsynced(1);
    expect(current()?.session?.error).toContain("待确认");
    expect(useCommandRequests.getState().sessions[2]?.session?.error).toBeNull();
    sessionRemoval.removed([2]);
  });

  it("结果未知可以重试，旧请求的 HTTP 结果被忽略", () => {
    const first = beginCommand(1, "session")!;
    finishCommand(1, "session", first, "unknown", "未能确认");
    expect(commandPending(current()?.session)).toBe(false);
    const retry = beginCommand(1, "session")!;
    finishCommand(1, "session", first, "accepted");
    expect(current()?.session?.token).toBe(retry.token);
  });

  it("结果未知的决定同样可以重试：后端判重，重复提交只会 409", () => {
    const target = decisionTarget("c");
    const first = beginCommand(1, target)!;
    finishCommand(1, target, first, "unknown", "未能确认");
    expect(commandPending(current()?.[target])).toBe(false);
    expect(beginCommand(1, target)).not.toBeNull();
  });

  it("全局 Session 终态能收尾卡片已卸载的子 Session 停止", () => {
    const request = beginCommand(1, "session")!;
    reconcileSessionStatuses({ 1: { executionStatus: "completed", awaitingDecisions: 0, awaitingApprovals: 0, unread: false } });
    reconcileSessionStatuses({ 1: { executionStatus: "running", awaitingDecisions: 0, awaitingApprovals: 0, unread: false } });
    finishCommand(1, "session", request, "accepted");
    expect(current()?.session).toBeUndefined();
  });

  it("状态流丢失后不再声称可能已是新 Run 的 Session 正在停止", () => {
    const request = beginCommand(1, "session")!;
    markSessionRequestsUnsynced();
    finishCommand(1, "session", request, "accepted");
    expect(current()?.session?.error).toContain("待确认");
    expect(commandPending(current()?.session)).toBe(false);
  });

  // 目的：回合按对话订阅渲染；潜在缺陷：应用级状态流先到，提前清掉「停止中」，回合还在 running，旧文案被顶回来。
  it("被对话订阅观察的 Session 只认订阅：状态流的终态与断开都不碰它的停止", () => {
    reconcileCommands(1, activity(7, "running"));
    const stop = beginCommand(1, "session")!;
    finishCommand(1, "session", stop, "accepted");
    reconcileSessionStatuses({ 1: { executionStatus: "cancelled", awaitingDecisions: 0, awaitingApprovals: 0, unread: false } });
    expect(current()?.session?.phase).toBe("syncing");
    markSessionRequestsUnsynced();
    expect(current()?.session?.error).toBeNull();
    reconcileCommands(1, activity(7, "cancelled"));
    expect(current()?.session).toBeUndefined();
  });

  it("HTTP 完成时用已观察到的事实收尾，不再等下一帧", () => {
    reconcileCommands(1, activity(7, "completed"));
    const request = beginCommand(1, "session")!;
    finishCommand(1, "session", request, "accepted");
    expect(current()?.session).toBeUndefined();
  });

  it("离开 Session 后旧事实失效，别处发起的停止不被它提前收尾", () => {
    reconcileCommands(1, activity(7, "completed"));
    releaseCommandObservation(1);
    const stop = beginCommand(1, "session")!;
    finishCommand(1, "session", stop, "accepted");
    expect(current()?.session?.phase).toBe("syncing");
    reconcileSessionStatuses({ 1: { executionStatus: "completed", awaitingDecisions: 0, awaitingApprovals: 0, unread: false } });
    expect(current()?.session).toBeUndefined();
  });
});

describe("同一调用的不同操作互不占用", () => {
  it("转后台在途时停止仍能发起，反之亦然", () => {
    expect(beginCommand(1, backgroundTarget("c"))).not.toBeNull();
    expect(beginCommand(1, stopTarget("c"))).not.toBeNull();
    expect(beginCommand(1, decisionTarget("c"))).not.toBeNull();
  });

  it("一种操作的状态不影响另一种的显示", () => {
    const stop = beginCommand(1, stopTarget("c"))!;
    finishCommand(1, stopTarget("c"), stop, "unknown", "停止未能确认");
    expect(current()?.[stopTarget("c")]?.error).toBe("停止未能确认");
    expect(current()?.[backgroundTarget("c")]).toBeUndefined();
  });

  it("被拒绝的调用级命令立即释放，可以再次发起", () => {
    const target = backgroundTarget("c");
    const request = beginCommand(1, target)!;
    finishCommand(1, target, request, "rejected");
    expect(current()?.[target]).toBeUndefined();
  });

  it("迟到的响应不能覆盖同一操作的新请求", () => {
    const target = stopTarget("c");
    const first = beginCommand(1, target)!;
    finishCommand(1, target, first, "unknown", "未能确认");
    const retry = beginCommand(1, target)!;
    finishCommand(1, target, first, "rejected");
    expect(current()?.[target]?.token).toBe(retry.token);
  });
});
