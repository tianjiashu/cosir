import { fromMarkdown } from "mdast-util-from-markdown";
import { toMarkdown } from "mdast-util-to-markdown";

/**
 * 摘录的一段：`markdown` 是 Markdown 源文；`code` 包成代码块；`text` 是不带结构的纯文本（网页选中的文字），原样保留——
 * 它没有语法可言，按 Markdown 解析反而会把形似 HTML 的字当成标签。
 */
export type ExcerptPart =
  | { kind: "markdown"; text: string }
  | { kind: "code"; text: string; language?: string }
  | { kind: "text"; text: string };

/**
 * 摘录的唯一输出边界（所有摘录胶囊的原文都经这里）：Markdown 与纯文本保留原样，只把流式未完的围栏闭合，后面的内容不会
 * 掉进代码块。不管长短：超过上限（`QUOTE_TEXT_MAX`）的由入口整段不收，这里不截断。
 */
export function excerptDocument(parts: readonly ExcerptPart[]): string | null {
  const texts = parts.filter((part) => part.text.trim()).map((part) => {
    if (part.kind === "code") return toMarkdown({ type: "code", lang: part.language || null, value: part.text }).trimEnd();
    return part.kind === "text" ? part.text.trim() : closeFence(part.text.replace(/^(?:[ \t]*\n)+|\s+$/g, ""));
  });
  return texts.length ? texts.join("\n\n") : null;
}

/**
 * 结尾的围栏没闭合就补上。不解析后重写整段：重写要认得渲染端的每一种语法，漏掉一种就把那处原文转义坏。只看顶层最后一块：
 * 列表、引用里没闭合的围栏，到外面的空行就随容器结束了。
 */
function closeFence(markdown: string): string {
  const probe = "\n\nEND";
  const last = fromMarkdown(markdown + probe).children.at(-1);
  if (last?.type !== "code" || !last.value.endsWith(probe)) return markdown;
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(markdown.slice(last.position!.start.offset))?.[1];
  return fence ? `${markdown}\n${fence}` : markdown;
}
