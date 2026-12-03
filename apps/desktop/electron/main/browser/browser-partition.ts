import path from "node:path";

import { app, session, type DownloadItem, type Session, type WebContents, type WebPreferences } from "electron";

import { logDesktopEvent } from "../desktop-log";
import { observeCookieChanges } from "./diagnostics/cookie-changes";

/**
 * 内置浏览器的持久分区：全部 Session 共用一个，登录一次处处可用（决定见设计稿「分区粒度」）；与应用自身的
 * 默认会话隔离，网页拿不到渲染进程的存储与权限。
 */
const BROWSER_PARTITION = "persist:cosir-browser";

/** 内置浏览器分区的 Electron 会话；只能在应用 ready 之后取。 */
export function browserPartitionSession(): Session {
  return session.fromPartition(BROWSER_PARTITION);
}

/**
 * 每个标签页的 webPreferences；新建的标签与页面开出的标签（`setWindowOpenHandler` 的
 * `overrideBrowserWindowOptions`）共用这一份，否则开出的页面会少了弹窗接管。
 * - `preload` + `nodeIntegrationInSubFrames`：网页 preload 接管 JS 弹窗，每个框架都运行
 *   （`electron/preload/browser-page.ts`）。
 * - `disableDialogs`：preload 之外仍可能走到 Electron 默认弹窗（如 `beforeunload`）。标签多数时候停在从不显示的
 *   停靠窗口里（`TabParkingWindow`），没人能作答（视图曾脱离窗口时实测会卡住主进程），所以保持关闭。
 * - `defaultEncoding`：没声明编码的页面按 UTF-8 解码；否则 Chromium 按系统语言猜，中文页会成乱码。
 */
export function browserPageWebPreferences(): WebPreferences {
  return {
    partition: BROWSER_PARTITION,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: true,
    preload: path.join(__dirname, "browser-page-preload.cjs"),
    disableDialogs: true,
    defaultEncoding: "UTF-8",
  };
}

/** 分区级事件按来源网页找到所属 Session 处理；由 `BrowserHost` 实现（它持有全部标签与下载登记）。 */
export type BrowserSessionEvents = {
  download(source: WebContents, item: DownloadItem): void;
};

/**
 * 分区级设置，宿主就绪后调用一次：
 * - 站点权限（剪贴板、全屏、通知、定位、摄像头、麦克风、录屏……）一律授权：先能用，询问与限制留给统一的安全设计
 *   （AGENTS.md 待办「安全与权限」）。权限检查走 Electron 默认（授权）；请求只在这里落日志，便于排查谁用了什么。
 * - 下载登记到来源标签所属的 Session，落盘到标签创建时定下的下载目录（`downloads.ts`）。
 * - Cookie 变化落进网络诊断日志（`diagnostics/cookie-changes.ts`）。
 */
export function configureBrowserSession(events: BrowserSessionEvents): void {
  const browserSession = browserPartitionSession();
  observeCookieChanges(browserSession);
  browserSession.setPermissionRequestHandler((webContents, permission, callback) => {
    logDesktopEvent("INFO", "browser", "browser_permission_granted", { permission, url: webContents.getURL().slice(0, 200) });
    callback(true);
  });
  browserSession.on("will-download", (_event, item, webContents) => events.download(webContents, item));
}

/**
 * 内置浏览器的进程级设置，须在 app 就绪、任何 WebContents 创建之前调用一次（宿主入口与测试入口共用）。
 *
 * - 唯一默认 UA，popup 的首个请求也从这里取。去掉 `Electron/x`：带它的 UA 会被不少网站当成异常客户端（拒绝登录、
 *   降级页面）。
 * - `CDPScreenshotNewSurface`：不开时，窗口不显示（停靠窗口、隐藏到托盘的主窗口）里的网页不出帧，
 *   `Page.captureScreenshot` 一直等不到一帧，以 `PAGE_UNRESPONSIVE` 超时（Windows / Linux 实测）。开了以后截图另起
 *   一块绘制面、与窗口是否显示无关。这是 Chromium 的启用开关；宿主没有其他 `enable-features`，后加的同名开关会
 *   覆盖它，要加时合并在这里。
 */
export function configureBrowserEngine(): void {
  app.userAgentFallback = app.userAgentFallback.replace(/ Electron\/\S+/, "");
  app.commandLine.appendSwitch("enable-features", "CDPScreenshotNewSurface");
}

