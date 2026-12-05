import { describe, expect, it } from "vitest";

import { HostPlatform } from "@/electron/shared/host-platform";
import { LocalPath } from "@/lib/files/local-path";

const posix = (raw: string) => LocalPath.parse(raw, HostPlatform.of("linux"));
const mac = (raw: string) => LocalPath.parse(raw, HostPlatform.of("darwin"));
const win = (raw: string) => LocalPath.parse(raw, HostPlatform.of("win32"));

// 目的：同一个本机位置只有一种写法、一种比较口径，按平台定；潜在缺陷：换种写法（`..`、`//`、大小写、`\`、UNC、`\\?\`）
// 被当成另一个位置，开出第二个标签或把工作区内的文件送进本机标签。
describe("LocalPath 的唯一写法", () => {
  it("POSIX：合并 . / .. / 多余分隔符，.. 截在根上；`\\` 是普通字符、盘符不是绝对路径", () => {
    expect(posix("/Users/me//repo/./src/../a.ts")?.text).toBe("/Users/me/repo/a.ts");
    expect(posix("/Users/me/repo/")?.text).toBe("/Users/me/repo");
    expect(posix("/../../etc")?.text).toBe("/etc");
    expect(posix("/")?.text).toBe("/");
    expect(posix(String.raw`/a\b`)?.text).toBe(String.raw`/a\b`);
    for (const raw of ["a/b", "./a", "", "~/a", String.raw`C:\x`, "C:/x"]) expect(posix(raw), raw).toBeNull();
  });

  it("Windows：盘符大写、分隔符统一为 /、根写作 C:/", () => {
    expect(win(String.raw`c:\Users\me\.\notes\..\a.txt`)?.text).toBe("C:/Users/me/a.txt");
    expect(win("C:/")?.text).toBe("C:/");
    expect(win(String.raw`C:\..\x`)?.text).toBe("C:/x");
    // 只有 `C:` 是驱动器上的当前目录，`\x` 指当前驱动器：都不是确定的位置。
    for (const raw of ["C:", "C:x", String.raw`\Users\me`, "/Users/me", "a\\b"]) expect(win(raw), raw).toBeNull();
  });

  it("Windows：UNC 根写作 //server/share，`\\\\?\\` 与 `\\\\.\\` 前缀剥掉后再认", () => {
    expect(win(String.raw`\\server\share\a.txt`)?.text).toBe("//server/share/a.txt");
    expect(win("//server/share/dir/")?.text).toBe("//server/share/dir");
    expect(win(String.raw`\\server\share\..\..\x`)?.text).toBe("//server/share/x");
    expect(win(String.raw`\\?\C:\x\y.ts`)?.text).toBe("C:/x/y.ts");
    expect(win(String.raw`\\?\UNC\server\share\a`)?.text).toBe("//server/share/a");
    expect(win(String.raw`\\.\C:\x`)?.text).toBe("C:/x");
    for (const raw of [String.raw`\\server`, String.raw`\\server\\`, String.raw`\\?\pipe\x`]) expect(win(raw), raw).toBeNull();
  });

  it("原生写法与 file 地址", () => {
    expect(win(String.raw`c:/Users/me/a b.html`)?.native).toBe(String.raw`C:\Users\me\a b.html`);
    expect(win("//server/share/a")?.native).toBe(String.raw`\\server\share\a`);
    expect(posix("/Users/me/a.html")?.native).toBe("/Users/me/a.html");
    expect(posix("/Users/x/测试/a b.html")?.fileUrl).toBe("file:///Users/x/%E6%B5%8B%E8%AF%95/a%20b.html");
    expect(win(String.raw`C:\site\index.html`)?.fileUrl).toBe("file:///C:/site/index.html");
    expect(win(String.raw`\\server\share\r.html`)?.fileUrl).toBe("file://server/share/r.html");
  });

  it("of 只收绝对路径", () => {
    expect(LocalPath.of("/a", HostPlatform.of("linux")).text).toBe("/a");
    expect(() => LocalPath.of("a", HostPlatform.of("linux"))).toThrow();
    expect(() => LocalPath.of("", HostPlatform.of("darwin"))).toThrow();
  });
});

describe("LocalPath 的比较口径", () => {
  it("Linux 区分大小写，macOS 与 Windows 不区分", () => {
    expect(posix("/home/me/Repo/a.ts")!.relativeTo(posix("/home/me/repo")!)).toBeNull();
    expect(mac("/Users/Me/Repo/a.ts")!.relativeTo(mac("/Users/me/repo")!)).toBe("a.ts");
    expect(win("c:/users/ME/notes/a.md")!.relativeTo(win(String.raw`C:\Users\me\notes`)!)).toBe("a.md");
    expect(win(String.raw`\\SERVER\Share\a`)!.relativeTo(win("//server/share")!)).toBe("a");
    expect(win("D:/x")!.relativeTo(win("C:/")!)).toBeNull();
    expect(win("//server/share/a")!.relativeTo(win("//server/other")!)).toBeNull();
  });

  it("根本身是 \"\"，按段比较不被同前缀的兄弟目录骗过", () => {
    expect(posix("/repo")!.relativeTo(posix("/repo/")!)).toBe("");
    expect(posix("/repository/a.ts")!.relativeTo(posix("/repo")!)).toBeNull();
    expect(posix("/repo/src/a.ts")!.relativeTo(posix("/")!)).toBe("repo/src/a.ts");
    expect(posix("/Users/me")!.contains(posix("/Users/me/a")!)).toBe(true);
    expect(posix("/Users/me")!.contains(posix("/Users/meow/a")!)).toBe(false);
    expect(posix("/")!.contains(posix("/tmp")!)).toBe(true);
    expect(win(String.raw`C:\Users\me\notes`)!.contains(win("c:/Users/me/notes/a.md")!)).toBe(true);
    expect(mac("/users/ME/")!.relativeTo(mac("/Users/me")!)).toBe("");
    expect(posix("/users/me")!.relativeTo(posix("/Users/me")!)).toBeNull();
  });

  it("纯文本匹配式：Windows 两种分隔符都认，大小写标志随平台", () => {
    const winRoot = win(String.raw`C:\Users\John Smith\repo`)!;
    const winPattern = new RegExp(winRoot.textPattern(), winRoot.regexFlags);
    for (const text of [String.raw`C:\Users\John Smith\repo`, "c:/users/john smith/REPO"]) expect(winPattern.test(text), text).toBe(true);
    const uncRoot = win(String.raw`\\server\share\repo`)!;
    expect(new RegExp(uncRoot.textPattern(), uncRoot.regexFlags).test("//server/share/repo")).toBe(true);
    const linuxRoot = posix("/home/me/repo")!;
    expect(linuxRoot.regexFlags).toBe("");
    expect(new RegExp(`^${linuxRoot.textPattern()}$`, linuxRoot.regexFlags).test("/home/me/Repo")).toBe(false);
    expect(mac("/Users/me/repo")!.regexFlags).toBe("i");
  });
});

describe("LocalPath 的层级", () => {
  it("上一级停在根，名字与文件系统根", () => {
    expect(posix("/Users/me/a.md")!.parent().text).toBe("/Users/me");
    expect(posix("/a.md")!.parent().text).toBe("/");
    expect(posix("/")!.parent().text).toBe("/");
    expect(win("C:/a.txt")!.parent().text).toBe("C:/");
    expect(win(String.raw`\\server\share\a`)!.parent().text).toBe("//server/share");
    expect(win("//server/share")!.parent().text).toBe("//server/share");
    expect(posix("/Users/me")!.filesystemRoot.text).toBe("/");
    expect(win("C:/Users")!.filesystemRoot.text).toBe("C:/");
    expect(win("//server/share/a/b")!.filesystemRoot.text).toBe("//server/share");
    expect([posix("/Users/me")!.name, posix("/")!.name, win("C:/")!.name, win("//s/sh")!.name]).toEqual(["me", "/", "C:/", "//s/sh"]);
    expect([posix("/")!.isFilesystemRoot, win("//s/sh/a")!.isFilesystemRoot]).toEqual([true, false]);
  });

  it("join 按平台分隔符走相对写法，.. 截在根上", () => {
    expect(posix("/Users/me/notes")!.join("../repo/src/a.ts").text).toBe("/Users/me/repo/src/a.ts");
    expect(posix("/repo")!.join("").text).toBe("/repo");
    expect(posix("/repo")!.join(String.raw`a\b`).text).toBe(String.raw`/repo/a\b`);
    expect(win("C:/repo")!.join(String.raw`src\a.ts`).text).toBe("C:/repo/src/a.ts");
    expect(win("C:/repo")!.join("../../../x").text).toBe("C:/x");
  });
});
