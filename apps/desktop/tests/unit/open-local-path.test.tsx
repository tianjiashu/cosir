import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));
const getFileEntry = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/workspace-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/workspace-files")>()),
  getFileEntry,
}));
// 聚焦会话在 `DockActionsProvider` 里随渲染更新，这里没有 DOM 渲染器，换成可切换的替身。
const focus = vi.hoisted(() => ({ sessionId: 1 as number | null }));
vi.mock("@/lib/dock/dock-actions-context", async () => {
  const { useDockStore } = await import("@/lib/dock/dock-store");
  const { LocalFolderDockTab } = await import("@/lib/dock/dock-tab");
  const actions = {
    sessionId: 1,
    isFocused: (sessionId: number) => focus.sessionId === sessionId,
    showLocalFolder: (tabId: string) => useDockStore.getState().show(focus.sessionId!, LocalFolderDockTab.keyOf(tabId)),
  };
  return { useDockActions: () => actions };
});

import { useOpenLocalPath, type LocalPathOpener } from "@/components/local-files/use-open-local-path";
import { useDockStore } from "@/lib/dock/dock-store";
import { LocalFolderDockTab } from "@/lib/dock/dock-tab";
import { useFileBrowserStore } from "@/lib/files/file-browser-store";
import { createQueryClient } from "@/lib/query/query-client";

function captureOpener(): LocalPathOpener {
  let opener: LocalPathOpener | null = null;
  function Probe() {
    opener = useOpenLocalPath();
    return null;
  }
  renderToStaticMarkup(<QueryClientProvider client={createQueryClient()}><Probe /></QueryClientProvider>);
  return opener!;
}

beforeEach(() => {
  focus.sessionId = 1;
  useDockStore.setState({ open: false, maximized: false, bySession: {} });
  useFileBrowserStore.setState({ byKey: {} });
});

// 目的：打开本机路径全程只认发起会话；潜在缺陷：等后端回答期间用户切到别的会话，发起会话的本机标签被挂进那个会话的标签组。
it("等待期间切换聚焦会话：本次导航作废，任一会话的标签组都不变", async () => {
  // 会话 1 已有一个以 /Users/x 为根的本机标签，会话 2 有自己的标签组。
  useFileBrowserStore.getState().create("local:existing", "/Users/x");
  useDockStore.getState().show(1, LocalFolderDockTab.keyOf("existing"));
  useDockStore.getState().show(2, LocalFolderDockTab.keyOf("existing"));
  const before = useDockStore.getState().bySession;
  let answer!: () => void;
  getFileEntry.mockImplementation((_scope: unknown, path: string) => new Promise((resolve) => {
    answer = () => resolve({ path, name: "a.md", kind: "file", symlink: false, hint: null });
  }));
  const opening = captureOpener()("/Users/x/a.md");
  await vi.waitFor(() => expect(getFileEntry).toHaveBeenCalled());
  focus.sessionId = 2;
  answer();
  await expect(opening).resolves.toBe("superseded");
  expect(useDockStore.getState().bySession).toBe(before);
  expect(useFileBrowserStore.getState().byKey["local:existing"].current).toBeNull();
});

it("聚焦会话没变时在发起会话里复用标签", async () => {
  useFileBrowserStore.getState().create("local:existing", "/Users/x");
  useDockStore.getState().show(1, LocalFolderDockTab.keyOf("existing"));
  getFileEntry.mockImplementation(async (_scope: unknown, path: string) => ({ path, name: "a.md", kind: "file", symlink: false, hint: null }));
  await expect(captureOpener()("/Users/x/a.md")).resolves.toBe("opened");
  expect(useDockStore.getState().bySession[1]?.order).toEqual([LocalFolderDockTab.keyOf("existing")]);
  expect(useFileBrowserStore.getState().byKey["local:existing"].current).toBe("/Users/x/a.md");
});
