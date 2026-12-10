import path from "node:path";
import { pathToFileURL } from "node:url";
import { clipboard, ClipboardItem } from "electron";

import type { HostPlatform } from "../../shared/host-platform";
import { logDesktopEvent } from "../desktop-log";
import { currentPlatform } from "../host-platform";

/**
 * 把本机文件或目录本身放进系统剪贴板：粘贴到访达、资源管理器、文件管理器、微信、飞书时得到的是文件，不是路径文字。
 *
 * 平台格式不自己拼：Electron 45 的剪贴板项把 `text/uri-list` 交给 Chromium 的 `WriteFilenames`，由它写成各平台的
 * 「已复制文件」格式（macOS `NSFilenamesPboardType` / 文件 URL、Windows `CF_HDROP` 的 DROPFILES、Linux
 * `text/uri-list`）。不走原始格式（`electron application/osclipboard;format=...`）：Windows 上它按名字注册新格式，
 * 写不出系统预定义的 `CF_HDROP`；`writeBuffer` 在 Electron 45 已移除。
 *
 * 同一个剪贴板项里的各格式一次原子提交（`clipboard.write`），所以 Linux 另写的 GNOME 格式与 uri-list 不会互相覆盖。
 * 路径已由 `ipc.ts` 确认是存在的绝对路径。
 */
export async function copyFilesToClipboard(absolutePaths: readonly string[]): Promise<void> {
  const entries = copiedFilesClipboardEntries(absolutePaths, currentPlatform());
  await clipboard.write([new ClipboardItem(entries)]);
  logDesktopEvent("INFO", "file_actions", "files_copied_to_clipboard", {
    count: absolutePaths.length,
    extensions: [...new Set(absolutePaths.map((item) => path.extname(item).toLowerCase()))].slice(0, 10),
    formats: Object.keys(entries),
  });
}

/**
 * 剪贴板项的各格式（MIME → 文本）：`text/uri-list` 按 RFC 2483 每行一个 `file://` URI、CRLF 分隔；平台要求时
 * 另加 GNOME 的 `x-special/gnome-copied-files`（首行动作 `copy`，其后每行一个 URI，LF 分隔，末尾不带换行）。
 *
 * 文件 URL 按平台的路径语法转换（`C:\a b` → `file:///C:/a%20b`），`%`、`#`、`?` 与非 ASCII 字符都百分号编码，
 * 读方（Chromium、Nautilus）解码回原路径。纯函数，便于按三个平台单测。
 */
export function copiedFilesClipboardEntries(absolutePaths: readonly string[], platform: HostPlatform): Record<string, string> {
  const uris = absolutePaths.map((item) => pathToFileURL(item, { windows: platform.pathSyntax === "windows" }).href);
  return {
    "text/uri-list": uris.join("\r\n"),
    ...(platform.gnomeCopiedFiles ? { "x-special/gnome-copied-files": ["copy", ...uris].join("\n") } : {}),
  };
}
