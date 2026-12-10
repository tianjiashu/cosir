import fs from "node:fs";
import path from "node:path";

import type { SaveAsSource } from "../../shared/host-contract";
import { HostUserError } from "../host-user-error";

/**
 * 文件类宿主通道的入参校验，只由 `ipc.ts`（渲染进程到宿主的信任边界）调用；通过后 `files/` 下的实现直接信任。
 * 失败一律抛 `HostUserError`，消息原样给用户看。
 */

/** 一次复制、拖动最多带多少个路径：界面上的多选不会更多，挡住异常的大数组。 */
export const MAX_FILE_PATHS = 100;
/**
 * 「另存为」字节来源的上限：这类内容是用户附件、截图等应用资源，渲染进程整块读进内存再经 IPC 搬一遍；
 * 更大的应当已是本机文件，按路径复制。
 */
export const MAX_SAVE_AS_BYTES = 100 * 1024 * 1024;

/** 存在的绝对路径（显示、打开、快速查看对不存在的路径都会「没反应」或开出空白窗口）。 */
export function parseExistingPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096 || !path.isAbsolute(value)) throw new HostUserError("文件路径不合法");
  if (!fs.existsSync(value)) throw new HostUserError("文件已不存在");
  return value;
}

/** 1–`MAX_FILE_PATHS` 个存在的绝对路径（复制到剪贴板、系统拖动）；重复的只留一个，顺序不变。 */
export function parseExistingPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILE_PATHS) throw new HostUserError("文件列表不合法");
  // `Array.from` 逐个下标取值：IPC 的结构化克隆保留稀疏数组的空洞，`map` 会跳过空洞、让它不经校验漏出去。
  return [...new Set(Array.from(value, (item: unknown) => parseExistingPath(item)))];
}

/** 缩略图边长：渲染进程只按显示尺寸的两倍要，限制在合理范围内，避免一次生成超大图。 */
export function parseThumbnailEdge(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 16 || (value as number) > 1024) throw new HostUserError("缩略图尺寸不合法");
  return value as number;
}

/** 「另存为」的来源：存在的本机路径，或不超过上限的字节加一个单纯的文件名。 */
export function parseSaveAsSource(value: unknown): SaveAsSource {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HostUserError("另存为参数不合法");
  const source = value as Record<string, unknown>;
  if ("path" in source) return { path: parseExistingPath(source.path) };
  if (!(source.bytes instanceof Uint8Array)) throw new HostUserError("另存为参数不合法");
  if (source.bytes.byteLength > MAX_SAVE_AS_BYTES) throw new HostUserError("内容太大，无法另存为");
  return { bytes: source.bytes, name: parseFileName(source.name) };
}

/**
 * 建议文件名只能是一个名字：它会拼到对话框的默认目录后面，带分隔符或 `..` 就能把默认位置指到别处。两种分隔符都拒绝
 * （不按当前平台放行 `\`），名字来自应用资源，正常不会含它们。
 */
function parseFileName(value: unknown): string {
  if (typeof value !== "string") throw new HostUserError("文件名不合法");
  const name = value.trim();
  if (!name || name === "." || name === ".." || name.length > 255 || /[/\\\0]/.test(name)) throw new HostUserError("文件名不合法");
  return name;
}
