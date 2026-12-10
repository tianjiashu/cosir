import type { DragEvent as ReactDragEvent } from "react";

import type { SaveAsSource } from "@/electron/shared/host-contract";
import { desktopHost } from "@/lib/desktop-host";
import { fileExit } from "@/lib/desktop-host/file-exits";
import { currentPlatform } from "@/lib/host-platform/current-platform";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";

/**
 * 应用里的文件与系统互通的渲染侧出口：把文件本身复制进系统剪贴板、另存为、拖到访达或其他应用。各内容面（对象动作、
 * 图片、面板）只经这里调宿主，结果提示与失败日志在这里一处做完，调用方不必再处理。
 *
 * 可用性：没有桌面宿主（浏览器开发、未装假宿主的 E2E）时都不可用，界面据此不显示入口；复制文件另看平台
 * `fileCapabilities.copyFiles`（宿主按同一份事实实现）。`options.source` 是发起位置（如 `object_menu`），只进日志。
 */

export function canCopyFiles(): boolean {
  return desktopHost !== null && currentPlatform().fileCapabilities.copyFiles;
}

export function canSaveAs(): boolean {
  return desktopHost !== null;
}

export function canDragOut(): boolean {
  return desktopHost !== null;
}

/** 文件或目录本身进系统剪贴板（粘贴得到的是文件，不是路径文字）。 */
export function copyFilesToClipboard(absolutePaths: string[], options: { source: string }): void {
  const host = desktopHost;
  if (!host || absolutePaths.length === 0) return;
  host.files.copy(absolutePaths).then(
    () => notify.success("已复制文件"),
    (error: unknown) => {
      void frontendLog("WARNING", "file_copy_failed", "复制文件到剪贴板失败", { data: { source: options.source, count: absolutePaths.length }, error });
      notify.error("无法复制文件", { error });
    },
  );
}

/** 原生「存储为」后保存一份；成功提示保存位置并给「在 X 中显示」，取消不提示。 */
export function saveAs(source: SaveAsSource, options: { source: string }): void {
  const host = desktopHost;
  if (!host) return;
  const kind = "path" in source ? "path" : "bytes";
  host.files.saveAs(source).then(
    (savedPath) => {
      if (savedPath === null) return;
      const reveal = fileExit("reveal");
      notify.success(`已保存到 ${savedPath}`, reveal ? { action: { label: reveal.label, onClick: () => reveal.run(savedPath) } } : undefined);
    },
    (error: unknown) => {
      void frontendLog("WARNING", "file_save_as_failed", "另存为失败", { data: { source: options.source, kind }, error });
      notify.error("无法保存", { error });
    },
  );
}

/**
 * 在 dragstart 里调用：取消页面自己的拖动（否则 Chromium 的 HTML5 拖动与系统拖动抢同一次手势），改由宿主发起系统拖动，
 * 拖到访达、聊天软件得到文件本身；拖回自己的窗口时同样得到带路径的 `File`。没有宿主或没有路径时不拦截，页面拖动照常。
 */
export function startFileDrag(event: DragEvent | ReactDragEvent, absolutePaths: string[]): void {
  const host = desktopHost;
  if (!host || absolutePaths.length === 0) return;
  event.preventDefault();
  host.files.startDrag(absolutePaths);
}
