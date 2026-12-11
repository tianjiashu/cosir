import { app, BrowserWindow, session } from "electron";

import { BrowserHost } from "../../../electron/main/browser/browser-host";
import { configureBrowserSession, configureBrowserEngine } from "../../../electron/main/browser/browser-partition";
import { desktopClientTools } from "../../../electron/main/desktop-client-tools";

/**
 * 只供 `browser-engine.spec.ts` 使用的 Electron 入口：在真实 Electron 里直接驱动 `BrowserHost`，或经与生产相同的
 * 客户端工具注册表（`callTool`：按契约校验信封与蛇形参数、守时限、按 `wire.ts` 出线上形状）调用，不经后端与 WebSocket。
 * 由 `global-setup.mjs` 打包，生产代码不含任何测试钩子。
 */
configureBrowserEngine();
app.on("window-all-closed", () => undefined);

void app.whenReady().then(() => {
  // 不打扰正在用电脑的人：不显示窗口、不在 Dock 里出现、不抢焦点。视图挂在隐藏窗口上时摆放、缩放与点击照常
  // （实测）；后台标签的点击靠焦点模拟，与窗口是否可见无关。
  app.dock?.hide();
  // 摆放用例需要一个主窗口；内容无关紧要。
  const window = new BrowserWindow({ width: 1000, height: 700, show: false });
  void window.loadURL("about:blank");
  // 与生产同一契约：窗口销毁后取到 null（`getMainWindow`），退出前先收掉全部标签（`app.ts` 的 will-quit）。
  const host = new BrowserHost(() => (window.isDestroyed() ? null : window));
  app.on("will-quit", () => host.closeAll());
  configureBrowserSession(host);
  // 这里只驱动浏览器工具；卡片试画另有 `widget-harness`。
  const tools = desktopClientTools(host, { pageUrl: () => "about:blank", session: () => session.defaultSession });
  const callTool = (params: unknown) => tools.handle(params, { signal: new AbortController().signal, meta: {} });
  (globalThis as { browserHarness?: unknown }).browserHarness = { host, window, callTool };
});
