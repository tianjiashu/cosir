/**
 * 「可摘录块」：选区只在这些块里换成摘录，块外的界面文字（标题、按钮、状态行）一律不进摘录。
 *
 * 对话里的块在渲染时登记，种类写在 DOM 属性上（`data-excerpt-block`）：
 * - `markdown`：流式 `MarkdownText` 的一个块。块组件挂载时把块源文登记在这里，整块选中取源文、没选全按类型
 *   截取（`selection-excerpt`）。
 * - `markdown-document`：整篇一次渲染的 `StaticMarkdown`（Agent 来信、带胶囊的用户消息里的文字片段）。登记整篇
 *   源文，取块时按块级 `data-source-line` 拆成一块一段源文——与文件阅读器同一条规则（`sourceLineBlocks`）。
 * - `plain`：工具卡片里的纯文本（终端输出、命令、搜索命中、子 Agent 文字），按行取选中的文字、整体包成代码块。
 *   块内多行时每行一个带 `data-excerpt-line` 的元素（行之间没有换行字符）；没有行元素时整块是一段带换行的文字。
 *   相邻且同属一个父元素的纯文本块合进同一个代码块（搜索命中一行一块）。
 *
 * 源文用 WeakMap 而不是 DOM 属性：可能很长，不该复制进 DOM；元素卸载后条目随之回收。块按文档顺序、互不嵌套。
 */
const sources = new WeakMap<Element, string>();

export const EXCERPT_BLOCK_ATTRIBUTE = "data-excerpt-block";
/**
 * 纯文本块里的一行。行（或没有行元素的整块）可带 `data-excerpt-line-label`（如搜索命中的「路径:行号」），
 * 有选中文字时作为行首。
 */
export const EXCERPT_LINE_ATTRIBUTE = "data-excerpt-line";

/** 一个可摘录块：Markdown 带源文（还没登记或已重建时为 undefined，只能按选中文字截取），纯文本按行截取。 */
export type ExcerptBlock =
  | { element: HTMLElement; kind: "markdown"; source: string | undefined }
  | { element: HTMLElement; kind: "plain" };

/** 纯文本块的 DOM 属性，展开到块元素上即可。 */
export const PLAIN_EXCERPT_BLOCK = { [EXCERPT_BLOCK_ATTRIBUTE]: "plain" } as const;

/** 流式 Markdown 块的 DOM 属性与源文登记（ref 回调随源文变化重新登记，流式增长时始终是最新的块源文）。 */
export function markdownExcerptBlock(source: string) {
  return registered("markdown", source);
}

/** 整篇 `StaticMarkdown` 外层容器的 DOM 属性与整篇源文登记。 */
export function markdownDocumentExcerpt(source: string) {
  return registered("markdown-document", source);
}

/** `root` 里登记过的可摘录块，按文档顺序；整篇 Markdown 展开成它的各个块。 */
export function excerptBlocksIn(root: HTMLElement): ExcerptBlock[] {
  return [...root.querySelectorAll<HTMLElement>(`[${EXCERPT_BLOCK_ATTRIBUTE}]`)].flatMap((element): ExcerptBlock[] => {
    const kind = element.getAttribute(EXCERPT_BLOCK_ATTRIBUTE);
    if (kind === "plain") return [{ element, kind: "plain" }];
    if (kind === "markdown-document") return sourceLineBlocks(element, sources.get(element) ?? "");
    return [{ element, kind: "markdown", source: sources.get(element) }];
  });
}

/**
 * 整篇渲染的 Markdown 按块拆开：块是最外层带 `data-source-line` 的元素（`rehypeSourceLines`），源文按行号切出这一段。
 * 对话里的整篇 Markdown 与文件阅读器的渲染视图共用这条规则。
 */
export function sourceLineBlocks(host: HTMLElement, source: string): ExcerptBlock[] {
  const lines = source.split("\n");
  return [...host.querySelectorAll<HTMLElement>("[data-source-line]")]
    .filter((block) => !block.parentElement?.closest("[data-source-line]"))
    .map((element) => {
      const start = Number(element.dataset.sourceLine);
      const end = Number(element.dataset.sourceLineEnd ?? start);
      const text = Number.isFinite(start) && Number.isFinite(end) ? lines.slice(start - 1, end).join("\n") : undefined;
      return { element, kind: "markdown", source: text };
    });
}

function registered(kind: "markdown" | "markdown-document", source: string) {
  return {
    [EXCERPT_BLOCK_ATTRIBUTE]: kind,
    ref: (element: HTMLElement | null) => {
      if (element) sources.set(element, source);
    },
  } as const;
}
