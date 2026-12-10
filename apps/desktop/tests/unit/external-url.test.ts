import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  showMessageBox: vi.fn<(options: { message: string }) => Promise<{ response: number }>>(async () => ({ response: 0 })),
}));
vi.mock("electron", () => ({ shell: { openExternal: electron.openExternal }, dialog: { showMessageBox: electron.showMessageBox } }));
const log = vi.hoisted(() => vi.fn());
vi.mock("@/electron/main/desktop-log", () => ({ logDesktopEvent: log }));

import { isExternalUrl, openExternalUrl } from "@/electron/main/external-url";

afterEach(() => void vi.clearAllMocks());

describe("交给默认浏览器或邮件应用", () => {
  it("网页与邮件地址直接打开，不询问", async () => {
    electron.openExternal.mockResolvedValue();
    for (const url of ["https://example.com/a", "http://localhost:5173", "mailto:a@example.com"]) {
      await openExternalUrl(url, undefined);
      expect(electron.openExternal).toHaveBeenLastCalledWith(url);
    }
    expect(electron.showMessageBox).not.toHaveBeenCalled();
  });

  // 潜在缺陷：地址来自模型或网页，其他协议会启动本机程序或打开本机文件。
  it("其他协议与不是地址的文字一律拦下并留下日志", async () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "vscode://x", "about:blank", "不是地址", ""]) {
      expect(isExternalUrl(url)).toBe(false);
      await openExternalUrl(url, undefined);
    }
    expect(electron.openExternal).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(([, , event]) => event === "external_url_blocked")).toHaveLength(6);
  });

  // 潜在缺陷：系统没有能打开它的应用时静默失败，用户只看到点了没反应。
  it("系统打不开时告诉用户", async () => {
    electron.openExternal.mockRejectedValue(new Error("no handler"));
    await openExternalUrl("mailto:a@example.com", undefined);
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("WARNING", expect.any(String), "external_url_failed", expect.anything(), expect.any(Error));
  });
});

// 外链出口只有一处：别处直接调用 `shell.openExternal` 会绕过协议白名单，或再长出一份对不齐的。
it("宿主只经 external-url.ts 打开外部地址", () => {
  const root = path.resolve(__dirname, "../../electron");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : full.endsWith(".ts") ? [full] : [];
  });
  const callers = files(root).filter((file) => /\bopenExternal\b/.test(readFileSync(file, "utf8"))).map((file) => path.relative(root, file).split(path.sep).join("/"));
  expect(callers).toEqual(["main/external-url.ts"]);
});
