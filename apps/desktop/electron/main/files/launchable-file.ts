import fs from "node:fs";
import path from "node:path";

import type { HostPlatform } from "../../shared/host-platform";
import { currentPlatform } from "../host-platform";

/**
 * 这个文件交给系统打开（`shell.openPath`）会不会被运行。路径本身与符号链接解析后的真实路径都看：叫 `report.pdf`
 * 的链接可以指向程序。只按后缀（平台的 `launchableExtensions`）与执行权限判断，不读文件内容；调用方已确认路径存在。
 *
 * 执行权限只认无后缀的：有后缀时系统按后缀选应用，带执行权限的 `.py` 照样在编辑器里打开。
 */
export function isLaunchable(target: string, platform: HostPlatform = currentPlatform()): boolean {
  const candidates = new Set([target, fs.realpathSync(target)]);
  return [...candidates].some((candidate) =>
    platform.launchableExtensions.has(path.extname(candidate).toLowerCase())
    || (platform.runsExecutableWithoutExtension && executableWithoutExtension(candidate)));
}

function executableWithoutExtension(target: string): boolean {
  if (path.extname(target) !== "") return false;
  const stat = fs.statSync(target);
  return stat.isFile() && (stat.mode & 0o111) !== 0;
}
