import { HttpError } from "@/lib/http/http-error";

/**
 * 读取文件失败时属于哪一类（后端错误码见 `app/api/file_browser/errors.py` 的 `file_errors`，工作区文件与本机文件共用）。
 *
 * - `missing-file`：目标不存在（已删除、移动或从未存在）。这是目标的一种状态而不是故障：打开入口据此
 *   不打开，已打开的展示为中性的「文件不存在」，文件恢复时由文件监听自动刷新，不提供「重新读取」。
 * - `missing-workspace`：整个工作区已不可用。
 * - `denied`：403（系统拒绝读取），界面用中性的「无法访问」。界面读取本身不限范围：工作区里的链接指向哪里读哪里，
 *   Cosir 自己的数据用户也能看（受保护路径只挡 Agent）。
 * - `error`：其余读取故障（解码失败、读取出错、网络），保留错误样式与重试。
 */
export type FileReadProblem = "missing-file" | "missing-workspace" | "denied" | "error";

export function fileReadProblem(error: unknown): FileReadProblem {
  if (error instanceof HttpError && error.status === 404) {
    if (error.code === "FILE_NOT_FOUND") return "missing-file";
    if (error.code === "WORKSPACE_NOT_FOUND") return "missing-workspace";
  }
  if (error instanceof HttpError && error.status === 403) return "denied";
  return "error";
}

