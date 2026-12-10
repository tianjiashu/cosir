import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  write: vi.fn<(items: unknown[]) => Promise<void>>(async () => undefined),
  showSaveDialog: vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePath?: string }>>(),
  downloads: "",
}));
vi.mock("electron", () => ({
  clipboard: { write: electron.write },
  // 记下构造参数即可：真实的 ClipboardItem 只在 Electron 里有。
  ClipboardItem: class { constructor(readonly entries: Record<string, string>) {} },
  app: { getPath: () => electron.downloads },
  dialog: { showSaveDialog: electron.showSaveDialog },
}));
vi.mock("@/electron/main/window", () => ({ getMainWindow: () => null }));
vi.mock("@/electron/main/desktop-log", () => ({ logDesktopEvent: vi.fn() }));
const host = vi.hoisted(() => ({ platform: process.platform as string }));
vi.mock("@/electron/main/host-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of(host.platform) };
});

import { copiedFilesClipboardEntries, copyFilesToClipboard } from "@/electron/main/files/file-clipboard";
import { saveAs } from "@/electron/main/files/save-as";
import { HostPlatform } from "@/electron/shared/host-platform";

afterEach(() => {
  host.platform = process.platform;
  vi.clearAllMocks();
});

// 目的：复制的是文件本身——粘贴到访达、资源管理器、Nautilus 得到文件；潜在缺陷：路径里的空格、`#`、`%`、中文没编码，
// 粘贴出的文件名错乱或找不到；Linux 只写 uri-list 时 GNOME 文件管理器粘贴没反应。
describe("复制文件的剪贴板格式", () => {
  it("macOS：每个路径一个 file URL，CRLF 分隔，不另写 GNOME 格式", () => {
    expect(copiedFilesClipboardEntries(["/Users/me/报告 #1.docx", "/tmp/50%?"], HostPlatform.of("darwin"))).toEqual({
      "text/uri-list": "file:///Users/me/%E6%8A%A5%E5%91%8A%20%231.docx\r\nfile:///tmp/50%25%3F",
    });
  });

  it("Windows：按 Windows 路径语法转成 file URL（盘符、UNC），由 Chromium 写成 CF_HDROP", () => {
    expect(copiedFilesClipboardEntries(["C:\\Users\\a b\\x.txt", "\\\\server\\share\\y.txt"], HostPlatform.of("win32"))).toEqual({
      "text/uri-list": "file:///C:/Users/a%20b/x.txt\r\nfile://server/share/y.txt",
    });
  });

  it("Linux：另写 GNOME 的 x-special/gnome-copied-files（首行 copy，LF 分隔，末尾无换行）", () => {
    expect(copiedFilesClipboardEntries(["/home/me/a b.txt", "/home/me/dir"], HostPlatform.of("linux"))).toEqual({
      "text/uri-list": "file:///home/me/a%20b.txt\r\nfile:///home/me/dir",
      "x-special/gnome-copied-files": "copy\nfile:///home/me/a%20b.txt\nfile:///home/me/dir",
    });
  });

  it("各格式放进同一个剪贴板项、一次写入（分次写会互相覆盖）", async () => {
    host.platform = "linux";
    await copyFilesToClipboard(["/home/me/a.txt"]);
    expect(electron.write).toHaveBeenCalledTimes(1);
    const [items] = electron.write.mock.calls[0]!;
    expect(items).toHaveLength(1);
    expect(Object.keys((items[0] as { entries: Record<string, string> }).entries)).toEqual(["text/uri-list", "x-special/gnome-copied-files"]);
  });
});

// 目的：另存为复制到用户选的位置；潜在缺陷：取消也写文件、保存到来源自身时把文件截断成空、覆盖已存在的文件夹时删掉
// 用户的内容、文件夹存进自己的子目录无限递归。
describe("另存为", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "save-as-"));
  const choose = (filePath: string | null) => {
    electron.showSaveDialog.mockResolvedValueOnce(filePath === null ? { canceled: true } : { canceled: false, filePath });
  };

  it("默认位置是下载目录加来源文件名；取消时返回 null、不写任何东西", async () => {
    electron.downloads = tmp();
    const source = path.join(tmp(), "a.txt");
    fs.writeFileSync(source, "hello");
    choose(null);
    await expect(saveAs({ path: source })).resolves.toBeNull();
    expect(electron.showSaveDialog.mock.calls[0]![0]).toMatchObject({ defaultPath: path.join(electron.downloads, "a.txt") });
    expect(fs.readdirSync(electron.downloads)).toEqual([]);
  });

  it("复制文件、写字节（建议名作默认名），覆盖已存在的文件", async () => {
    const source = path.join(tmp(), "a.txt");
    fs.writeFileSync(source, "hello");
    const target = path.join(tmp(), "b.txt");
    fs.writeFileSync(target, "old");
    choose(target);
    await expect(saveAs({ path: source })).resolves.toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe("hello");

    electron.downloads = tmp();
    const shot = path.join(tmp(), "shot.png");
    choose(shot);
    await expect(saveAs({ bytes: new Uint8Array([1, 2, 3]), name: "截图.png" })).resolves.toBe(shot);
    expect(electron.showSaveDialog.mock.calls.at(-1)![0]).toMatchObject({ defaultPath: path.join(electron.downloads, "截图.png") });
    expect([...fs.readFileSync(shot)]).toEqual([1, 2, 3]);
  });

  it("目录递归复制；目标已存在或在来源之内时拒绝，不删除任何东西", async () => {
    const source = path.join(tmp(), "project");
    fs.mkdirSync(path.join(source, "sub"), { recursive: true });
    fs.writeFileSync(path.join(source, "sub", "x.txt"), "x");
    const target = path.join(tmp(), "copy");
    choose(target);
    await saveAs({ path: source });
    expect(fs.readFileSync(path.join(target, "sub", "x.txt"), "utf8")).toBe("x");

    choose(target);
    await expect(saveAs({ path: source })).rejects.toThrow("已存在");
    choose(path.join(source, "sub", "inner"));
    await expect(saveAs({ path: source })).rejects.toThrow("不能把文件夹保存到它自己里面");
    expect(fs.existsSync(path.join(source, "sub", "inner"))).toBe(false);

    const file = path.join(tmp(), "a.txt");
    fs.writeFileSync(file, "a");
    choose(target);
    await expect(saveAs({ path: file })).rejects.toThrow("是已存在的文件夹");
    expect(fs.readFileSync(path.join(target, "sub", "x.txt"), "utf8")).toBe("x");
  });

  it("保存到来源自身时什么也不做（不截断）", async () => {
    const source = path.join(tmp(), "a.txt");
    fs.writeFileSync(source, "keep");
    choose(source);
    await expect(saveAs({ path: source })).resolves.toBe(source);
    expect(fs.readFileSync(source, "utf8")).toBe("keep");
  });
});
