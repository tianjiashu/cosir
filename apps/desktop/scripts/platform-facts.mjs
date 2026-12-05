import fs from "node:fs";

const { platforms } = JSON.parse(
  fs.readFileSync(new URL("../electron/shared/host-platform/platform-facts.json", import.meta.url), "utf8"),
);

/**
 * 构建脚本读平台事实的唯一入口：与宿主、后端共用 `electron/shared/host-platform/platform-facts.json`，脚本不再手写
 * `.exe`、`.app` 层级这类事实。`platformId` 用 `process.platform` 写法，默认是跑脚本的机器；交叉构建传目标平台。
 * 未知平台按 linux 取，与 `HostPlatform.of` 同一条规则。
 *
 * @param {string} [platformId]
 * @returns {{ executableSuffix: string; pathCaseSensitive: boolean; appBundleDepth: number }}
 */
export function platformFacts(platformId = process.platform) {
  return platforms[platformId] ?? platforms.linux;
}

/** 本机可执行文件名：`uv` → Windows 上的 `uv.exe`。 */
export function executableName(name, platformId = process.platform) {
  return `${name}${platformFacts(platformId).executableSuffix}`;
}

