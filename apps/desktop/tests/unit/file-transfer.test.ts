import { afterEach, describe, expect, it, vi } from "vitest";

import type { CosirHost } from "@/electron/shared/host-contract";

const notify = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify }));
const log = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: log }));

/**
 * 渲染侧与系统互通的出口（`lib/desktop-host/file-transfer.ts`）：结果提示与失败日志在这一处做完。
 * 潜在缺陷：取消另存为也弹「已保存」、失败只在控制台、没有宿主时界面给出点了没反应的入口、拖动不拦截页面自己的拖动。
 */
async function load(host: Partial<CosirHost> | null) {
  vi.resetModules();
  vi.stubGlobal("window", host ? { cosirHost: host } : {});
  return import("@/lib/desktop-host/file-transfer");
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("与系统互通的渲染侧出口", () => {
  it("没有宿主时都不可用，调用什么也不做", async () => {
    const transfer = await load(null);
    expect([transfer.canCopyFiles(), transfer.canSaveAs(), transfer.canDragOut()]).toEqual([false, false, false]);
    const event = { preventDefault: vi.fn() };
    transfer.startFileDrag(event as never, ["/a.txt"]);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("复制文件：成功提示「已复制文件」，失败提示并记日志", async () => {
    const copy = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("文件已不存在"));
    const transfer = await load({ platform: "darwin", files: { copy } as never });
    expect(transfer.canCopyFiles()).toBe(true);
    transfer.copyFilesToClipboard(["/a.txt"], { source: "test" });
    await settle();
    expect(copy).toHaveBeenCalledWith(["/a.txt"]);
    expect(notify.success).toHaveBeenCalledWith("已复制文件");
    transfer.copyFilesToClipboard(["/gone.txt"], { source: "test" });
    await settle();
    expect(notify.error).toHaveBeenCalledWith("无法复制文件", expect.objectContaining({ error: expect.anything() }));
    expect(log).toHaveBeenCalledWith("WARNING", "file_copy_failed", expect.any(String), expect.objectContaining({ data: { source: "test", count: 1 } }));
  });

  it("另存为：成功提示位置并可在文件管理器中显示，取消不提示", async () => {
    const reveal = vi.fn(async () => undefined);
    const saveAs = vi.fn().mockResolvedValueOnce("/Users/me/Downloads/a.txt").mockResolvedValueOnce(null);
    const transfer = await load({ platform: "darwin", files: { saveAs, reveal } as never });
    transfer.saveAs({ path: "/w/a.txt" }, { source: "test" });
    await settle();
    expect(notify.success).toHaveBeenCalledWith("已保存到 /Users/me/Downloads/a.txt", { action: expect.objectContaining({ label: "在访达中显示" }) });
    notify.success.mock.calls[0]![1].action.onClick();
    expect(reveal).toHaveBeenCalledWith("/Users/me/Downloads/a.txt");
    transfer.saveAs({ bytes: new Uint8Array([1]), name: "a.png" }, { source: "test" });
    await settle();
    expect(notify.success).toHaveBeenCalledTimes(1);
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("拖出：拦下页面自己的拖动，交宿主发起系统拖动", async () => {
    const startDrag = vi.fn();
    const transfer = await load({ platform: "linux", files: { startDrag } as never });
    const event = { preventDefault: vi.fn() };
    transfer.startFileDrag(event as never, ["/a.txt", "/b"]);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(startDrag).toHaveBeenCalledWith(["/a.txt", "/b"]);
  });
});
