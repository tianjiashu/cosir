import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { packager } from "@electron/packager";
import { electronOutDir } from "./build-electron.mjs";
import { desktopRoot, targetDirectory } from "./project-paths.mjs";

/**
 * 把 `npm run build:bundle` 的产物组装成本机平台的桌面应用包（macOS 为 `Cosir.app`），输出到 `target/package/`。
 *
 * 包的布局与宿主运行期的查找规则一一对应（`app.isPackaged` 分支）：
 * - 应用目录（asar）只放 esbuild 打好的 main / preload 与托盘图标等，宿主不依赖 node_modules；
 * - `Resources/frontend`（`app-protocol.ts`）、`Resources/backend`（PyInstaller 后端）、
 *   `Resources/terminal-worker`（release 版 Worker 及其随附文件），见 `backend-runtime.ts`。
 *
 * 不签名、不公证：产物只给本机安装用（本机构建的文件没有隔离属性，Gatekeeper 不拦）。
 * 前置产物缺失时直接报错，不在这里替调用方构建——构建由 `npm run package` 先跑 `build:bundle`。
 */
const require = createRequire(import.meta.url);
const packageRoot = path.join(targetDirectory, "package");
const appSourceDir = path.join(packageRoot, "app");
const outDir = path.join(packageRoot, "out");
const resources = ["frontend", "resources/backend", "resources/terminal-worker"].map((rel) => path.join(targetDirectory, rel));
const electronEntries = ["main.cjs", "preload.cjs", "browser-page-preload.cjs", "resources"];

function requireBuilt(paths) {
  const missing = paths.filter((p) => !fs.existsSync(p));
  if (missing.length) {
    throw new Error(`缺少构建产物，先跑 npm run build:bundle：\n${missing.join("\n")}`);
  }
}

/** 应用目录：宿主入口与它在运行期按 `__dirname` 读的文件，外加一份只描述入口的 package.json。 */
function stageAppSource(version) {
  fs.rmSync(appSourceDir, { recursive: true, force: true });
  fs.mkdirSync(appSourceDir, { recursive: true });
  for (const entry of electronEntries) {
    fs.cpSync(path.join(electronOutDir, entry), path.join(appSourceDir, entry), { recursive: true });
  }
  fs.writeFileSync(
    path.join(appSourceDir, "package.json"),
    JSON.stringify({ name: "cosir", productName: "Cosir", version, main: "main.cjs", private: true }, null, 2),
  );
}

const desktopPackage = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
requireBuilt([...electronEntries.map((e) => path.join(electronOutDir, e)), ...resources]);
stageAppSource(desktopPackage.version);

const [appPath] = await packager({
  dir: appSourceDir,
  out: outDir,
  name: "Cosir",
  appBundleId: "dev.cosir.desktop",
  appVersion: desktopPackage.version,
  electronVersion: require("electron/package.json").version,
  platform: process.platform,
  arch: process.arch,
  icon: path.join(desktopRoot, "electron", "resources", "icons", process.platform === "darwin" ? "icon.icns" : "icon.ico"),
  extraResource: resources,
  asar: true,
  prune: false,
  overwrite: true,
  quiet: true,
});
console.log(`[cosir] 已组装：${appPath}`);
