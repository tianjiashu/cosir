import { OpenWorkspaceFileButton } from "../open-workspace-file-button";
import { asRecord } from "../display-data-readers";
import type { LineRange } from "@/lib/links/resolve-link";
import type { CallView } from "../call-view";

/** 读完整个文件是常态，不写范围；只有部分读取才值得说明。 */
function lineRangeLabel(data: Record<string, unknown>): string | null {
  if (data.file_size === 0) return "空文件";
  const lineRange = asRecord(data.line_range);
  if (lineRange.start === 1 && lineRange.end === "END") return null;
  if (typeof lineRange.start === "number" && lineRange.end === "END") return `L${String(lineRange.start)}-END`;
  if (typeof lineRange.start === "number" && typeof lineRange.end === "number") {
    return `L${String(lineRange.start)}-L${String(lineRange.end)}`;
  }
  // `end: null` 表示指定范围没有返回内容，不能拼成 `Lnull`。
  return lineRange.end === null ? "指定范围没有返回内容" : null;
}

/**
 * 打开文件时选中本次读到的那一段。读整个文件时不定位，与直接打开一致；读到文件尾但不是从头读起的，
 * 只知道起点，定位到起始行。
 */
function readLines(data: Record<string, unknown>): LineRange | undefined {
  const { start, end } = asRecord(data.line_range);
  if (typeof start !== "number") return undefined;
  if (typeof end === "number") return { start, end };
  return start > 1 ? { start, end: start } : undefined;
}

/**
 * `read-file-meta`：`read_file` 读到的是文本。读取的是元信息而非正文（正文只进模型上下文），一行摘要就是
 * 全部：只说读了哪几行，文件大小不影响用户判断、不上行。不提供展开内容；打开文件走行尾的「打开」，选中读到的那段。
 */
export const readFileView: CallView = (data) => {
  return {
    meta: lineRangeLabel(data) ?? undefined,
    actions: typeof data.path === "string" ? <OpenWorkspaceFileButton path={data.path} lines={readLines(data)} /> : undefined,
  };
};
