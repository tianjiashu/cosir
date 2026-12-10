import { joinCodeLines, renderedCodeLines } from "@/lib/markdown/rendered-code-text";
import { PROSE_CHROME_SELECTOR } from "@/lib/markdown/rendered-prose";

import { EXCERPT_LINE_ATTRIBUTE, type ExcerptBlock } from "./excerpt-blocks";
import { excerptDocument, type ExcerptPart } from "./excerpt-document";

/**
 * 纯文本块里不算原文的部分：界面元素，以及只给眼睛看的显示副本（`aria-hidden`，如路径省略显示与对象图标；
 * 完整路径另有一份读屏文字，取那一份，不会重复）。
 */
const PLAIN_SKIP_SELECTOR = `${PROSE_CHROME_SELECTOR}, [aria-hidden="true"]`;

/**
 * 把选区换成摘录；选区里没有可摘录的内容时为 null。块按文档顺序、互不嵌套，各块的摘录之间空一行。
 *
 * - Markdown 块：完整选中取源文，保留标题、列表、表格与代码的结构；两端没选全的块按类型截取——表格取选中的行并
 *   带上表头，列表取选中的项并保留编号，代码取选中的文字并保留围栏与语言，其余取选中的文字。
 * - 纯文本块（终端输出、命令等）：逐行取选中的文字拼回换行，整体包成代码块（`plainTextExcerpt`）。
 *
 * 界面元素（按钮、工具条）的文字不进摘录。超过上限（与后端同值）时截断并注明，后端仍按上限守边界。
 */
export function selectionExcerpt(range: Range, blocks: readonly ExcerptBlock[]): string | null {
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
 * 一段纯文本的摘录形态：包成 ```text 代码块。摘录条、气泡按 Markdown 渲染原文，纯文本不包会被吃掉换行、
 * 误认成标题或列表；对模型而言围栏也说明这是原样的输出。终端阅读器（xterm 选区）同样经过这里。
 */
export function plainTextExcerpt(text: string): string | null {
  const body = text.replace(/^\n+|\s+$/g, "");
  return excerptDocument([{ kind: "code", text: body, language: "text" }]);
}

function markdownBlockExcerpt(block: HTMLElement, source: string | undefined, range: Range): ExcerptPart {
  if (source !== undefined && coversAllText(block, range)) return { kind: "markdown", text: source.trim() };
  return partialExcerpt(block, range);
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

/** 块本身或其内部第一个匹配的元素（块的边界在两种渲染里落在不同层级：容器或元素本身）。 */
function selfOrInner<T extends Element>(block: HTMLElement, selector: string): T | null {
  return block.matches(selector) ? (block as unknown as T) : block.querySelector<T>(selector);
}

const CODE_BLOCK_SELECTOR = '[data-streamdown="code-block"]';

function partialExcerpt(block: HTMLElement, range: Range): ExcerptPart {
  // 选区完全在一个代码块里时按代码取，不管它嵌在列表还是引文里；先按外层处理会把代码压成一行。
  const common = range.commonAncestorContainer;
  const selectedCode = (common instanceof Element ? common : common.parentElement)?.closest<HTMLElement>(CODE_BLOCK_SELECTOR);
  if (selectedCode && block.contains(selectedCode)) return codeExcerpt(selectedCode, range);
  const table = selfOrInner<HTMLTableElement>(block, "table");
  if (table) return { kind: "markdown", text: tableExcerpt(table, range).trim() };
  const list = block.matches("ol, ul") ? block as HTMLOListElement | HTMLUListElement
    : block.querySelector<HTMLOListElement | HTMLUListElement>(":scope > ol, :scope > ul");
  if (list) return { kind: "markdown", text: listExcerpt(list, range).trim() };
  const code = block.closest<HTMLElement>(CODE_BLOCK_SELECTOR) ?? block.querySelector<HTMLElement>(CODE_BLOCK_SELECTOR);
  if (code) return codeExcerpt(code, range);
  // 段落里选中的是渲染后的字，不是 Markdown 源文：按纯文本收，超长时截前缀而不按语法树（会把形似标签的字整段舍弃）。
  return { kind: "text", text: selectedText(block, range).trim() };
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
  return contentTextNodes(element, skip)
    .map((node) => {
      if (!range.intersectsNode(node)) return "";
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.data.length;
      return node.data.slice(start, end);
    })
    .join("");
}

function tableExcerpt(table: HTMLTableElement, range: Range): string {
  const cells = (row: HTMLTableRowElement) =>
    `| ${[...row.cells].map((cell) => (cell.textContent ?? "").trim().replaceAll("|", "\\|")).join(" | ")} |`;
  const header = table.tHead?.rows[0];
  const body = [...table.tBodies].flatMap((section) => [...section.rows]).filter((row) => range.intersectsNode(row));
  if (!header) return body.map(cells).join("\n");
  if (!body.length) return selectedText(header, range).trim();
  const divider = `|${[...header.cells].map(() => "---").join("|")}|`;
  return [cells(header), divider, ...body.map(cells)].join("\n");
}

function listExcerpt(list: HTMLOListElement | HTMLUListElement, range: Range): string {
  const ordered = list instanceof HTMLOListElement;
  const first = ordered ? list.start || 1 : 1;
  return [...list.children]
    .map((item, index) => {
      if (!range.intersectsNode(item)) return "";
      const text = selectedText(item, range).trim().replace(/\s*\n\s*/g, " ");
      return text ? `${ordered ? `${first + index}.` : "-"} ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** 逐行取选中的文字再拼回原文（行的表示见 `rendered-code-text`）。 */
function codeExcerpt(code: HTMLElement, range: Range): ExcerptPart {
  const language = code.dataset.language ?? "";
  const body = code.querySelector("pre > code");
  const lines = body ? renderedCodeLines(body).filter((line) => range.intersectsNode(line)) : [];
  const text = joinCodeLines(lines, (line) => selectedText(line, range));
  return { kind: "code", text: text.trim() ? text : "", language };
}
