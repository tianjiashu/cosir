import fs from "node:fs";
import path from "node:path";
import { nativeImage, type NativeImage, type WebContents } from "electron";

import { iconPath } from "../app-icon";
import { logDesktopEvent } from "../desktop-log";

/** 拖动图标的边长（逻辑像素）：跟随光标的小图，与访达拖动单个文件时的大小相近。 */
const DRAG_ICON_EDGE = 64;
/** 只给不超过这么大的图片做缩略：解码在主线程同步进行，大图会让拖动起步卡顿。 */
const PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
/** `nativeImage.createFromPath` 三平台都能解码的格式。 */
const PREVIEW_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);

let fallbackIcon: NativeImage | null = null;

/**
 * 从页面的 dragstart 发起系统拖动，把本机文件拖到访达、资源管理器或其他应用（也能落回自己的窗口，得到带路径的 `File`）。
 *
 * 必须在页面 dragstart 的同一轮里发起：渲染进程用单向消息（`ipcRenderer.send`）交来，这里同步调 `startDrag`，
 * 不能有 await——等 invoke 往返或异步取系统文件图标（`app.getFileIcon`）时鼠标已经松开，拖动不会开始。
 * 所以图标也要同步可得且非空（macOS 上空图标会让拖动直接失败）：单张小图片用缩小的自身，其余用应用图标。
 * 路径已由 `ipc.ts` 确认是存在的绝对路径。
 */
export function startFileDrag(sender: WebContents, absolutePaths: readonly string[]): void {
  sender.startDrag({ file: absolutePaths[0]!, files: [...absolutePaths], icon: dragIcon(absolutePaths) });
  logDesktopEvent("INFO", "file_actions", "file_drag_started", { count: absolutePaths.length });
}

function dragIcon(absolutePaths: readonly string[]): NativeImage {
  const preview = absolutePaths.length === 1 ? imagePreview(absolutePaths[0]!) : null;
  return preview ?? (fallbackIcon ??= nativeImage.createFromPath(iconPath("icon.png")).resize({ width: DRAG_ICON_EDGE, height: DRAG_ICON_EDGE }));
}

function imagePreview(target: string): NativeImage | null {
  if (!PREVIEW_EXTENSIONS.has(path.extname(target).toLowerCase())) return null;
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > PREVIEW_MAX_BYTES) return null;
  const image = nativeImage.createFromPath(target);
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const scale = DRAG_ICON_EDGE / Math.max(width, height, 1);
  return scale >= 1 ? image : image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
}
