import { HostPlatform } from "@/electron/shared/host-platform";
import { desktopHost } from "@/lib/desktop-host";

let platform: HostPlatform | null = null;

/**
 * 渲染进程的当前平台：渲染进程里唯一判断平台的地方，键位、粘贴、ConPTY 选项、路径规则与标题栏都经它，同一次运行
 * 给出一致的答案。以宿主报告的为准（preload 已把未知平台归一成 linux）；浏览器开发与 E2E 没有宿主，才按
 * `navigator` 推断。首次调用时求值并缓存；测试 mock 本模块切平台。
 *
 * 收不进来的：CodeMirror、xterm 与 react-hotkeys-hook 自己按 `navigator` 判断平台（如 CodeMirror 的 `Mod`、
 * react-hotkeys-hook 的 `mod`）。所以交给它们的键位一律先按这里换成具体修饰键（`resolveShortcutKeys`），不把
 * `mod` 留给库解释。
 */
export function currentPlatform(): HostPlatform {
  platform ??= HostPlatform.of(desktopHost?.platform ?? inferFromNavigator());
  return platform;
}

function inferFromNavigator(): string {
  if (typeof navigator === "undefined") return "linux";
  const name = navigator.platform || navigator.userAgent;
  if (/mac|iphone|ipad/i.test(name)) return "darwin";
  if (/win/i.test(name)) return "win32";
  return "linux";
}
