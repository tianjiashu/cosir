import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import * as esbuild from "esbuild";

import { copyElectronResources, electronBuildOptions } from "./build-electron.mjs";
import { buildDevelopmentTerminalWorker } from "./cargo-target.mjs";
import { developmentElectronExecutable } from "./development-electron.mjs";
import { desktopRoot } from "./project-paths.mjs";

const RENDERER_HOST = "127.0.0.1";
const RENDERER_PORT = 3000;
const rendererUrl = `http://${RENDERER_HOST}:${RENDERER_PORT}`;
const require = createRequire(import.meta.url);
// 直接用 node 跑 vite 的命令行入口：经 npm / npm.cmd 转一层时，Windows 上不带 shell 无法启动 .cmd，
// 结束时也只杀得掉 npm、杀不到 vite 本身。vite 的 exports 不暴露 bin，从包入口（dist/node）回推。
const viteCli = path.resolve(path.dirname(require.resolve("vite")), "..", "..", "bin", "vite.js");

/**
 * 开发期桌面启动入口：先构建 Terminal Worker 并把路径注入宿主（宿主与后端都不猜测 Worker 位置），
 * 再由 Vite 提供渲染进程，main 与 preload 在启动时构建一次，然后启动 Electron。
 *
 * 开发期改代码不打断正在用的应用：渲染进程不热更新（`vite.config.ts` 的 `hmr: false`），用户刷新页面时才加载新代码；
 * 宿主（main / preload）不监听、不自动重启，下次启动开发入口时生效；后端本就不热重载（宿主注入
 * `CODING_AGENT_RELOAD=false`），改后端代码后经界面手动重启后端生效。
 *
 * 用户关闭 Electron 即结束整个开发会话；任一子进程退出或收到中断信号时一并清理。
 */
let electron = null;
let shuttingDown = false;

let terminalWorker;
let electronExecutable;
try {
  electronExecutable = developmentElectronExecutable();
  terminalWorker = buildDevelopmentTerminalWorker();
} catch (error) {
  console.error(`[cosir] ${error.message}`);
  process.exit(1);
}

const vite = spawn(process.execPath, [viteCli, "--host", RENDERER_HOST, "--port", String(RENDERER_PORT), "--strictPort"], {
  cwd: desktopRoot,
  stdio: "inherit",
});
vite.on("exit", (code) => shutdown(code ?? 1));

await waitForPort(RENDERER_HOST, RENDERER_PORT);
copyElectronResources();

try {
  await esbuild.build(electronBuildOptions);
} catch {
  // esbuild 已把构建错误打到终端。
  await shutdown(1);
}
startElectron();

function startElectron() {
  electron = spawn(electronExecutable, ["."], {
    cwd: desktopRoot,
    stdio: "inherit",
    env: { ...process.env, COSIR_RENDERER_URL: rendererUrl, CODING_AGENT_TERMINAL_WORKER: terminalWorker },
  });
  electron.on("exit", (code) => {
    electron = null;
    shutdown(code ?? 0);
  });
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  electron?.kill();
  vite.kill();
  process.exit(code);
}

process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));

function waitForPort(host, port) {
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect(port, host);
      socket.once("connect", () => {
        socket.end();
        resolve();
      });
      socket.once("error", () => setTimeout(attempt, 200));
    };
    attempt();
  });
}
