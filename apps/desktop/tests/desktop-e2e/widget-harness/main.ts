import { app, nativeTheme, session } from "electron";

import { handleAppProtocol, registerAppScheme, APP_ORIGIN } from "../../../electron/main/app-protocol";
import type { BrowserHost } from "../../../electron/main/browser/browser-host";
import { configureBrowserEngine } from "../../../electron/main/browser/browser-partition";
import { desktopClientTools } from "../../../electron/main/desktop-client-tools";
import { RendererRequestPolicy } from "../../../electron/main/renderer-request-policy";

/**
 * 只供 `widget-check.spec.ts` 使用的 Electron 入口：用生产的客户端工具注册表、`app://` 构建产物与出站规则试画卡片，
 * 不经后端与 WebSocket。由 `global-setup.mjs` 打包，生产代码不含任何测试钩子。
 */
registerAppScheme();
configureBrowserEngine();
// 出网要走代理的开发环境：Electron 不读环境变量。
const proxy = process.env.HTTPS_PROXY;
if (proxy) app.commandLine.appendSwitch("proxy-server", new URL(proxy).origin);
app.on("window-all-closed", () => undefined);

void app.whenReady().then(() => {
  app.dock?.hide();
  handleAppProtocol();
  new RendererRequestPolicy(() => null, () => undefined, APP_ORIGIN).install(session.defaultSession);
  const tools = desktopClientTools({} as BrowserHost, { pageUrl: () => `${APP_ORIGIN}/widget-check.html`, session: () => session.defaultSession });
  const callTool = (params: unknown) => tools.handle(params, { signal: new AbortController().signal, meta: {} });
  (globalThis as { widgetHarness?: unknown }).widgetHarness = { callTool, nativeTheme };
});
