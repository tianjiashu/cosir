import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  write: vi.fn<(items: unknown[]) => Promise<void>>(async () => undefined),
  showSaveDialog: vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePath?: string }>>(),
  downloads: "",
}));
vi.mock("electron", () => ({
  clipboard: { write: electron.write, writeText: vi.fn() },
  ClipboardItem: class { constructor(readonly entries: Record<string, string>) {} },
  app: { getPath: () => electron.downloads },
  dialog: { showSaveDialog: electron.showSaveDialog, showMessageBox: vi.fn() },
  shell: { openExternal: vi.fn() },
  Menu: {},
}));
vi.mock("@/electron/main/window", () => ({ getMainWindow: () => null }));
vi.mock("@/electron/main/desktop-log", () => ({ logDesktopEvent: vi.fn() }));
// 原生菜单弹不出来：记下菜单条目与「用户选了某项」的回调，由用例决定何时、选哪项。
const menu = vi.hoisted(() => ({ entries: [] as unknown[], run: null as ((action: string) => void) | null }));
vi.mock("@/electron/main/context-menu/menu-entries", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/electron/main/context-menu/menu-entries")>();
  return {
    ...original,
    popupMenu: (entries: unknown[], _window: unknown, run: (action: string) => void) => {
      menu.entries = entries;
      menu.run = run;
    },
  };
});

import { MAX_FILE_PATHS, MAX_SAVE_AS_BYTES, parseExistingPath, parseExistingPaths, parseSaveAsSource } from "@/electron/main/files/file-params";
import { copiedFilesClipboardEntries } from "@/electron/main/files/file-clipboard";
import { saveAs } from "@/electron/main/files/save-as";
import { showPageContextMenu } from "@/electron/main/browser/page-context-menu";
import { HostUserError } from "@/electron/main/host-user-error";
import { HostPlatform } from "@/electron/shared/host-platform";

/**
 * 对抗测试 A · 不变量 4「宿主入参只在 ipc.ts 一处校验」与不变量 5「剪贴板文件格式」。
 * 宿主的校验函数（`file-params.ts`）由 `ipc.ts` 在信任边界调用；这里直接喂渲染进程可能交来的任意值。
 */

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "adv-host-"));
const existing = (name = "a.txt") => {
  const file = path.join(tmp(), name);
  fs.writeFileSync(file, "keep");
  return file;
};

afterEach(() => {
  vi.clearAllMocks();
});

// 不变量 4：files.copy / files.startDrag 的路径列表。
describe("路径列表入参（files.copy / files.startDrag）", () => {
  it("恰好上限个可以，空、超上限、非数组一律拒绝", () => {
    const a = existing();
    const many = Array.from({ length: MAX_FILE_PATHS }, (_, index) => existing(`f${index}.txt`));
    expect(parseExistingPaths(many)).toHaveLength(MAX_FILE_PATHS);
    for (const value of [[], [...many, a], new Set([a]), { 0: a, length: 1 }, a, null, undefined]) {
      expect(() => parseExistingPaths(value)).toThrow(HostUserError);
    }
  });

  it("任何一项不是字符串（嵌套数组、数字、能转成路径的对象、null）整体拒绝", () => {
    const a = existing();
    for (const value of [[a, [a]], [a, 1], [a, { toString: () => a }], [a, null]]) {
      expect(() => parseExistingPaths(value)).toThrow(HostUserError);
    }
  });

  // 缺陷（低）：file-params.ts 的 `value.map(parseExistingPath)` 跳过稀疏数组的空洞，空洞不经校验，展开后成为 undefined
  // 交给 `startFileDrag` / `copyFilesToClipboard`。IPC 的结构化克隆保留空洞（`structuredClone([a, , a])` 第 1 项仍是空洞），
  // 渲染进程交来的 `[a, , a]` 就这样越过信任边界。
  it("稀疏数组的空洞也算一项、整体拒绝，不会漏出 undefined", () => {
    const a = existing();
    // eslint-disable-next-line no-sparse-arrays
    const sparse = structuredClone([a, , a]);
    expect(() => parseExistingPaths(sparse)).toThrow(HostUserError);
  });

  it("超长、含 NUL、相对、仅有盘符（POSIX 宿主上）的路径都拒绝", () => {
    const a = existing();
    for (const value of [`/${"x".repeat(4096)}`, `${a}\0`, "a.txt", "./a.txt", "~/a.txt", "C:\\a.txt", ""]) {
      expect(() => parseExistingPath(value)).toThrow(HostUserError);
    }
  });

  it("拒绝的原因是给用户看的中文，不泄露内部异常", () => {
    try {
      parseExistingPaths([`${existing()}.gone`]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(HostUserError);
      expect((error as Error).message).toBe("文件已不存在");
    }
  });
});

// 不变量 4：files.saveAs 的来源——bytes 有上限，name 只能是一个名字（不能把默认位置指到下载目录之外）。
describe("另存为入参（files.saveAs）", () => {
  it("字节恰好到上限可以，多一个字节拒绝；Buffer 也是 Uint8Array", () => {
    const exact = new Uint8Array(new ArrayBuffer(MAX_SAVE_AS_BYTES));
    expect(parseSaveAsSource({ bytes: exact, name: "a.bin" })).toMatchObject({ name: "a.bin" });
    expect(parseSaveAsSource({ bytes: Buffer.from([1]), name: "a.bin" })).toMatchObject({ name: "a.bin" });
    expect(() => parseSaveAsSource({ bytes: new Uint8Array(new ArrayBuffer(MAX_SAVE_AS_BYTES + 1)), name: "a.bin" })).toThrow("内容太大");
    for (const bytes of [new Int8Array(1), new Uint16Array(1), new ArrayBuffer(1), "abc"]) {
      expect(() => parseSaveAsSource({ bytes, name: "a.bin" })).toThrow(HostUserError);
    }
  });

  it("建议名要么被拒绝、要么只剩单纯的名字：拼到下载目录后不会跑出下载目录", () => {
    const downloads = "/home/u/Downloads";
    const evil = ["../../etc/passwd", "a/../../b.png", "..\\..\\b.png", "/etc/passwd", "C:\\Windows\\a.png", "\\\\srv\\share\\a.png", " .. ", "a\0b.png", "dir/截图.png"];
    for (const name of evil) {
      let accepted: string | null = null;
      try {
        accepted = (parseSaveAsSource({ bytes: new Uint8Array([1]), name }) as { name: string }).name;
      } catch (error) {
        expect(error).toBeInstanceOf(HostUserError);
        continue;
      }
      expect(accepted).not.toMatch(/[/\\\0]/);
      expect(path.dirname(path.join(downloads, accepted))).toBe(downloads);
    }
  });

  it("同时给 path 与 bytes 时按路径校验，不能用一个不存在的路径蒙混过关", () => {
    expect(() => parseSaveAsSource({ path: "/definitely/not/here.png", bytes: new Uint8Array([1]), name: "a.png" })).toThrow("文件已不存在");
  });
});

// 不变量 4：另存为不能覆盖来源自身，不能把目录存进自己的子目录——换一种写法指向同一处也不行。
describe("另存为不覆盖来源自身（换写法）", () => {
  const choose = (filePath: string) => electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath });

  it("目标是指向来源的符号链接：不截断来源", async () => {
    const source = existing();
    const link = path.join(tmp(), "link.txt");
    fs.symlinkSync(source, link);
    choose(link);
    await saveAs({ path: source });
    expect(fs.readFileSync(source, "utf8")).toBe("keep");
  });

  it("目标是来源的硬链接：不截断来源", async () => {
    const source = existing();
    const hard = path.join(tmp(), "hard.txt");
    fs.linkSync(source, hard);
    choose(hard);
    await saveAs({ path: source }).catch(() => undefined);
    expect(fs.readFileSync(source, "utf8")).toBe("keep");
  });

  it("目标路径带 `..` 绕回来源：不截断来源", async () => {
    const source = existing("same.txt");
    const dir = path.dirname(source);
    choose(path.join(dir, "..", path.basename(dir), "same.txt"));
    await saveAs({ path: source });
    expect(fs.readFileSync(source, "utf8")).toBe("keep");
  });

  // 大小写不敏感的文件系统（macOS 默认 APFS、Windows NTFS）上 `A.txt` 与 `a.txt` 是同一个文件。
  const caseInsensitive = (() => {
    const probe = existing("Probe.txt");
    return fs.existsSync(path.join(path.dirname(probe), "probe.txt"));
  })();

  it.runIf(caseInsensitive)("大小写不敏感的盘上，目标只是大小写不同：不截断来源", async () => {
    const source = existing("Report.txt");
    choose(path.join(path.dirname(source), "report.txt"));
    await saveAs({ path: source }).catch(() => undefined);
    expect(fs.readFileSync(source, "utf8")).toBe("keep");
  });

  const caseVariantInsideSelf = () => {
    const parent = tmp();
    const source = path.join(parent, "Project");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "x.txt"), "x");
    choose(path.join(parent, "project", "inner"));
    return source;
  };

  it.runIf(caseInsensitive)("大小写不敏感的盘上，文件夹存进自己（只差大小写）的子目录：拒绝，不留下套娃目录", async () => {
    const source = caseVariantInsideSelf();
    await expect(saveAs({ path: source })).rejects.toThrow();
    expect(fs.existsSync(path.join(source, "inner"))).toBe(false);
  });

  // 缺陷（低）：save-as.ts 的 `isInside` 按字符串比较，只差大小写就认不出「存进自己里面」；数据没坏是因为 Node 自带的
  // `fs.cp` 兜住了（Electron 45 的 Node 24 同样拒绝，已用 ELECTRON_RUN_AS_NODE 验证），但抛出的是 SystemError，
  // `ipc.ts` 把它当意外异常回「宿主操作失败」并记 ERROR，而不是注释里承诺的用户说法。
  it.runIf(caseInsensitive)("大小写不敏感的盘上，只差大小写的套娃目标也给出「不能把文件夹保存到它自己里面」", async () => {
    const source = caseVariantInsideSelf();
    await expect(saveAs({ path: source })).rejects.toThrow("不能把文件夹保存到它自己里面");
  });
});

// 不变量 5：剪贴板里的文件 URL 读方解码后必须回到原路径；文件名里的 CR/LF 不能把 uri-list 切成多行。
describe("剪贴板文件格式（copiedFilesClipboardEntries）", () => {
  const posix = [
    "/Users/me/a b.txt",
    "/tmp/#hash.txt",
    "/tmp/100%.txt",
    "/tmp/what?.txt",
    "/tmp/中文 文件夹/报告（终稿）.docx",
    "/tmp/a;b,c&d=e+f'g@h.txt",
    "/tmp/line\r\nbreak.txt",
    "/tmp/tab\there.txt",
    "/tmp/back\\slash.txt",
    "/tmp/emoji😀.png",
    "/tmp/dir/",
  ];
  const windows = [
    "C:\\Users\\me\\a b.txt",
    "D:\\报告 #1\\50%?.docx",
    "c:\\lower\\x.txt",
    "\\\\server\\share\\a b#.txt",
    "\\\\服务器\\共享 盘\\文件.txt",
    "C:\\a\r\nb.txt",
  ];

  it.each([["darwin", posix], ["linux", posix], ["win32", windows]] as const)("%s：每个路径一行，解码回原路径", (platform, paths) => {
    const host = HostPlatform.of(platform);
    const entries = copiedFilesClipboardEntries(paths, host);
    const lines = entries["text/uri-list"]!.split("\r\n");
    expect(lines).toHaveLength(paths.length);
    lines.forEach((uri, index) => {
      expect(uri).toMatch(/^file:\/\//);
      expect(uri).not.toMatch(/[\s#?]/);
      const expected = platform === "win32" ? paths[index]!.replace(/^c:/, "C:") : paths[index]!;
      const decoded = fileURLToPath(uri, { windows: platform === "win32" });
      expect(decoded.toLowerCase()).toBe(expected.toLowerCase());
    });
    if (host.gnomeCopiedFiles) {
      const gnome = entries["x-special/gnome-copied-files"]!.split("\n");
      expect(gnome[0]).toBe("copy");
      expect(gnome.slice(1)).toEqual(lines);
    }
  });

  it("Linux 的 GNOME 格式与 uri-list 同一组 URI；macOS、Windows 只写 uri-list", () => {
    expect(Object.keys(copiedFilesClipboardEntries(["/a"], HostPlatform.of("darwin")))).toEqual(["text/uri-list"]);
    expect(Object.keys(copiedFilesClipboardEntries(["C:\\a"], HostPlatform.of("win32")))).toEqual(["text/uri-list"]);
  });
});

// 不变量 4：网页右键的修改类动作在 Agent 操作页面时置灰——菜单开着期间 Agent 才开始操作，用户再点「粘贴」也不能插进去。
describe("网页右键：Agent 修改页面期间不执行改页面的编辑命令", () => {
  function fakeTab() {
    const contents = {
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      isDestroyed: () => false,
      getURL: () => "https://e.com/form",
      getTitle: () => "表单",
      cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn(), undo: vi.fn(), redo: vi.fn(),
    };
    const tab = {
      tabId: "t1", sessionId: 1, displaySessionId: 1, contents,
      operation: null as unknown, initialized: true, dialog: null,
      userEdited: vi.fn(),
    };
    return { tab, contents };
  }
  const params = {
    isEditable: true, selectionText: "", editFlags: { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    linkURL: "", srcURL: "", mediaType: "none", hasImageContents: false, x: 0, y: 0,
  };
  const host = { window: () => undefined, navigate: vi.fn(async () => undefined), pageAction: vi.fn() };

  it("弹出时 Agent 正在操作：粘贴置灰", () => {
    const { tab } = fakeTab();
    tab.operation = { kind: "fill" };
    showPageContextMenu(tab as never, params as never, host);
    expect(menu.entries).toContainEqual(expect.objectContaining({ action: "paste", enabled: false }));
  });

  // 缺陷：置灰只在弹出那一刻判定（page-context-menu.ts 的 `agentModifying: tab.operation !== null`），执行时
  // （`runPageMenuAction`）不再看 `tab.operation`。原生菜单开着时 Agent 照常工作；空闲时弹出、Agent 开始填表后再点「粘贴」，
  // 粘贴就插进 Agent 正在执行的修改里——这正是置灰要防的情形。
  it("弹出时空闲、点选前 Agent 开始操作：不执行粘贴", async () => {
    const { tab, contents } = fakeTab();
    showPageContextMenu(tab as never, params as never, host);
    expect(menu.entries).toContainEqual(expect.objectContaining({ action: "paste", enabled: true }));
    tab.operation = { kind: "fill" };
    menu.run!("paste");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(contents.paste).not.toHaveBeenCalled();
  });

  it("只读的复制在 Agent 操作期间照常执行", async () => {
    const { tab, contents } = fakeTab();
    tab.operation = { kind: "fill" };
    showPageContextMenu(tab as never, { ...params, selectionText: "abc" } as never, host);
    menu.run!("copy");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(contents.copy).toHaveBeenCalledTimes(1);
  });
});
