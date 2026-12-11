import { proseMarkdown } from "@/lib/markdown/prose-markdown";
import { portableProse, PROSE_CHROME_SELECTOR } from "@/lib/markdown/rendered-prose";

import { EXCERPT_BLOCK_ATTRIBUTE, EXCERPT_LINE_ATTRIBUTE, type ExcerptBlock } from "./excerpt-blocks";
import { excerptDocument, type ExcerptPart } from "./excerpt-document";

/**
 * 纯文本块里不算原文的部分：界面元素，以及只给眼睛看的显示副本（`aria-hidden`，如路径省略显示与对象图标；
 * 完整路径另有一份读屏文字，取那一份，不会重复）。
 */
const PLAIN_SKIP_SELECTOR = `${PROSE_CHROME_SELECTOR}, [aria-hidden="true"]`;

/** 正文所在的块：对话里登记的可摘录块，或文件阅读器渲染视图里带行号的块。 */
const PROSE_BLOCK_SELECTOR = `[${EXCERPT_BLOCK_ATTRIBUTE}], [data-source-line]`;

/** 空白也是内容的地方：代码块与工具卡片的纯文本。 */
const LITERAL_SELECTOR = `pre, [${EXCERPT_BLOCK_ATTRIBUTE}="plain"]`;

/**
 * 把选区换成摘录；选区里没有可摘录的内容时为 null。块按文档顺序、互不嵌套，各块的摘录之间空一行。
 *
 * - Markdown 块：完整选中取源文（文件里的原文一字不差，模型能拿它去定位）；没选全时只取选中的部分，由渲染结果还原
 *   （`portableProse`），粗体、链接、公式与代码仍在。
 * - 纯文本块（终端输出、命令等）：逐行取选中的文字拼回换行，整体包成代码块（`plainTextExcerpt`）。
 *
 * 界面元素（按钮、工具条）的文字不进摘录。
 */
export function selectionExcerpt(selection: Range, blocks: readonly ExcerptBlock[]): string | null {
  const range = selectedProseRange(selection);
  // 相邻且同属一个父元素的纯文本块（如搜索命中一行一块）是同一段输出，合进同一个代码块。
  const parts: { excerpt: ExcerptPart; plain: HTMLElement | null }[] = [];
  for (const block of blocks) {
    if (!range.intersectsNode(block.element)) continue;
    if (block.kind === "markdown") {
      const excerpt = markdownBlockExcerpt(block.element, block.source, range);
      if (excerpt.text) parts.push({ excerpt, plain: null });
      continue;
    }
    const text = plainBlockText(block.element, range);
    const previous = parts.at(-1);
    if (previous?.plain && previous.plain.parentElement === block.element.parentElement) {
      previous.excerpt.text += `\n${text}`;
      previous.plain = block.element;
    } else {
      parts.push({ excerpt: { kind: "code", text, language: "text" }, plain: block.element });
    }
  }
  return excerptDocument(parts.map(({ excerpt, plain }) =>
    plain ? { ...excerpt, text: excerpt.text.replace(/^\n+|\s+$/g, "") } : excerpt));
}

/** 真选中了文字的块。只碰到边界的不算：三击选一段时，选区终点落在下一块的开头。 */
export function blocksWithSelectedText(range: Range, blocks: readonly ExcerptBlock[]): ExcerptBlock[] {
  return blocks.filter(({ element, kind }) =>
    range.intersectsNode(element) && selectedText(element, range, kind === "plain" ? PLAIN_SKIP_SELECTOR : undefined).trim());
}

/**
 * 把两端收到真选中的正文文字上。浏览器常让一端越过去、却没有多选到字：三击选一段时，终点落在下一处能选中文字的开头，
 * 那可能是下一条消息，或整个界面之外，选区因此被当成跨了消息、不属于这个界面，浮条与右键菜单都不给「摘录」；落在下一个
 * 标题、列表项的开头，则会带出一个空的 `##`、`-`。选区里没有正文块（PDF 文本层）时原样返回。判断有没有选中图片要用原来的选区。
 */
export function selectedProseRange(range: Range): Range {
  const texts = selectedProseTexts(range);
  const [first, last] = [texts[0], texts.at(-1)];
  if (!first || !last) return range;
  const prose = document.createRange();
  prose.setStart(first, first === range.startContainer ? range.startOffset : 0);
  prose.setEnd(last, last === range.endContainer ? range.endOffset : last.data.length);
  return prose;
}

/** 选区里有选中内容的正文文本节点，按文档顺序。只有空白的不算，代码与纯文本除外：那里的空白是缩进。 */
function selectedProseTexts(range: Range): Text[] {
  return contentTextNodes(range.commonAncestorContainer).filter((node) => {
    const part = selectedPart(node, range);
    return node.parentElement?.closest(PROSE_BLOCK_SELECTOR) && (part.trim() || (part && node.parentElement.closest(LITERAL_SELECTOR)));
  });
}

/**
 * 选中的内容里有没有正文图片（`EXCERPT_IMAGE`）。整张图都在选区里还不够：三击选一段时终点会越到后面（见
 * `selectedProseRange`），中间独立成段的图片被一并跨过，用户选的其实只是那段文字。所以还要图片所在的段里或它后面确有
 * 选中的正文，或选区就停在图片这一段。
 */
export function selectsImage(range: Range): boolean {
  const root = range.commonAncestorContainer;
  if (!(root instanceof Element)) return false;
  const images = [...root.querySelectorAll("[data-excerpt-image]")].filter((image) => {
    const around = document.createRange();
    around.selectNode(image);
    return range.compareBoundaryPoints(Range.START_TO_START, around) <= 0 && range.compareBoundaryPoints(Range.END_TO_END, around) >= 0;
  });
  if (images.length === 0) return false;
  const texts = selectedProseTexts(range);
  return images.some((image) => {
    const paragraph = paragraphOf(image);
    return paragraph.contains(range.endContainer)
      || texts.some((node) => paragraph.contains(node) || image.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
}

/**
 * 图片所在的那一段（段落、列表项、单元格或标题）。整篇渲染时，独立成段的图片外面没有段落元素，它自己就是一段；
 * 只认正文块里面的，不越到界面的列表上去。
 */
function paragraphOf(image: Element): Element {
  const paragraph = image.closest("p, li, td, th, h1, h2, h3, h4, h5, h6");
  return paragraph && image.closest(PROSE_BLOCK_SELECTOR)?.contains(paragraph) ? paragraph : image.closest("button, a") ?? image;
}

/**
 * 一段纯文本的摘录形态：包成 ```text 代码块。摘录条、气泡按 Markdown 渲染原文，纯文本不包会被吃掉换行、
 * 误认成标题或列表；对模型而言围栏也说明这是原样的输出。终端阅读器（xterm 选区）同样经过这里。
 */
export function plainTextExcerpt(text: string): string | null {
  const body = text.replace(/^\n+|\s+$/g, "");
  return excerptDocument([{ kind: "code", text: body, language: "text" }]);
}

function markdownBlockExcerpt(block: HTMLElement, source: string | undefined, range: Range): ExcerptPart {
  return { kind: "markdown", text: source !== undefined && coversAllText(block, range) ? source : proseMarkdown(portableProse(block, range)) };
}

/**
 * 纯文本块选中的原文（未包围栏）：有行元素时逐行取（行与行之间没有换行字符），否则整块是一段文字、换行就在文字里。
 * 行（或没有行元素时的整块）可带标签（搜索命中的「路径:行号」），有选中文字时作为行首。选区中间的空行保留，
 * 两头的空行由 `plainTextExcerpt` 去掉。
 */
function plainBlockText(block: HTMLElement, range: Range): string {
  const lines = [...block.querySelectorAll<HTMLElement>(`[${EXCERPT_LINE_ATTRIBUTE}]`)];
  return (lines.length ? lines : [block])
    .filter((line) => range.intersectsNode(line))
    .map((line) => {
      const selected = selectedText(line, range, PLAIN_SKIP_SELECTOR);
      const label = line.dataset.excerptLineLabel;
      return label && selected.trim() ? `${label} ${selected.trim()}` : selected;
    })
    .join("\n");
}

/** 选区是否盖住块里第一个到最后一个正文字符（界面元素不算）；按字符判断，拖选从行首开始也算整块。 */
function coversAllText(block: HTMLElement, range: Range): boolean {
  const nodes = contentTextNodes(block);
  const first = nodes.find((node) => /\S/.test(node.data));
  const last = nodes.findLast((node) => /\S/.test(node.data));
  if (!first || !last) return false;
  return range.comparePoint(first, first.data.search(/\S/)) === 0
    && range.comparePoint(last, last.data.trimEnd().length) === 0;
}

function contentTextNodes(root: Node, skip: string = PROSE_CHROME_SELECTOR): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

/** 选区与 `element` 相交部分的正文（`skip` 命中的界面元素的文字不算）。 */
function selectedText(element: Element, range: Range, skip?: string): string {
  return contentTextNodes(element, skip).map((node) => selectedPart(node, range)).join("");
}

/** 一个文本节点里选中的部分。 */
function selectedPart(node: Text, range: Range): string {
  if (!range.intersectsNode(node)) return "";
  const start = node === range.startContainer ? range.startOffset : 0;
  const end = node === range.endContainer ? range.endOffset : node.data.length;
  return node.data.slice(start, end);
}
