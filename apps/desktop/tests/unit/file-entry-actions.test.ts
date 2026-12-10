import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ObjectAction, ObjectMenuEntry, ObjectSubmenu } from "@/lib/object-actions/object-action";

const host = vi.hoisted(() => ({
  platform: "darwin" as "linux" | "darwin" | "win32",
  files: { quickLook: vi.fn(() => Promise.resolve()), openExternally: vi.fn(() => Promise.resolve()), reveal: vi.fn(() => Promise.resolve()) },
}));
vi.mock("@/lib/desktop-host", () => ({ desktopHost: { files: host.files } }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of(host.platform) };
});
const transfer = vi.hoisted(() => ({
  copyFiles: true,
  canCopyFiles: vi.fn(() => transfer.copyFiles),
  canSaveAs: vi.fn(() => true),
  canDragOut: vi.fn(() => true),
  copyFilesToClipboard: vi.fn(),
  saveAs: vi.fn(),
  startFileDrag: vi.fn(),
}));
vi.mock("@/lib/desktop-host/file-transfer", () => transfer);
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
  const workspace = WorkspaceFileScope.of(7, platform === "win32" ? "C:\\repo" : "/repo");
  return { FileEntryActions, LocalFileScope, workspace };
}

function sink(reason: string | null = null, fileScope: unknown = null) {
  return { fileScope: fileScope as never, unavailableReason: vi.fn(() => reason), add: vi.fn(() => Promise.resolve()) };
}

const labels = (items: readonly { label: string }[] | undefined) => (items ?? []).map((item) => item.label);
const flat = (groups: ObjectMenuEntry[][]) => groups.map((group) => group.map((entry) => entry.label));

describe("文件条目操作", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transfer.copyFiles = true;
  });

  it("工作区文件：复制给文件本身、绝对路径、相对路径、文件名；打开方式有文件浏览器与系统出口；macOS 写「在访达中显示」", async () => {
    const { FileEntryActions, workspace } = await load("darwin");
    const open = vi.fn();
    const actions = FileEntryActions.of(workspace, { path: "src/a.ts", directory: false }, { conversation: sink(), openInFileBrowser: open, source: "test" });

    expect(labels(actions.copy.actions)).toEqual(["文件本身", "绝对路径", "相对路径", "文件名"]);
    actions.copy.actions[0].run();
    expect(transfer.copyFilesToClipboard).toHaveBeenCalledWith(["/repo/src/a.ts"], { source: "test" });
    actions.copy.actions[1].run();
    actions.copy.actions[3].run();
    expect(clipboard.copyText).toHaveBeenNthCalledWith(1, "/repo/src/a.ts", expect.objectContaining({ success: "已复制绝对路径" }));
    expect(clipboard.copyText).toHaveBeenNthCalledWith(2, "a.ts", expect.anything());

    expect(labels(actions.openWith?.actions)).toEqual(["在文件浏览器中打开", "快速查看", "用系统应用打开"]);
    actions.openWith!.actions[0].run();
    expect(open).toHaveBeenCalledOnce();
    actions.openWith!.actions[1].run();
    expect(host.files.quickLook).toHaveBeenCalledWith("/repo/src/a.ts");

    actions.saveAs!.run();
    expect(transfer.saveAs).toHaveBeenCalledWith({ path: "/repo/src/a.ts" }, { source: "test" });

    expect(actions.reveal?.label).toBe("在访达中显示");
    actions.reveal?.run();
    expect(host.files.reveal).toHaveBeenCalledWith("/repo/src/a.ts");
    expect(flat(actions.groups())).toEqual([["添加到对话"], ["复制", "另存为", "打开方式", "在访达中显示"]]);
    expect(flat(actions.groups({ ofImage: true }))).toEqual([["作为文件添加到对话"], ["复制", "打开方式", "在访达中显示"]]);
  });

  it("宿主不能复制文件时没有「文件本身」；目录没有另存为，复制项叫「文件夹本身」", async () => {
    const { FileEntryActions, workspace } = await load("linux");
    transfer.copyFiles = false;
    expect(labels(FileEntryActions.of(workspace, { path: "a.ts", directory: false }, { conversation: null, source: "test" }).copy.actions))
      .toEqual(["绝对路径", "相对路径", "文件名"]);
    transfer.copyFiles = true;
    const directory = FileEntryActions.of(workspace, { path: "src", directory: true }, { conversation: null, source: "test" });
    expect(directory.saveAs).toBeNull();
    expect(labels(directory.copy.actions)[0]).toBe("文件夹本身");
  });

  it("Windows 写「在资源管理器中显示」，Linux 没有统一名字写「在文件夹中显示」；没有快速查看", async () => {
    const windows = await load("win32");
    const onWindows = windows.FileEntryActions.of(windows.workspace, { path: "a.ts", directory: false }, { conversation: null, source: "test" });
    expect(onWindows.reveal?.label).toBe("在资源管理器中显示");
    expect(labels(onWindows.openWith?.actions)).toEqual(["用系统应用打开"]);

    const linux = await load("linux");
    const onLinux = linux.FileEntryActions.of(linux.workspace, { path: "a.ts", directory: false }, { conversation: null, source: "test" });
    expect(onLinux.reveal?.label).toBe("在文件夹中显示");
  });

  it("添加到对话：胶囊由来源给出；多选时一次加整组，复制文件本身也是整组", async () => {
    const { FileEntryActions, workspace } = await load("linux");
    const conversation = sink();
    const actions = FileEntryActions.of(workspace, { path: "src", directory: true }, {
      conversation,
      source: "test",
      selection: [{ path: "src", directory: true }, { path: "README.md", directory: false }],
    });
    expect(actions.add).toMatchObject({ label: "添加到对话（2）", disabled: false, hint: null });
    actions.add.run();
    expect(conversation.unavailableReason).toHaveBeenCalledWith(7);
    expect(conversation.add).toHaveBeenCalledWith(7, [{ kind: "ref", path: "src/" }, { kind: "ref", path: "README.md" }]);
    expect(actions.copy.actions[0].label).toBe("文件夹本身（2）");
    actions.copy.actions[0].run();
    expect(transfer.copyFilesToClipboard).toHaveBeenCalledWith(["/repo/src", "/repo/README.md"], { source: "test" });
  });

  it("不能添加时置灰并写出原因：通道给的原因，没有通道时说当前界面没有输入框", async () => {
    const { FileEntryActions, workspace } = await load("linux");
    const refused = FileEntryActions.of(workspace, { path: "a", directory: false }, { conversation: sink("对话属于另一个工作区"), source: "test" }).add;
    expect(refused).toMatchObject({ disabled: true, hint: "对话属于另一个工作区" });
    const absent = FileEntryActions.of(workspace, { path: "a", directory: false }, { conversation: null, source: "test" }).add;
    expect(absent).toMatchObject({ disabled: true, hint: "当前界面没有对话输入框" });
  });

  it("添加到对话保留行号与页码：工作区 ref 带 lines / page；本机 `<file>` 没有位置属性", async () => {
    const { FileEntryActions, LocalFileScope, workspace } = await load("linux");
    const conversation = sink(null, workspace);
    FileEntryActions.forTarget({ kind: "workspace", path: "src/a.ts", directory: false, lines: { start: 12, end: 14 } }, { conversation, source: "test" })!.add.run();
    expect(conversation.add).toHaveBeenLastCalledWith(7, [{ kind: "ref", path: "src/a.ts", lines: "12-14" }]);
    FileEntryActions.of(workspace, { path: "docs/a.pdf", directory: false, locator: { page: 3 } }, { conversation, source: "test" }).add.run();
    expect(conversation.add).toHaveBeenLastCalledWith(7, [{ kind: "ref", path: "docs/a.pdf", page: "3" }]);
    FileEntryActions.forTarget({ kind: "local-path", path: "/tmp/a.ts", lines: { start: 3, end: 3 } }, { conversation, source: "test" })!.add.run();
    expect(conversation.add).toHaveBeenLastCalledWith(null, [{ kind: "file", path: "/tmp/a.ts" }]);
    expect(FileEntryActions.locate({ kind: "local-path", path: "/tmp/a.ts", lines: { start: 3, end: 3 } }, null, false))
      .toEqual({ scope: LocalFileScope.instance, entry: { path: "/tmp/a.ts", directory: false, locator: { lines: { start: 3, end: 3 } } } });
  });

  it("本机目录也能添加到对话：`<file>` 的目录路径以 / 结尾；本机没有相对路径，名称叫文件夹名", async () => {
    const { FileEntryActions, LocalFileScope } = await load("linux");
    const conversation = sink();
    const actions = FileEntryActions.of(LocalFileScope.instance, { path: "/Users/x/out", directory: true }, { conversation, source: "test" });
    actions.add.run();
    expect(conversation.unavailableReason).toHaveBeenCalledWith(null);
    expect(conversation.add).toHaveBeenCalledWith(null, [{ kind: "file", path: "/Users/x/out/" }]);
    expect(labels(actions.copy.actions)).toEqual(["文件夹本身", "绝对路径", "文件夹名"]);
  });

  it("读不了的条目只能复制路径：添加禁用、没有文件本身、另存、打开与显示", async () => {
    const { FileEntryActions, workspace } = await load("darwin");
    const actions = FileEntryActions.of(workspace, { path: "broken", directory: false }, { conversation: sink(), openInFileBrowser: vi.fn(), source: "test", unavailable: true });
    expect(actions.add.disabled).toBe(true);
    expect(actions.saveAs).toBeNull();
    expect(actions.openWith).toBeNull();
    expect(actions.reveal).toBeNull();
    expect(labels(actions.copy.actions)).toEqual(["绝对路径", "相对路径", "文件名"]);
  });

  it("从打开目标构造：工作区路径用当前工作区、本机路径用本机来源、本机网页按所在位置；网址与锚点不是条目", async () => {
    const { FileEntryActions, workspace } = await load("linux");
    transfer.copyFiles = false;
    const options = { conversation: sink(null, workspace), source: "test" };
    const pathLabels = (actions: { copy: ObjectSubmenu } | null) => labels(actions?.copy.actions as ObjectAction[] | undefined);
    expect(pathLabels(FileEntryActions.forTarget({ kind: "workspace", path: "src", directory: true }, options))).toEqual(["绝对路径", "相对路径", "文件夹名"]);
    expect(FileEntryActions.forTarget({ kind: "workspace", path: "src", directory: true }, { conversation: sink(), source: "test" })).toBeNull();
    expect(pathLabels(FileEntryActions.forTarget({ kind: "local-path", path: "/tmp/a.csv" }, options))).toEqual(["绝对路径", "文件名"]);
    const page = FileEntryActions.forTarget({ kind: "page", url: "file:///repo/docs/a.html", path: "/repo/docs/a.html", workspace: { kind: "workspace", path: "docs/a.html", directory: false } }, options);
    expect(pathLabels(page)).toEqual(["绝对路径", "相对路径", "文件名"]);
    expect(FileEntryActions.forTarget({ kind: "web", url: "https://x.dev", reach: "public", host: "x.dev" }, options)).toBeNull();
    expect(FileEntryActions.forTarget({ kind: "anchor", id: "a" }, options)).toBeNull();
  });
});
