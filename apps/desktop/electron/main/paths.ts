import path from "node:path";
import { app } from "electron";

import { currentPlatform } from "./host-platform";

/**
 * 系统级 Cosir 数据根目录：按平台的 `dataRoot` 事实取（macOS 与 Windows 为用户主目录，其他平台为 Electron 的应用数据目录）。
 * 显式设置了 `CODING_AGENT_DATA_DIR`（与直接运行后端时同一个变量）时以它为准，用于桌面 E2E 与开发期
 * 指向隔离的数据目录。
 *
 * 宿主把它作为 `CODING_AGENT_DATA_DIR` 注入后端，由后端统一追加 `.cosir`；宿主自己的日志也写在
 * 同一个 `.cosir/logs` 下，与后端日志并排，排查时只看一个目录。
 */
export function systemDataRoot(): string {
  return explicitDataRoot() ?? app.getPath(currentPlatform().dataRoot === "home" ? "home" : "userData");
}

/**
 * 显式指定了数据根时，Electron 自己的 userData（单实例锁、localStorage、会话分区）也放进它下面；须在
 * 申请单实例锁之前调用。否则桌面 E2E 会和用户正在运行的 Cosir 抢同一把单实例锁（测试实例直接退出、
 * 反而唤起用户的窗口），并读写用户真实的界面偏好。
 */
export function isolateUserDataInExplicitDataRoot(): void {
  const root = explicitDataRoot();
  if (root !== null) app.setPath("userData", path.join(root, "electron"));
}

/**
 * 显式指定的数据根：去掉首尾空白，全空白视为没设置。环境变量常经 shell 脚本或 `.env` 拼出来，带上的空格或换行若原样
 * 当路径，数据会落进一个名字带空白的目录（或「当前目录」），宿主注入后端的也是这个值，两边一起错位。
 */
function explicitDataRoot(): string | null {
  const value = process.env.CODING_AGENT_DATA_DIR?.trim();
  return value ? value : null;
}

function systemCosirDir(): string {
  return path.join(systemDataRoot(), ".cosir");
}

export function appLogDir(): string {
  return path.join(systemCosirDir(), "logs");
}

/** 宿主与后端共用的运行期文件（启动状态 `backend.bootstate.json`、uv 缓存等），不跨重启保留语义。 */
export function runtimeDir(): string {
  return path.join(systemCosirDir(), "runtime");
}
