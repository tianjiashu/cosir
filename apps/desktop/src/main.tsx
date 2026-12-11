import React from "react";
import ReactDOM from "react-dom/client";
import "@/styles/globals.css";
import { RootErrorBoundary } from "@/components/render-isolation/root-error-boundary";
import { frontendLog } from "@/lib/logging/frontend-log";
import { installGlobalFrontendErrorHandlers } from "@/lib/logging/global-error-handlers";
import { desktopHost } from "@/lib/desktop-host";
import { currentPlatform } from "@/lib/host-platform/current-platform";
import { initHighlighting } from "@/lib/syntax/highlighter";
import { installFormulaCopy } from "@/lib/text-selection/copy-selection";
import { installThemePreferenceSync } from "@/lib/theme/theme-preference";
import { App } from "./App";

installGlobalFrontendErrorHandlers();
installThemePreferenceSync();
installFormulaCopy();
// 首帧前打上标题栏形态，globals.css 据此给出左右安全区，避免先按无安全区渲染再跳动。形态是平台事实，宿主按同一份配窗口
// （`electron/main/window.ts`）；没有宿主（浏览器开发、E2E）时页面在浏览器的原生外框里。
document.documentElement.dataset.titlebar = desktopHost === null ? "native" : currentPlatform().titleBar;
// 红绿灯的右缘：与宿主摆放红绿灯（`trafficLightPosition`）同一份事实，globals.css 在它之后再留间距。
const trafficLights = currentPlatform().trafficLights;
if (trafficLights) document.documentElement.style.setProperty("--traffic-lights-end", `${trafficLights.x + trafficLights.width}px`);
// 应用此刻认定的平台，供 E2E 按应用的口径选键位，不在测试里另写一套平台推断。
document.documentElement.dataset.platform = currentPlatform().id;

const root = ReactDOM.createRoot(document.getElementById("root")!, {
  onRecoverableError(error, errorInfo) {
    void frontendLog("ERROR", "react_recoverable_render_error", "React 并发渲染发生可恢复异常", {
      data: {
        componentStack: errorInfo.componentStack?.trim().slice(0, 4096) || null,
      },
      error,
    });
  },
});

// 着色引擎（WASM）先就绪，之后着色全部同步，Markdown 编辑器挂载即着色；初始化失败只记日志，全应用按原文显示
// （见 `lib/syntax/highlighter.ts`）。
void initHighlighting()
  .catch((error: unknown) => frontendLog("ERROR", "highlight_engine_init_failed", "代码着色引擎初始化失败", { error }))
  .finally(() => root.render(
    <React.StrictMode>
      <RootErrorBoundary>
        <App />
      </RootErrorBoundary>
    </React.StrictMode>,
  ));
