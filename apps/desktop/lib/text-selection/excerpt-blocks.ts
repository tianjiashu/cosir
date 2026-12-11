/**
 * 「可摘录块」：选区只在这些块里换成摘录，块外的界面文字（标题、按钮、状态行）一律不进摘录。
 *
 * 对话里的块在渲染时登记，种类写在 DOM 属性上（`data-excerpt-block`）：
 * - `markdown`：流式 `MarkdownText` 的一个块。块组件挂载时把块源文登记在这里，整块选中取源文、没选全由渲染结果
 *   还原（`selection-excerpt`）。
 * - `markdown-document`：整篇一次渲染的 `StaticMarkdown`（Agent 来信、带胶囊的用户消息里的文字片段、文件阅读器的渲染视图）。登记整篇
 *   源文，取块时按块级 `data-source-line` 拆成一块一段源文（`sourceLineBlocks`）。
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

/** 正文里显示出来的图片（`MarkdownImage`）的 DOM 属性：选区含它时不能摘录，见 `selection-excerpt.ts` 的 `selectsImage`。 */
export const EXCERPT_IMAGE = { "data-excerpt-image": "" } as const;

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

/** 元素所在的那片登记过的 Markdown：登记的容器与它的源文（整篇或一个块）。 */
export function registeredMarkdown(element: Element): { container: Element; source: string } | null {
  const container = element.closest(`[${EXCERPT_BLOCK_ATTRIBUTE}]`);
  const source = container ? sources.get(container) : undefined;
  return container && source !== undefined ? { container, source } : null;
}

/**
 * 整篇渲染的 Markdown 按块拆开：正文的每个顶层元素是一块，按它的源码行号（`rehypeSourceLines`）从整篇切出源文。行号说不准
 * 时没有源文、由渲染结果还原：代码块、图表、公式与内嵌 HTML 的外层由各自的组件画出，没有行号；几段 HTML 写在同一行时，按行
 * 切会各切到整行。不能只认带行号的元素：折叠块里的标题、代码没有行号，选中的内容会悄悄少一段。
 */
function sourceLineBlocks(host: HTMLElement, source: string): ExcerptBlock[] {
  const lines = source.split("\n");
  const blocks = [...host.querySelectorAll<HTMLElement>(".aui-md > *")].map((element) => {
    // 表格外面包着滚动容器与工具条，行号在里面的表格上。
    const lined = element.matches('[data-streamdown="table-wrapper"]') ? element.querySelector<HTMLElement>("table") ?? element : element;
    const start = Number(lined.dataset.sourceLine);
    return { element, start, end: Number(lined.dataset.sourceLineEnd ?? start) };
  });
  return blocks.map(({ element, start, end }, index) => {
    const shared = blocks[index - 1]?.end === start || blocks[index + 1]?.start === end;
    return { element, kind: "markdown", source: Number.isNaN(start) || shared ? undefined : lines.slice(start - 1, end).join("\n") };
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
