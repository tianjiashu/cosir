import path from "node:path";
import * as esbuild from "esbuild";

import { electronBuildOptions } from "../../scripts/build-electron.mjs";
import { buildDevelopmentTerminalWorker } from "../../scripts/cargo-target.mjs";
import { desktopRoot, targetDirectory } from "../../scripts/project-paths.mjs";

/** 浏览器引擎用例的 Electron 入口打包位置（见 `browser-harness/main.ts`）。 */
export const browserHarnessBundle = path.join(targetDirectory, "electron-browser-harness", "main.cjs");

/**
 * 桌面 E2E 驱动真实宿主，宿主要拉起真实后端，后端需要 Terminal Worker：先构建它并交给用例。
 * 浏览器引擎与卡片试画的用例不经后端，各自打包一个只含所测部分的 Electron 入口。
 */
export default async function globalSetup() {
  process.env.CODING_AGENT_TERMINAL_WORKER = buildDevelopmentTerminalWorker();
  // 网页 preload 与生产同名、同目录（`browser-partition.ts` 以 `__dirname` 定位它）。
  await esbuild.build({
    ...electronBuildOptions,
    entryPoints: {
      main: path.join(desktopRoot, "tests", "desktop-e2e", "browser-harness", "main.ts"),
      "browser-page-preload": electronBuildOptions.entryPoints["browser-page-preload"],
    },
    outdir: path.dirname(browserHarnessBundle),
  });
  // 输出目录与 `target/frontend` 平级：`app://` 从那里取构建产物（`app-protocol.ts`）。
  await esbuild.build({
    ...electronBuildOptions,
    entryPoints: { main: path.join(desktopRoot, "tests", "desktop-e2e", "widget-harness", "main.ts") },
    outdir: path.join(targetDirectory, "electron-widget-harness"),
  });
}
