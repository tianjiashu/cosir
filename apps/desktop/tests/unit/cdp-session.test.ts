import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { CdpSession } from "@/electron/main/browser/cdp-session";

/**
 * 网页替身：原生命令永不返回，与 Electron 对崩溃页面的实测行为一致（在途的、崩溃后才发的命令都挂到下一次导航），
 * 能不能及时结束全看 `CdpSession` 的闸门。
 */
function fakeContents() {
  let crashed = false;
  const contents = Object.assign(new EventEmitter(), {
    isCrashed: () => crashed,
    debugger: { sendCommand: vi.fn(() => new Promise(() => undefined)), attach: vi.fn(), on: vi.fn() },
  });
  const crash = () => {
    crashed = true;
    contents.emit("render-process-gone", {}, { reason: "crashed" });
  };
  const reload = () => { crashed = false; };
  return { contents, crash, reload };
}

const session = (contents: ReturnType<typeof fakeContents>["contents"]) => {
  const cdp = new CdpSession(contents as never, () => null, () => undefined);
  cdp.attach();
  return cdp;
};
const crashedError = expect.objectContaining({ code: "PAGE_CRASHED" });

describe("CdpSession 的渲染进程崩溃闸门", () => {
  // 潜在缺陷：崩溃后、事件到达前发出的命令（几毫秒的窗口）或事件之后发出的命令挂满时限，报成 PAGE_UNRESPONSIVE。
  it("已崩溃时新发的命令立即以 PAGE_CRASHED 失败，不派发原生命令", async () => {
    const { contents, crash } = fakeContents();
    const cdp = session(contents);
    crash();
    await expect(cdp.send("Page.getLayoutMetrics")).rejects.toEqual(crashedError);
    await expect(cdp.send("Input.setInterceptDrags", {}, { browserSide: true })).rejects.toEqual(crashedError);
    expect(contents.debugger.sendCommand).not.toHaveBeenCalled();
  });

  // 潜在缺陷：在途命令（含浏览器进程作答的收尾命令）与加载等待挂到时限，修改操作因此拿不回槽位。
  it("渲染进程没了时在途命令立即以 PAGE_CRASHED 结束，等待随之中止；换上新进程后照常", async () => {
    const { contents, crash, reload } = fakeContents();
    const cdp = session(contents);
    const waiting = cdp.interruptedSignal;
    const page = cdp.send("Runtime.evaluate", { expression: "x" });
    const browserSide = cdp.send("Input.setInterceptDrags", {}, { browserSide: true });

    crash();
    await expect(page).rejects.toEqual(crashedError);
    await expect(browserSide).rejects.toEqual(crashedError);
    expect(waiting.reason).toEqual(crashedError);

    reload();
    expect(cdp.interruptedSignal.aborted).toBe(false);
    contents.debugger.sendCommand.mockResolvedValueOnce({ ok: true });
    await expect(cdp.send("Page.getLayoutMetrics")).resolves.toEqual({ ok: true });
  });

  it("弹窗打断只结束经页面作答的命令，浏览器进程作答的照常等回复", async () => {
    const { contents } = fakeContents();
    let reply!: (value: unknown) => void;
    contents.debugger.sendCommand
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
    const cdp = session(contents);
    const page = cdp.send("Runtime.evaluate", { expression: "x" });
    const browserSide = cdp.send("Input.setInterceptDrags", {}, { browserSide: true });
    const paused = Object.assign(new Error("paused"), { code: "DIALOG_OPEN" });

    cdp.interrupt(paused as never);
    await expect(page).rejects.toBe(paused);
    reply("done");
    await expect(browserSide).resolves.toBe("done");
  });
});
