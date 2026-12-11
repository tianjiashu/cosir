import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { openUserTab, reveal } = vi.hoisted(() => ({
  openUserTab: vi.fn<() => Promise<string>>(),
  reveal: vi.fn<() => Promise<void>>(),
}));
vi.mock("@/lib/browser/user-tab-commands", () => ({ openUserTab }));
vi.mock("@/lib/desktop-host", () => ({ desktopHost: { files: { reveal } } }));
// 路径规则按平台定（`LocalPath`）：缺省 Linux，需要 Windows 写法的用例显式切换，不随跑测试的机器变。
const host = vi.hoisted(() => ({ platform: "linux" as "linux" | "darwin" | "win32" }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of(host.platform) };
});
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));
// 点开前先问后端它是什么（`verifyEntry`）：名字带 gone 的不存在，带 dir / out 结尾的是文件夹，其余是文件。
const getFileEntry = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/workspace-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/workspace-files")>()),
  getFileEntry,
}));
const notifyInfo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notify", () => ({ notify: { info: notifyInfo, error: vi.fn(), success: vi.fn() } }));

import { ExternalLinkRow } from "@/components/conversation/tools/call-views/detail-parts";
import { MARKDOWN_LINK_COMPONENTS, MarkdownLinkScope } from "@/components/links/markdown-links";
import { MarkdownSurface, useMarkdownSurfaceProps } from "@/components/markdown/markdown-surface";
import { LinkSessionContext, useOpenLink, useWebOnlyLinkOpener, type LinkOpener } from "@/components/links/use-open-link";
import { markdownRehypePlugins } from "@/components/markdown/markdown-rendering-config";
import { AddToConversationProvider } from "@/components/add-to-conversation/add-to-conversation";
import { WorkspacePathLink } from "@/components/workspace-references/workspace-path-link";
import { DockActionsProvider } from "@/lib/dock/dock-actions-context";
import { useDockStore } from "@/lib/dock/dock-store";
import { LocalFolderDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { fileBrowser, localBrowserKey, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { useReadingStateStore } from "@/lib/files/reading-state-store";
import { HttpError } from "@/lib/http/http-error";
import { createQueryClient } from "@/lib/query/query-client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { deliveredDirectory, deliveredFile, deliveredUrl } from "./transport-fixtures";

/** 聚焦的会话：「文件」开在它的右侧面板标签组里。 */
const FOCUSED_SESSION = 1;

function inWorkspace(node: React.ReactNode, client = createQueryClient()) {
  return (
    <QueryClientProvider client={client}>
      <DockActionsProvider sessionId={FOCUSED_SESSION}>
        <AddToConversationProvider target={null} workspaceId={7} workspaceRoot="/repo" workspaceName="repo">
          {node}
        </AddToConversationProvider>
      </DockActionsProvider>
    </QueryClientProvider>
  );
}

const filesShown = () => {
  const dock = useDockStore.getState();
  return dock.open && dock.bySession[FOCUSED_SESSION]?.active === WorkspaceFilesDockTab.KEY;
};

function captureOpener(sessionId: number | null, client?: QueryClient): LinkOpener {
  let opener: LinkOpener | null = null;
  function Probe() {
    opener = useOpenLink("message");
    return null;
  }
  renderToStaticMarkup(inWorkspace(<LinkSessionContext.Provider value={sessionId}><Probe /></LinkSessionContext.Provider>, client));
  return opener!;
}

const entry = (path: string, kind: "file" | "directory") => ({ path, name: path.split("/").at(-1), kind, symlink: false, hint: null });

const windowOpen = vi.fn();
beforeEach(() => {
  vi.stubGlobal("window", { open: windowOpen });
  useFileBrowserStore.setState({ byKey: {} });
  useDockStore.setState({ open: false, maximized: false, bySession: {} });
  getFileEntry.mockImplementation(async (_scope: unknown, path: string) => {
    if (path.includes("gone")) throw new HttpError("文件不存在", { status: 404, code: "FILE_NOT_FOUND" });
    return entry(path, path === "" || /(?:^|\/)(?:out|dir)$/.test(path) ? "directory" : "file");
  });
});
afterEach(() => {
  host.platform = "linux";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useOpenLink", () => {
  it("opens workspace files in the file browser at the linked lines", async () => {
    const opener = captureOpener(3);
    opener.open(opener.resolve("src/a.ts#L4-L6")!);
    await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.current).toBe("src/a.ts"));
    expect(useReadingStateStore.getState().positions["workspace:7:src/a.ts"].reveal).toEqual({ start: 4, end: 6 });
    expect(filesShown()).toBe(true);
  });

  it("filename searches never probe root files; missing addresses notify", async () => {
    const opener = captureOpener(3);
    opener.open({ kind: "filename-search", query: "session.ts", lines: { start: 42, end: 42 } });
    await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.searchRequest?.query).toBe("session.ts"));
    expect(getFileEntry).not.toHaveBeenCalled();
    expect(useFileBrowserStore.getState().byKey["workspace:7"].searchRequest?.navigation?.lines).toEqual({ start: 42, end: 42 });
    opener.open(opener.resolve("src/gone.ts")!);
    await vi.waitFor(() => expect(notifyInfo).toHaveBeenCalledWith("文件不存在：src/gone.ts"));
    expect(useFileBrowserStore.getState().byKey["workspace:7"].current).toBeNull();
  });

  // 目的：是文件还是文件夹以后端回答为准；潜在缺陷：文件夹链接末尾没写 `/`，被当成文件打开、显示读取错误。
  it("opens a folder in the tree however the link spells it, and says so when it is gone", async () => {
    const opener = captureOpener(3);
    for (const href of ["src/dir", "src/dir/"]) {
      useFileBrowserStore.setState({ byKey: {} });
      opener.open(opener.resolve(href)!);
      await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.expanded, href).toContain("src/dir"));
      expect(useFileBrowserStore.getState().byKey["workspace:7"].current).toBeNull();
    }
    useDockStore.setState({ open: false, maximized: false, bySession: {} });
    opener.open(opener.resolve("src/gone-dir/")!);
    await vi.waitFor(() => expect(notifyInfo).toHaveBeenCalledWith("文件不存在：src/gone-dir"));
    expect(useDockStore.getState().open).toBe(false);
  });

  // 目的：不存在的本机网页不开标签；潜在缺陷：留下一个错误页标签。
  it("verifies local pages before opening a browser tab", async () => {
    const opener = captureOpener(3);
    for (const [href, shown] of [["out/gone.html", "out/gone.html"], ["/Users/x/gone.html", "/Users/x/gone.html"]]) {
      opener.open(opener.resolve(href)!);
      await vi.waitFor(() => expect(notifyInfo).toHaveBeenCalledWith(`文件不存在：${shown}`));
    }
    expect(openUserTab).not.toHaveBeenCalled();
  });

  // 目的：点了才验证；潜在缺陷：一显示就挨个去问后端。
  it("asks the backend nothing until a link is clicked, then asks every time", async () => {
    const client = createQueryClient();
    renderMarkdown("[a](src/a.ts) [d](src/dir/) [r](out/report.html) `src/b.ts`", { client });
    expect(getFileEntry).not.toHaveBeenCalled();
    const opener = captureOpener(3, client);
    for (const count of [1, 2]) {
      useFileBrowserStore.setState({ byKey: {} });
      opener.open(opener.resolve("src/a.ts")!);
      await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.current).toBe("src/a.ts"));
      expect(getFileEntry).toHaveBeenCalledTimes(count);
    }
  });

  it("opens local servers in the session's built-in browser", async () => {
    openUserTab.mockResolvedValue("tab-1");
    const opener = captureOpener(3);
    opener.open(opener.resolve("http://localhost:5173")!);
    // 新开的标签由 `openUserTab` 摆到面前（`revealBrowserTab`），链接这一层不再自己显示面板。
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "http://localhost:5173"));
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("hands local servers to the default browser when there is no session", async () => {
    const opener = captureOpener(null);
    opener.open(opener.resolve("http://localhost:5173")!);
    await vi.waitFor(() => expect(windowOpen).toHaveBeenCalledWith("http://localhost:5173", "_blank", "noopener,noreferrer"));
    expect(openUserTab).not.toHaveBeenCalled();
  });

  // 目的：Agent 写的 report.html 点开就是渲染结果，局域网设备与本机开发服务同等对待；潜在缺陷：只能看源码、工作区外
  // 点不了，或局域网地址交给默认浏览器。
  it("opens local HTML files and LAN servers in the session's built-in browser", async () => {
    openUserTab.mockResolvedValue("tab-1");
    const opener = captureOpener(3);
    opener.open(opener.resolve("out/report.html")!);
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "file:///repo/out/report.html"));
    opener.open(opener.resolve("/Users/x/测试结果/a.html")!);
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "file:///Users/x/%E6%B5%8B%E8%AF%95%E7%BB%93%E6%9E%9C/a.html"));
    opener.open(opener.resolve("http://192.168.1.5:5173")!);
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "http://192.168.1.5:5173"));
    expect(windowOpen).not.toHaveBeenCalled();
    expect(useDockStore.getState().open).toBe(false);
  });

  // 目的：右键菜单明确选了打开位置就照办；潜在缺陷：选了内置浏览器却弹到默认浏览器。
  it("opens web links where the user chose", async () => {
    openUserTab.mockResolvedValue("tab-1");
    const opener = captureOpener(3);
    expect(opener.canOpenInBrowser).toBe(true);
    const external = opener.resolve("https://example.com/a");
    if (external?.kind !== "web") throw new Error("应解析为网页");
    opener.openWebIn(external, "browser");
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "https://example.com/a"));
    expect(windowOpen).not.toHaveBeenCalled();
    const local = opener.resolve("http://localhost:5173");
    if (local?.kind !== "web") throw new Error("应解析为网页");
    opener.openWebIn(local, "system");
    await vi.waitFor(() => expect(windowOpen).toHaveBeenCalledWith("http://localhost:5173", "_blank", "noopener,noreferrer"));
    opener.openWebIn(external, "system");
    await vi.waitFor(() => expect(windowOpen).toHaveBeenCalledWith("https://example.com/a", "_blank", "noopener,noreferrer"));
    expect(captureOpener(null).canOpenInBrowser).toBe(false);
  });

  // 目的：没有所属 Session 的界面不给点了没反应的入口；潜在缺陷：file 地址交给默认浏览器被宿主拦下，静默失败。
  it("falls back to the file browser for local HTML when there is no session", () => {
    const opener = captureOpener(null);
    expect(opener.resolve("out/report.html")).toEqual({ kind: "workspace", path: "out/report.html", directory: false });
    expect(opener.resolve("/Users/x/a.html")).toBeNull();
  });

  // 目的：没有聚焦会话就没有右侧面板可开「文件」；潜在缺陷：路径看着可点，点了没反应。
  it("treats workspace paths as plain text when no session's dock can show the files", () => {
    let opener: LinkOpener | null = null;
    function Probe() {
      opener = useOpenLink("message");
      return null;
    }
    renderToStaticMarkup(
      <QueryClientProvider client={createQueryClient()}>
        <AddToConversationProvider target={null} workspaceId={7} workspaceRoot="/repo" workspaceName="repo">
          <Probe />
        </AddToConversationProvider>
      </QueryClientProvider>,
    );
    expect(opener!.workspaceRoot).toBeNull();
    expect(opener!.resolve("src/a.ts")).toBeNull();
  });

  // 目的：交付记录直接给出去向，不经字符串解析；潜在缺陷：工作区外的普通文件点了没反应，或目录被当成文件去读。
  it("交付记录的去向：工作区内进面板与文件树，网页文件进内置浏览器，工作区外的文件与目录进本机标签", async () => {
    openUserTab.mockResolvedValue("tab-1");
    const opener = captureOpener(3);
    expect(opener.resolveDeliverable(deliveredFile("src/a.ts", { absolutePath: "/repo/src/a.ts" }))).toEqual({ kind: "workspace", path: "src/a.ts", directory: false });
    expect(opener.resolveDeliverable(deliveredDirectory("dist", "/repo/dist"))).toEqual({ kind: "workspace", path: "dist", directory: true });
    expect(opener.resolveDeliverable(deliveredDirectory(".", "/repo"))).toEqual({ kind: "workspace", path: "", directory: true });
    opener.open(opener.resolveDeliverable(deliveredFile("out/r.html", { absolutePath: "/repo/out/r.html" }))!);
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "file:///repo/out/r.html"));
    opener.open(opener.resolveDeliverable(deliveredFile(null, { absolutePath: "/Users/x/a.html" }))!);
    await vi.waitFor(() => expect(openUserTab).toHaveBeenCalledWith(3, "file:///Users/x/a.html"));
    const outside = opener.resolveDeliverable(deliveredFile(null, { absolutePath: "/Users/x/./a.csv" }))!;
    expect(outside).toEqual({ kind: "local-path", path: "/Users/x/a.csv" });
    expect(opener.describe(outside)).toBe("在面板中打开 /Users/x/a.csv");
    const shown = () => {
      const dock = useDockStore.getState().bySession[FOCUSED_SESSION]!;
      expect(LocalFolderDockTab.isKey(dock.active!)).toBe(true);
      const browser = fileBrowser(useFileBrowserStore.getState().byKey, localBrowserKey(LocalFolderDockTab.idOf(dock.active!)));
      return { tabs: dock.order.length, root: browser.root, current: browser.current, expanded: browser.expanded };
    };
    // 文件以所在文件夹为根开一个本机标签并显示它。
    opener.open(outside);
    await vi.waitFor(() => expect(shown()).toMatchObject({ tabs: 1, root: "/Users/x", current: "/Users/x/a.csv" }));
    // 同一根下的文件夹不另开标签，在树里展开。
    const outsideDirectory = opener.resolveDeliverable(deliveredDirectory(null, "/Users/x/out"))!;
    expect(outsideDirectory).toEqual({ kind: "local-path", path: "/Users/x/out" });
    opener.open(outsideDirectory);
    await vi.waitFor(() => expect(shown().expanded).toContain("/Users/x/out"));
    expect(shown()).toMatchObject({ tabs: 1, current: "/Users/x/a.csv" });
    // 不在任何根下的路径另开标签；不存在的路径只提示、不开标签。
    opener.open({ kind: "local-path", path: "/tmp/b.md" });
    await vi.waitFor(() => expect(shown()).toMatchObject({ tabs: 2, root: "/tmp", current: "/tmp/b.md" }));
    opener.open({ kind: "local-path", path: "/Users/x/gone.md" });
    await vi.waitFor(() => expect(notifyInfo).toHaveBeenCalledWith("文件不存在：/Users/x/gone.md"));
    expect(shown().tabs).toBe(2);
    opener.open(opener.resolveDeliverable(deliveredUrl("https://example.com/r"))!);
    await vi.waitFor(() => expect(windowOpen).toHaveBeenCalledWith("https://example.com/r", "_blank", "noopener,noreferrer"));
  });

  it("没有所属 Session 时工作区内网页文件退回文件浏览器，工作区外的不可打开", () => {
    const opener = captureOpener(null);
    expect(opener.resolveDeliverable(deliveredFile("out/r.html", { absolutePath: "/repo/out/r.html" }))).toEqual({ kind: "workspace", path: "out/r.html", directory: false });
    expect(opener.resolveDeliverable(deliveredFile(null, { absolutePath: "/Users/x/a.html" }))).toBeNull();
  });

  // 目的：点链接就是要打开它，网页与邮件地址都当场交出去；潜在缺陷：中间又加一道询问，或外部网页跑进内置浏览器。
  it("opens external pages and mail addresses outside right away", () => {
    const opener = captureOpener(3);
    for (const url of ["https://example.com", "mailto:a@example.com"]) {
      opener.open(opener.resolve(url)!);
      expect(windowOpen).toHaveBeenLastCalledWith(url, "_blank", "noopener,noreferrer");
    }
    expect(openUserTab).not.toHaveBeenCalled();
  });
});

function renderMarkdown(text: string, options?: { documentDir?: string; webOnly?: boolean; client?: QueryClient }) {
  function Doc() {
    // 只认网页是一种打开方式（打开器），不是链接组件的开关。
    const web = useWebOnlyLinkOpener("document");
    const opener = useOpenLink("document");
    return (
      <MarkdownLinkScope opener={options?.webOnly ? web : opener} documentDir={options?.documentDir}>
        <Streamdown mode="static" rehypePlugins={markdownRehypePlugins} components={MARKDOWN_LINK_COMPONENTS}>{text}</Streamdown>
      </MarkdownLinkScope>
    );
  }
  return renderToStaticMarkup(inWorkspace(<Doc />, options?.client));
}

// 目的：整条链路（Markdown 识别 → 解析 → 打开器 → 停靠区标签与后端请求）按同一个本机位置口径走；潜在缺陷：工作区内的
// 文件换种写法就进了本机标签（「添加到对话」产出 `<file>`）、工作区根开成本机文件夹、同一文件夹大小写不同开出第二个标签。
describe("path links end to end", () => {
  const localTabs = () => {
    const order = useDockStore.getState().bySession[FOCUSED_SESSION]?.order ?? [];
    return order.filter(LocalFolderDockTab.isKey).map((key) => fileBrowser(useFileBrowserStore.getState().byKey, localBrowserKey(LocalFolderDockTab.idOf(key))));
  };

  it("workspace files reached through another spelling open in Files, not a local folder tab", async () => {
    const html = renderMarkdown("[a](/x/../repo/src/a.ts) [b](/repo//src/./a.ts)");
    expect(html.match(/title="在文件浏览器打开 src\/a.ts"/g)).toHaveLength(2);
    const opener = captureOpener(3);
    opener.open(opener.resolve("/x/../repo/src/a.ts")!);
    await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.current).toBe("src/a.ts"));
    expect(filesShown()).toBe(true);
    expect(localTabs()).toEqual([]);
  });

  it("a local document linking back into the workspace opens in Files", () => {
    const html = renderMarkdown("[a](../repo/src/a.ts)", { documentDir: "/notes" });
    expect(html).toContain('title="在文件浏览器打开 src/a.ts"');
  });

  it("the workspace root opens as the Files root directory", async () => {
    const opener = captureOpener(3);
    const target = opener.resolve("/repo/")!;
    expect(target).toEqual({ kind: "workspace", path: "", directory: true });
    expect(opener.describe(target)).toBe("在文件浏览器打开 .");
    opener.open(target);
    await vi.waitFor(() => expect(filesShown()).toBe(true));
    expect(useFileBrowserStore.getState().byKey["workspace:7"]?.expanded).toContain("");
  });

  it("pages reached through another spelling keep the Files fallback when there is no session", () => {
    const opener = captureOpener(null);
    expect(opener.resolve("/x/../repo/out/r.html")).toEqual({ kind: "workspace", path: "out/r.html", directory: false });
  });

  it("Windows: a folder tab is reused when the drive letter or separators are spelled differently", async () => {
    host.platform = "win32";
    getFileEntry.mockImplementation(async (_scope: unknown, path: string) => entry(path, path.endsWith(".md") ? "file" : "directory"));
    const opener = captureOpener(3);
    const folder = opener.resolveDeliverable(deliveredDirectory(null, String.raw`C:\Users\me\notes`))!;
    expect(folder).toEqual({ kind: "local-path", path: "C:/Users/me/notes" });
    opener.open(folder);
    await vi.waitFor(() => expect(localTabs()).toHaveLength(1));
    opener.open({ kind: "local-path", path: "c:/users/ME/notes/a.md" });
    await vi.waitFor(() => expect(localTabs()[0]?.current).toBe("C:/Users/me/notes/a.md"));
    expect(localTabs()).toHaveLength(1);
    expect(getFileEntry.mock.lastCall?.[1]).toBe("C:/users/ME/notes/a.md");
    // UNC 交付记录保留服务器与共享名，以 `//server/share` 为根的写法交给本机标签。
    expect(opener.resolveDeliverable(deliveredFile(null, { absolutePath: String.raw`\\server\share\r.txt` }))).toEqual({ kind: "local-path", path: "//server/share/r.txt" });
  });
});

describe("markdown links", () => {
  // 目的：模型写的网站图片不由界面直接请求；潜在缺陷：一显示就把路径和参数送到对方站点，或被宿主拦成一块破图。
  it("turns website images into links and leaves local images alone", () => {
    const html = renderMarkdown('![图表](https://x.example.com/c.png?d=1) <img src="https://y.example.com/a.png"> [![徽章](https://img.example.com/b.svg)](https://example.com) ![本机](http://localhost:5173/a.png)');
    expect(html).not.toMatch(/<img[^>]*example\.com/);
    expect(html).toContain('href="https://x.example.com/c.png?d=1"');
    expect(html).toContain("图片：图表");
    expect(html).toContain("图片：y.example.com");
    // 链接里的图片只留文字，不在链接里套链接。
    expect(html).toContain("图片：徽章");
    expect(html).not.toContain('href="https://img.example.com/b.svg"');
    expect(html).toMatch(/<img[^>]*src="http:\/\/localhost:5173\/a.png"/);
  });

  // 守卫：链接里的内容只显示、不自带交互（`useInsideMarkdownLink`），新增可点的正文组件漏了这条规则时在这里失败。
  // 潜在缺陷：链接里套按钮或链接，一次点击同时触发两者。
  it.each(["conversation", "document"] as const)("nests nothing interactive inside a link on the %s surface", (surface) => {
    // 用渲染面真正的组件表；不经 `StaticMarkdown`，它读主题要 DOM。
    const Body = () => (
      <Streamdown mode="static" rehypePlugins={markdownRehypePlugins} components={useMarkdownSurfaceProps().components}>
        {"[![本机](http://localhost:5173/a.png) `src/app.ts` `app.ts` ![网站](https://img.example.com/b.svg)](https://example.com)"}
      </Streamdown>
    );
    const Doc = () => (
      <MarkdownLinkScope opener={useOpenLink("message")}>
        {surface === "conversation" ? <MarkdownSurface kind="conversation"><Body /></MarkdownSurface> : <Body />}
      </MarkdownLinkScope>
    );
    const content = /<a [^>]*href="https:\/\/example\.com"[^>]*>([\s\S]*?)<\/a>/.exec(renderToStaticMarkup(inWorkspace(<Doc />)))?.[1];
    expect(content).toContain('src="http://localhost:5173/a.png"');
    expect(content).toContain("src/app.ts");
    expect(content).toContain("图片：网站");
    expect(content).not.toMatch(/<(?:a|button)\b|role="button"|tabindex/i);
  });

  it("keeps relative hrefs intact through sanitizing and links them to the file browser", () => {
    const html = renderMarkdown("[a](src/a.ts#L42) [up](../up.md)", { documentDir: "docs/plan" });
    expect(html).toContain('href="src/a.ts#L42"');
    expect(html).toContain('title="在文件浏览器打开 docs/plan/src/a.ts"');
    expect(html).toContain('title="在文件浏览器打开 docs/up.md"');
  });

  it("titles local HTML links by where they open", () => {
    // 文件浏览器里的 Markdown 没有所属 Session，本机网页退回文件浏览器。
    expect(renderMarkdown("[r](out/report.html)")).toContain('title="在文件浏览器打开 out/report.html"');
    function InSession() {
      return (
        <MarkdownLinkScope opener={useOpenLink("message")}>
          <Streamdown mode="static" rehypePlugins={markdownRehypePlugins} components={MARKDOWN_LINK_COMPONENTS}>{"[r](out/report.html)"}</Streamdown>
        </MarkdownLinkScope>
      );
    }
    const html = renderToStaticMarkup(inWorkspace(<LinkSessionContext.Provider value={3}><InSession /></LinkSessionContext.Provider>));
    expect(html).toContain('title="在内置浏览器打开 /repo/out/report.html"');
  });

  it("renders unsafe or unresolvable links as plain text", () => {
    const html = renderMarkdown("[x](javascript:alert(1)) [y](/etc/passwd) [z](cosir-file:a.ts)", { webOnly: true });
    expect(html).not.toContain("<a");
    expect(html).toContain(">x<");
  });

  it("makes file paths in inline code clickable", () => {
    expect(renderMarkdown("see `src/app.ts:42`")).toContain('title="在文件浏览器打开 src/app.ts"');
    expect(renderMarkdown("run `npm test`")).not.toContain("<button");
  });
});

// 目的：点过确认不存在的路径不再显示成能点的样子，对话链接、行内代码、工具卡片路径同读一份事实；
// 潜在缺陷：降级只记在被点的那个组件里，别处同一路径照样可点；无权限等其他读取问题也被当成不存在。
describe("paths confirmed missing", () => {
  async function clickMissing(client: QueryClient, href: string) {
    const opener = captureOpener(3, client);
    opener.open(opener.resolve(href)!);
    await vi.waitFor(() => expect(notifyInfo).toHaveBeenCalled());
  }

  it("render as plain text everywhere once a click finds them missing", async () => {
    const client = createQueryClient();
    expect(renderMarkdown("[g](src/gone.ts) `src/gone.ts`", { client })).toContain('title="在文件浏览器打开 src/gone.ts"');
    await clickMissing(client, "src/gone.ts");
    const html = renderMarkdown("[g](src/gone.ts) `src/gone.ts:3` [a](src/a.ts)", { client });
    expect(html).not.toContain("在文件浏览器打开 src/gone.ts");
    expect(html).toContain('title="在文件浏览器打开 src/a.ts"');
    const tool = renderToStaticMarkup(inWorkspace(<WorkspacePathLink path="src/gone.ts" />, client));
    expect(tool).not.toContain("<button");
  });

  it("stay clickable when the failure is not about existence", async () => {
    // 工作区整个不在时也是 404，但不是这个文件不存在：照常打开，由阅读器说明。
    for (const error of [new HttpError("无法访问", { status: 403, code: "FILE_ACCESS_DENIED" }), new HttpError("工作区已不存在", { status: 404, code: "WORKSPACE_NOT_FOUND" })]) {
      useFileBrowserStore.setState({ byKey: {} });
      getFileEntry.mockRejectedValue(error);
      const client = createQueryClient();
      const opener = captureOpener(3, client);
      opener.open(opener.resolve("src/secret.ts")!);
      await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.current).toBe("src/secret.ts"));
      expect(renderMarkdown("[s](src/secret.ts)", { client })).toContain('title="在文件浏览器打开 src/secret.ts"');
    }
    expect(notifyInfo).not.toHaveBeenCalled();
  });

  it("local paths outside the workspace degrade the same way", async () => {
    const client = createQueryClient();
    expect(renderMarkdown("[g](/Users/x/gone.md)", { client })).toContain("<a");
    await clickMissing(client, "/Users/x/gone.md");
    expect(renderMarkdown("[g](/Users/x/gone.md)", { client })).not.toContain("<a");
  });
});

it("renders search affordances separately and treats removed reference schemes as plain text", () => {
  const html = renderMarkdown("`API.md` `./guide.md` [file](cosir-file:src/a.ts) [dir](cosir-dir:src) [snippet](cosir-snippet:src/a.ts#L2-L3)", { documentDir: "docs" });
  expect(html).toContain('aria-label="查找文件 API.md"');
  expect(html).not.toContain('title="在文件浏览器打开 API.md"');
  expect(html).toContain('title="在文件浏览器打开 docs/guide.md"');
  // 引用改成正文里的胶囊标签，不再是 Markdown 链接：旧 scheme 渲染为纯文本，不带地址。
  expect(html).not.toContain("<a");
  expect(html).not.toContain("cosir-");
});

it("discards late opens after a newer click or closing the dock", async () => {
  let finish!: () => void;
  getFileEntry.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(entry("slow.ts", "file")); }));
  const opener = captureOpener(3);
  opener.open(opener.resolve("slow.ts")!);
  opener.open(opener.resolve("src/a.ts")!);
  await vi.waitFor(() => expect(useFileBrowserStore.getState().byKey["workspace:7"]?.current).toBe("src/a.ts"));
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useFileBrowserStore.getState().byKey["workspace:7"].current).toBe("src/a.ts");
  getFileEntry.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(entry("slow.ts", "file")); }));
  opener.open(opener.resolve("slow-again.ts")!);
  useDockStore.getState().collapse();
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useDockStore.getState().open).toBe(false);
  expect(useFileBrowserStore.getState().byKey["workspace:7"].current).toBe("src/a.ts");
});

it("keeps code-styled explicit link labels free of nested search buttons", () => {
  const html = renderMarkdown("[`API.md`](docs/brand/API.md)");
  expect(html).toContain('href="docs/brand/API.md"');
  expect(html).not.toContain("<button");
});

it("selecting the current file again cancels an older pending link", async () => {
  useFileBrowserStore.getState().open("workspace:7", "src/a.ts");
  let finish!: () => void;
  getFileEntry.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(entry("slow.ts", "file")); }));
  const opener = captureOpener(3);
  opener.open(opener.resolve("slow.ts")!);
  useFileBrowserStore.getState().open("workspace:7", "src/a.ts");
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useFileBrowserStore.getState().byKey["workspace:7"].current).toBe("src/a.ts");
});

describe("link icons", () => {
  function renderLinks(icons: boolean, text: string) {
    function Doc() {
      return (
        <MarkdownLinkScope opener={useOpenLink("message")} icons={icons}>
          <Streamdown mode="static" rehypePlugins={markdownRehypePlugins} components={MARKDOWN_LINK_COMPONENTS}>{text}</Streamdown>
        </MarkdownLinkScope>
      );
    }
    return renderToStaticMarkup(inWorkspace(<Doc />));
  }

  it("shows object icons only when the surface asks, so reading a document sends no requests", () => {
    const text = "[pr](https://github.com/a/b/pull/1) [file](src/a.ts)";
    expect(renderLinks(true, text).match(/<svg/g)).toHaveLength(2);
    expect(renderLinks(false, text)).not.toContain("<svg");
  });

  it("keeps inline code literal, without an object icon", () => {
    const html = renderLinks(true, "`src/a.ts`");
    expect(html).toContain("workspace-code-link");
    expect(html).not.toContain("<svg");
  });

  it("gives anchors no icon, because they do not point at an object", () => {
    expect(renderLinks(true, "[note](#fn-1)")).not.toContain("<svg");
  });
});

describe("ExternalLinkRow", () => {
  it("does not hand the link straight to the browser", () => {
    const html = renderToStaticMarkup(inWorkspace(<ExternalLinkRow rawUrl="https://example.com/a" title="Example" />));
    expect(html).toContain('href="https://example.com/a"');
    expect(html).not.toContain("target=");
  });

  it("leaves addresses that are not web pages as text", () => {
    const html = renderToStaticMarkup(inWorkspace(<ExternalLinkRow rawUrl="javascript:alert(1)" title="bad" />));
    expect(html).not.toContain("<a");
    expect(html).toContain("bad");
  });
});

// 目的：每个 Markdown 渲染面都声明链接交给谁；潜在缺陷：漏了作用域时退回 Streamdown 的默认链接，绕过打开器。
describe("markdown link scope", () => {
  it("throws when a renderer has no link scope", () => {
    const render = () => renderToStaticMarkup(<Streamdown mode="static" components={MARKDOWN_LINK_COMPONENTS}>{"[a](https://example.com)"}</Streamdown>);
    expect(render).toThrow(/MarkdownLinkScope/);
  });
});
