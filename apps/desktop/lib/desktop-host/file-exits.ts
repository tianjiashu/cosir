import { desktopHost } from "@/lib/desktop-host";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { currentPlatform } from "@/lib/host-platform/current-platform";

export type FileExitId = "quick-look" | "open-externally" | "reveal";

/** 把一个本机文件交给系统的一种方式；`run` 的失败已在这里提示与记日志，调用方不必再处理。 */
export type FileExit = { id: FileExitId; label: string; run: (absolutePath: string) => void };

function exit(id: FileExitId, label: string, call: (absolutePath: string) => Promise<void>): FileExit {
  return {
    id,
    label,
    run: (absolutePath) => {
      call(absolutePath).catch((error: unknown) => {
        void frontendLog("WARNING", "file_exit_failed", "把文件交给系统失败", { data: { exit: id }, error });
        notify.error(`无法${label}`, { error });
      });
    },
  };
}

let exits: readonly FileExit[] | null = null;

/**
 * 当前平台可用的文件出口（快速查看、用系统应用打开、在文件管理器中显示），文件浏览器的空态与「更多」、文件条目菜单
 * （`FileEntryActions`）、Skill 详情共用这一份。各平台有哪些出口只看平台的 `fileCapabilities`（快速查看只有 macOS 有；宿主按同一份事实拒绝），对任何文件都给：
 * 系统不认识的格式也会显示文件名、大小与图标，比不给入口好。没有桌面宿主（浏览器开发、E2E 不装假宿主时）一项都没有，
 * 界面据此不显示入口，不出现点了没反应的按钮。路径由调用方给出存在的绝对路径，宿主再确认一次。首次调用时求值并缓存。
 */
export function fileExits(): readonly FileExit[] {
  const platform = currentPlatform();
  exits ??= desktopHost === null ? [] : [
    ...(platform.fileCapabilities.quickLook ? [exit("quick-look", "快速查看", desktopHost.files.quickLook)] : []),
    exit("open-externally", "用系统应用打开", desktopHost.files.openExternally),
    exit("reveal", revealLabel(platform.fileManagerName), desktopHost.files.reveal),
  ];
  return exits;
}

/** 「在 X 中显示」：西文名两侧留空格（如「在 Finder 中显示」），中文名紧挨着写；平台没有统一名字时说文件夹。 */
function revealLabel(fileManager: string | null): string {
  if (fileManager === null) return "在文件夹中显示";
  return /^[\x20-\x7e]+$/.test(fileManager) ? `在 ${fileManager} 中显示` : `在${fileManager}中显示`;
}

/** 某一种出口；当前环境没有它（没有桌面宿主、平台不支持）时为 undefined。 */
export function fileExit(id: FileExitId): FileExit | undefined {
  return fileExits().find((item) => item.id === id);
}
