import type { QuoteCapsule, WorkspaceLocator } from "@/lib/assistant/capsules";
import { baseName, fileExtension } from "@/lib/files/file-name";
import type { LineRange } from "@/lib/links/resolve-link";
import { sourceLineBlocks } from "@/lib/text-selection/excerpt-blocks";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";
import { selectionExcerpt } from "@/lib/text-selection/selection-excerpt";

/**
 * 给已序列化的文件摘录附上工作区位置；Markdown、源码与 PDF 各入口先经摘录输出边界。
 *
 * 位置只在能说准时给：分段读取的大文件只有从开头读的那一段（offset 0）行号与整篇一致，其余段只给路径
 * （`wholeFileLines`，与旧的 `<ref>` 选区同一规则）；PDF 给起点所在页。
 */
export function fileSelectionQuote(path: string, text: string | null, locator: WorkspaceLocator): QuoteCapsule | null {
  return text?.trim() ? { kind: "quote", path, ...locator, text } : null;
}

/** 行范围定位：只有从开头读的那一段（offset 0）能给。 */
export function wholeFileLines(pageOffset: number, lines: LineRange | null): WorkspaceLocator {
  if (pageOffset !== 0 || lines === null) return {};
  return { lines: lines.start === lines.end ? String(lines.start) : `${lines.start}-${lines.end}` };
}

/** 源码视图的选中文字包成带语言的代码块（摘录条与气泡按 Markdown 渲染原文）。 */
export function sourceExcerpt(path: string, text: string): string {
  return excerptDocument([{
    kind: "code", text: text.replace(/\n$/, ""),
    language: fileExtension(baseName(path))?.toLowerCase() ?? "",
  }]) ?? "";
}

/**
 * Markdown 渲染视图的选区换回源文：按块级 `data-source-line` 拆块（`sourceLineBlocks`，与对话里整篇渲染的
 * Markdown 同一规则），整块选中时取这一段原文，没选全按类型截取（见 `selectionExcerpt`）。
 */
export function renderedMarkdownExcerpt(range: Range, host: HTMLElement, source: string): string | null {
  return selectionExcerpt(range, sourceLineBlocks(host, source));
}
