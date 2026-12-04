import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionRemoval, workspaceRemoval } from "@/lib/removal/removal-registry";

const frontendLog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog }));

import { useDockStore } from "@/lib/dock/dock-store";
import { LocalFolderDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { localBrowserKey, useFileBrowserStore, workspaceBrowserKey } from "@/lib/files/file-browser-store";

const browsers = () => useFileBrowserStore.getState();
const dock = () => useDockStore.getState();
/** 按 `useOpenLocalPath` 的顺序开一个本机标签：同一同步段里先建浏览状态、再放进会话的标签组。 */
const openLocalTab = (sessionId: number, tabId: string, root: string) => {
  browsers().create(localBrowserKey(tabId), root);
  dock().show(sessionId, LocalFolderDockTab.keyOf(tabId));
};

beforeEach(() => {
  useDockStore.setState({ open: false, maximized: false, bySession: {} });
  useFileBrowserStore.setState({ byKey: {} });
  frontendLog.mockClear();
});

// 目的：本机浏览状态与它的标签同生同死，「有哪些本机标签」只看停靠区；潜在缺陷：只有标签条的关闭按钮释放，
// 删除会话、崩溃兜底关闭、删除工作区都把浏览状态留在内存里。
describe("本机浏览器按停靠区对账释放", () => {
  it("create 与 show 在同一同步段：刚建的浏览状态不被对账丢掉", () => {
    openLocalTab(1, "a", "/Users/me/notes");
    // 再来一次停靠区写入，确认对账认得它被引用。
    dock().show(1, WorkspaceFilesDockTab.KEY);
    expect(browsers().byKey[localBrowserKey("a")]?.root).toBe("/Users/me/notes");
  });

  it("删除会话后释放它的本机标签", () => {
    openLocalTab(42, "a", "/Users/me/notes");
    sessionRemoval.removed([42]);
    expect(browsers().byKey[localBrowserKey("a")]).toBeUndefined();
  });

  it("崩溃兜底的「关闭这个标签」只关停靠区，浏览状态随之释放", () => {
    openLocalTab(1, "a", "/Users/me/notes");
    openLocalTab(1, "b", "/tmp");
    dock().close(1, LocalFolderDockTab.keyOf("a"));
    expect(browsers().byKey[localBrowserKey("a")]).toBeUndefined();
    expect(browsers().byKey[localBrowserKey("b")]?.root).toBe("/tmp");
  });

  it("删除工作区：会话的本机标签随停靠区释放，工作区浏览器随 workspaceRemoval 释放", () => {
    openLocalTab(1, "a", "/Users/me/notes");
    openLocalTab(2, "b", "/tmp");
    browsers().open(workspaceBrowserKey(7), "src/a.ts");
    // 与 `useWorkspaceActions` 删除工作区的顺序一致。
    sessionRemoval.removed([1, 2]);
    workspaceRemoval.removed([7]);
    expect(browsers().byKey).toEqual({});
  });

  it("同一 id 被两个会话引用时，关掉其中一个不释放", () => {
    openLocalTab(1, "a", "/Users/me/notes");
    dock().show(2, LocalFolderDockTab.keyOf("a"));
    dock().close(1, LocalFolderDockTab.keyOf("a"));
    expect(browsers().byKey[localBrowserKey("a")]?.root).toBe("/Users/me/notes");
    sessionRemoval.removed([2]);
    expect(browsers().byKey[localBrowserKey("a")]).toBeUndefined();
  });
});

// 目的：本机键缺失时不按工作区根 `""` 现建；潜在缺陷：释放后的迟到写入造出根为 `""` 的本机浏览器（后端 400），且无声无息。
describe("写入缺失的浏览器", () => {
  it("本机键不现建，记 WARNING", () => {
    const key = localBrowserKey("gone");
    browsers().open(key, "/Users/me/notes/a.md");
    browsers().patch(key, { treeWidth: 300 });
    expect(browsers().byKey[key]).toBeUndefined();
    expect(frontendLog).toHaveBeenCalledWith("WARNING", "local_file_browser_write_dropped", expect.any(String), { data: { key } });
    expect(frontendLog).toHaveBeenCalledTimes(2);
  });

  it("工作区键按根 \"\" 现建，不记日志", () => {
    browsers().open(workspaceBrowserKey(7), "src/a.ts");
    expect(browsers().byKey[workspaceBrowserKey(7)]).toMatchObject({ root: "", current: "src/a.ts" });
    expect(frontendLog).not.toHaveBeenCalled();
  });
});
