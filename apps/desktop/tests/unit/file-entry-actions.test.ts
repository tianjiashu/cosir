import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  platform: "darwin" as "linux" | "darwin" | "win32",
  files: { quickLook: vi.fn(() => Promise.resolve()), openExternally: vi.fn(() => Promise.resolve()), reveal: vi.fn(() => Promise.resolve()) },
}));
vi.mock("@/lib/desktop-host", () => ({ desktopHost: { files: host.files } }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of(host.platform) };
});
const clipboard = vi.hoisted(() => ({ copyText: vi.fn(() => Promise.resolve(true)) }));
vi.mock("@/lib/clipboard", () => clipboard);
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), success: vi.fn() } }));

/** 每个用例重新加载：出口按平台求值后缓存在模块里，换平台要换一份模块。 */
async function load(platform: typeof host.platform) {
  host.platform = platform;
  vi.resetModules();
  const { FileEntryActions } = await import("@/lib/files/file-entry-actions");
  const { LocalFileScope, WorkspaceFileScope } = await import("@/lib/files/file-scope");
  return { FileEntryActions, LocalFileScope, workspace: WorkspaceFileScope.of(7, platform === "win32" ? "C:\\repo" : "/repo") };
}

function bridge(canAdd = true) {
  return { canAdd: vi.fn(() => canAdd), add: vi.fn(() => Promise.resolve()) };
}

const labels = (items: readonly { label: string }[]) => items.map((item) => item.label);

describe("文件条目操作", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("工作区文件：复制给绝对路径、相对路径、文件名；打开方式有文件浏览器与系统出口；macOS 写「在访达中显示」", async () => {
    const { FileEntryActions, workspace } = await load("darwin");
    const open = vi.fn();
    const actions = FileEntryActions.of(workspace, { path: "src/a.ts", directory: false }, { bridge: bridge(), openInFileBrowser: open, source: "test" });

    expect(labels(actions.copies)).toEqual(["绝对路径", "相对路径", "文件名"]);
    actions.copies[0].run();
    actions.copies[2].run();
    expect(clipboard.copyText).toHaveBeenNthCalledWith(1, "/repo/src/a.ts", expect.objectContaining({ success: "已复制绝对路径" }));
    expect(clipboard.copyText).toHaveBeenNthCalledWith(2, "a.ts", expect.anything());

    expect(labels(actions.openWith)).toEqual(["在文件浏览器中打开", "快速查看", "用系统应用打开"]);
    actions.openWith[0].run();
    expect(open).toHaveBeenCalledOnce();
    actions.openWith[1].run();
    expect(host.files.quickLook).toHaveBeenCalledWith("/repo/src/a.ts");

    expect(actions.reveal?.label).toBe("在访达中显示");
    actions.reveal?.run();
    expect(host.files.reveal).toHaveBeenCalledWith("/repo/src/a.ts");
  });

  it("Windows 写「在资源管理器中显示」，Linux 没有统一名字写「在文件夹中显示」；没有快速查看", async () => {
    const windows = await load("win32");
    const onWindows = windows.FileEntryActions.of(windows.workspace, { path: "a.ts", directory: false }, { bridge: null, source: "test" });
    expect(onWindows.reveal?.label).toBe("在资源管理器中显示");
    expect(labels(onWindows.openWith)).toEqual(["用系统应用打开"]);

    const linux = await load("linux");
    const onLinux = linux.FileEntryActions.of(linux.workspace, { path: "a.ts", directory: false }, { bridge: null, source: "test" });
    expect(onLinux.reveal?.label).toBe("在文件夹中显示");
  });

  it("添加到对话：胶囊由来源给出、按输入框能否接受禁用；多选时一次加整组", async () => {
    const { FileEntryActions, workspace } = await load("linux");
    const sink = bridge();
    const actions = FileEntryActions.of(workspace, { path: "src", directory: true }, {
      bridge: sink,
      source: "test",
      addEntries: [{ path: "src", directory: true }, { path: "README.md", directory: false }],
    });
    expect(actions.add).toMatchObject({ label: "添加到对话（2）", disabled: false });
    actions.add.run();
    expect(sink.canAdd).toHaveBeenCalledWith(7);
    expect(sink.add).toHaveBeenCalledWith(7, [{ kind: "ref", path: "src/" }, { kind: "ref", path: "README.md" }]);

    expect(FileEntryActions.of(workspace, { path: "a", directory: false }, { bridge: bridge(false), source: "test" }).add.disabled).toBe(true);
    expect(FileEntryActions.of(workspace, { path: "a", directory: false }, { bridge: null, source: "test" }).add.disabled).toBe(true);
  });

  it("本机目录也能添加到对话：`<file>` 的目录路径以 / 结尾；本机没有相对路径，名称叫文件夹名", async () => {
    const { FileEntryActions, LocalFileScope } = await load("linux");
    const sink = bridge();
    const actions = FileEntryActions.of(LocalFileScope.instance, { path: "/Users/x/out", directory: true }, { bridge: sink, source: "test" });
    actions.add.run();
    expect(sink.canAdd).toHaveBeenCalledWith(null);
    expect(sink.add).toHaveBeenCalledWith(null, [{ kind: "file", path: "/Users/x/out/" }]);
    expect(labels(actions.copies)).toEqual(["绝对路径", "文件夹名"]);
  });

  it("读不了的条目只能复制路径：添加禁用、没有打开与显示", async () => {
    const { FileEntryActions, workspace } = await load("darwin");
    const actions = FileEntryActions.of(workspace, { path: "broken", directory: false }, { bridge: bridge(), openInFileBrowser: vi.fn(), source: "test", unavailable: true });
    expect(actions.add.disabled).toBe(true);
    expect(actions.openWith).toEqual([]);
    expect(actions.reveal).toBeNull();
    expect(labels(actions.copies)).toEqual(["绝对路径", "相对路径", "文件名"]);
  });

  it("从打开目标构造：工作区路径用当前工作区、本机路径用本机来源、本机网页按所在位置；网址与锚点不是条目", async () => {
    const { FileEntryActions, workspace } = await load("linux");
    const options = { bridge: bridge(), source: "test" };
    expect(FileEntryActions.forTarget({ kind: "workspace", path: "src", directory: true }, workspace, options)?.copies[1].label).toBe("相对路径");
    expect(FileEntryActions.forTarget({ kind: "workspace", path: "src", directory: true }, null, options)).toBeNull();
    expect(labels(FileEntryActions.forTarget({ kind: "local-path", path: "/tmp/a.csv" }, null, options)!.copies)).toEqual(["绝对路径", "文件名"]);
    const page = FileEntryActions.forTarget({ kind: "page", url: "file:///repo/docs/a.html", path: "/repo/docs/a.html", workspace: { kind: "workspace", path: "docs/a.html", directory: false } }, workspace, options);
    expect(labels(page!.copies)).toEqual(["绝对路径", "相对路径", "文件名"]);
    expect(FileEntryActions.forTarget({ kind: "web", url: "https://x.dev", reach: "public", host: "x.dev" }, workspace, options)).toBeNull();
    expect(FileEntryActions.forTarget({ kind: "anchor", id: "a" }, workspace, options)).toBeNull();
  });
});
