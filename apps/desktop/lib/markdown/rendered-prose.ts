import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

import type { ClipboardContent } from "@/lib/clipboard";
import { registeredMarkdown } from "@/lib/text-selection/excerpt-blocks";

/**
 * 摘录与复制共用的正文边界：代码块语言标签、按钮、表格和图表工具条、图片显示不出来时的说明，以及悬停时出现或让位的元素（对话代码块的
 * 语言名）不属于正文。漏掉一个，整块选中就会被判成没选全：它的文字选不到。
 */
export const PROSE_CHROME_SELECTOR = 'button, [data-streamdown="code-block-header"], [data-streamdown$="-actions"], [data-image-status], [data-reveal], [data-reveal-conceal]';

const DECORATION_SELECTOR = '[aria-hidden="true"], svg';
const FORMULA_SELECTOR = ".katex";
const DIAGRAM_SELECTOR = '[data-streamdown="mermaid"]';

/**
 * 选区落在它们里面时，外面的结构不带出来：在一个单元格、一个列表项里选几个字，得到的就是这几个字，不是一行表格或一项
 * 列表。图表里选中的是标签文字，不是整张图。选区伸到它们外面（跨了几项、几格，或拖到下一段）时结构照常保留。
 */
const UNIT_SELECTOR = `li, td, th, blockquote, body, ${DIAGRAM_SELECTOR}, ${DIAGRAM_SELECTOR} *`;

/**
 * 把页面上渲染好的正文还原成与界面无关的 DOM：复制回复、选区复制与摘录的唯一还原出处，各处不另拼文字。渲染后的公式有
 * 读屏、源文、排版三份文字，代码行之间没有换行字符，只拼文本节点一定会变样。
 *
 * 只取 `range` 盖住的部分（缺省整个 `root`），一个字不多；例外是公式，选到一部分也给完整的（半截公式没有意义）。选中的字
 * 外面的粗体、链接、标题与代码块保留，所以格式不随选多选少变化。
 */
export function portableProse(root: Element, range = wholeOf(root)): HTMLElement {
  const selected = boundedRange(root, range);
  const prose = cloneSelected(root, selected, range.commonAncestorContainer);
  for (const formula of prose.querySelectorAll(FORMULA_SELECTOR)) {
    const math = formula.querySelector("math");
    if (math) formula.replaceWith(math);
  }
  for (const code of prose.querySelectorAll("pre > code")) restoreCode(code);
  restoreDiagrams(prose, root, selected);
  for (const element of prose.querySelectorAll('[data-streamdown="strong"]')) {
    const strong = document.createElement("strong");
    strong.append(...element.childNodes);
    element.replaceWith(strong);
  }
  // 页内锚点（脚注角标）离开这篇文档就没有去处，只留文字。
  for (const anchor of prose.querySelectorAll('a[href^="#"]')) anchor.replaceWith(...anchor.childNodes);
  // 只给文字，图片与它显示不出来时的说明都不带、也不留占位。
  for (const image of prose.querySelectorAll("img, [data-image-status]")) removeWithShells(image, prose);
  for (const node of prose.querySelectorAll(`${PROSE_CHROME_SELECTOR}, ${DECORATION_SELECTOR}`)) node.remove();
  // content-visibility / containment 与高亮样式属于渲染器，不能随 HTML 带进接收方；`title` 是界面的悬停提示。
  for (const element of prose.querySelectorAll("*")) {
    for (const name of element.getAttributeNames()) {
      if (name === "class" && element.matches("pre > code")) continue; // 语言写在这里，见 `restoreCode`
      if (["class", "style", "hidden", "role", "tabindex", "id", "title", "draggable"].includes(name) || name.startsWith("data-") || name.startsWith("aria-")) element.removeAttribute(name);
    }
  }
  return prose;
}

/** 选区里有没有公式，包括选区整个落在一个公式里面。 */
export function includesFormula(range: Range): boolean {
  const common = elementOf(range.commonAncestorContainer);
  return common.closest(FORMULA_SELECTOR) !== null || [...common.querySelectorAll(FORMULA_SELECTOR)].some((formula) => selectsFormula(formula, range));
}

/**
 * 剪贴板的两种格式，从同一份正文生成：HTML 保留标题、列表、表格、代码与 MathML；纯文本把公式换成 TeX。图表以带语言的
 * 源码保留含义。`blocks` 按文档顺序且互不嵌套，`range` 缺省取整块。
 */
export function renderedProseClipboard(blocks: readonly Element[], range?: Range): ClipboardContent {
  const container = document.createElement("div");
  for (const block of blocks) container.append(portableProse(block, range));
  const html = container.innerHTML;
  // MathML 的布局文字会把上下标拆散；纯文本使用同一公式携带的原始 TeX。
  for (const math of container.querySelectorAll("math")) math.replaceWith(formulaSource(math) ?? "");
  container.style.cssText = "position:fixed;left:-100000px;top:0;width:800px;white-space:normal;";
  document.body.append(container);
  try {
    return { text: container.innerText.trim(), html };
  } finally {
    container.remove();
  }
}

/** 一个公式的 TeX 源文，渲染器随 MathML 带在里面。 */
export function formulaSource(math: Element): string | null {
  return math.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? null;
}

function elementOf(node: Node): Element {
  return node instanceof Element ? node : node.parentElement!;
}

function wholeOf(root: Element): Range {
  const whole = document.createRange();
  whole.selectNodeContents(root);
  return whole;
}

/** `range` 落在 `root` 里的那一段。 */
function within(root: Element, range: Range): Range {
  const part = wholeOf(root);
  if (part.compareBoundaryPoints(Range.START_TO_START, range) < 0) part.setStart(range.startContainer, range.startOffset);
  if (part.compareBoundaryPoints(Range.END_TO_END, range) > 0) part.setEnd(range.endContainer, range.endOffset);
  return part;
}

/** 真选到了公式里的字。只碰到边界的不算：三击选公式前面的文字时，终点落在公式的第一个字之前。 */
function selectsFormula(formula: Element, range: Range): boolean {
  return range.intersectsNode(formula) && within(formula, range).toString().trim() !== "";
}

/** `range` 在 `root` 里的那一段，两端的公式选到了就补全、只碰到边界就排除。 */
function boundedRange(root: Element, range: Range): Range {
  const bounded = within(root, range);
  const first = elementOf(bounded.startContainer).closest(FORMULA_SELECTOR);
  const last = elementOf(bounded.endContainer).closest(FORMULA_SELECTOR);
  // 先看完两端再动：补全一端会改变另一端的判断。
  const [keepFirst, keepLast] = [first && selectsFormula(first, bounded), last && selectsFormula(last, bounded)];
  if (first) bounded[keepFirst ? "setStartBefore" : "setStartAfter"](first);
  if (last) bounded[keepLast ? "setEndAfter" : "setEndBefore"](last);
  return bounded;
}

/**
 * 复制选中的节点，连同它们外面的各层元素（`cloneContents` 只给公共祖先里面的），到装得下整个选区的那个单元为止。
 * `scope` 是整个选区的公共祖先，不是这一块里的：从列表最后一项拖到下一段时，这一块里虽然只有一项，编号仍要保留。
 */
function cloneSelected(root: Element, range: Range, scope: Node): HTMLElement {
  let content: Node = range.cloneContents();
  for (let outer: Element | null = elementOf(range.commonAncestorContainer); outer && root.contains(outer); outer = outer.parentElement) {
    if (outer.matches(UNIT_SELECTOR) && outer.contains(scope)) break;
    const shell = outer.cloneNode(false);
    shell.appendChild(content);
    content = shell;
  }
  const prose = document.createElement("div");
  prose.append(content);
  keepPositions(prose, range, scope);
  return prose;
}

/**
 * 前面的内容没选中时，余下的位置与状态不能变：列表编号从选中的那一项起、它的勾选框留着，表格首行补上空格子，否则值会落到
 * 别的列名下面。
 */
function keepPositions(prose: HTMLElement, range: Range, scope: Node): void {
  const start = elementOf(range.startContainer);
  const items: Element[] = [];
  for (let item = start.closest("li"); item && !item.contains(scope); item = item.parentElement!.closest("li")) items.unshift(item);
  // 选区从这几层列表的中间开始，前面的都没选中，所以它们依次是副本里的第一个列表、其中的第一个列表……
  let list: Element = prose;
  for (const item of items) {
    list = list.querySelector("ol, ul")!;
    if (item.parentElement instanceof HTMLOListElement) (list as HTMLOListElement).start = item.parentElement.start + [...item.parentElement.children].indexOf(item);
    const box = item.querySelector(':scope > input[type="checkbox"], :scope > p:first-child > input[type="checkbox"]');
    if (box && !range.intersectsNode(box)) list.querySelector("li")!.prepend(box.cloneNode());
  }
  const cell = start.closest<HTMLTableCellElement>("td, th");
  if (cell && !cell.contains(scope)) {
    prose.querySelector("tr")!.prepend(...Array.from({ length: cell.cellIndex }, () => document.createElement(cell.localName)));
  }
}

/** 渲染库把每行代码画成 `code` 下的一个 span，行与行之间没有换行字符；空行例外，它的 span 里放着一个 `\n` 占位。 */
function restoreCode(code: Element): void {
  const language = code.closest("[data-language]")?.getAttribute("data-language");
  const lines = [...code.querySelectorAll(":scope > span")].map((line) => line.textContent ?? "");
  if (lines.length) code.textContent = lines.map((line) => (line === "\n" ? "" : line)).join("\n");
  if (language) code.className = `language-${language}`;
  else code.removeAttribute("class");
}

/** 图表换回带语言的源码：源文来自渲染时登记的 Markdown，按图在那片 Markdown 里的次序取，不重新渲染。 */
function restoreDiagrams(prose: HTMLElement, root: Element, range: Range): void {
  const copies = [...prose.querySelectorAll(DIAGRAM_SELECTOR)];
  if (!copies.length) return;
  const selected = [...root.querySelectorAll(DIAGRAM_SELECTOR)].filter((diagram) => range.intersectsNode(diagram));
  for (const [index, copy] of copies.entries()) {
    const markdown = registeredMarkdown(selected[index]!);
    if (!markdown) continue;
    const position = [...markdown.container.querySelectorAll(DIAGRAM_SELECTOR)].indexOf(selected[index]!);
    const source = mermaidSources(fromMarkdown(markdown.source))[position];
    if (source === undefined) continue;
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.className = "language-mermaid";
    code.textContent = source;
    pre.append(code);
    // 连同图外面写着「mermaid」的标题栏一起换掉。
    (copy.closest('[data-streamdown="mermaid-block"]') ?? copy).replaceWith(pre);
  }
}

/** 去掉一个元素，连同因此空了的外壳（链接、段落、列表项、引用、标题……）；单元格留着，去掉会让表格错列。 */
function removeWithShells(element: Element, root: Element): void {
  let shell = element.parentElement;
  element.remove();
  while (shell && shell !== root && !shell.matches("td, th") && !shell.textContent?.trim() && !shell.querySelector("img, hr, input, [data-image-status]")) {
    const outer: HTMLElement | null = shell.parentElement;
    shell.remove();
    shell = outer;
  }
}

/** 图表可位于列表或引用内；遍历顺序与渲染 DOM 一致。 */
function mermaidSources(node: Nodes): string[] {
  if (node.type === "code" && node.lang === "mermaid") return [node.value];
  return "children" in node ? node.children.flatMap(mermaidSources) : [];
}
