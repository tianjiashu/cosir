import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

import type { ClipboardContent } from "@/lib/clipboard";
import { excerptBlocksIn } from "@/lib/text-selection/excerpt-blocks";

import { joinCodeLines, renderedCodeLines } from "./rendered-code-text";

/**
 * 摘录与复制回复共用的正文边界：代码块语言标签、按钮、表格和图表工具条，以及悬停时出现或让位的元素（对话代码块的
 * 语言名）不属于正文。漏掉一个，整块选中就会被判成没选全：它的文字选不到。
 */
export const PROSE_CHROME_SELECTOR = 'button, [data-streamdown$="-header"], [data-streamdown$="-actions"], [data-reveal], [data-reveal-conceal]';

const COPY_DECORATION_SELECTOR = '[aria-hidden="true"], svg';

/**
 * 回复复制的唯一语义出口。先把渲染器的行、公式和图表换成独立于应用 CSS 的正文，再从同一份正文生成两种 MIME。
 * HTML 保留标题、列表、表格、代码与 MathML；纯文本把公式换成 TeX。图表以带语言的源码保留含义，不复制交互控件。
 * `blocks` 按文档顺序且互不嵌套；源文来自渲染时已登记的可摘录块，不重新渲染整篇 Markdown。
 */
export function renderedProseClipboard(blocks: readonly HTMLElement[]): ClipboardContent {
  const container = document.createElement("div");
  for (const block of blocks) container.append(portableProse(block));
  const html = container.innerHTML;
  // MathML 的布局文字会把上下标拆散；纯文本使用同一公式携带的原始 TeX。
  for (const math of container.querySelectorAll("math")) {
    const source = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (source !== undefined && source !== null) math.replaceWith(document.createTextNode(source));
  }
  container.style.cssText = "position:fixed;left:-100000px;top:0;width:800px;white-space:normal;";
  document.body.append(container);
  try {
    return { text: container.innerText.trim(), html };
  } finally {
    container.remove();
  }
}

/** 只清理副本；先恢复语义，后去掉渲染时的样式与装饰，避免把正文当图标删除。 */
function portableProse(block: HTMLElement): HTMLElement {
  const copy = block.cloneNode(true) as HTMLElement;
  const excerpts = excerptBlocksIn(block);
  const diagrams = [...block.querySelectorAll('[data-streamdown="mermaid"]')];
  const sources = new Map<Element, string[]>();
  for (const [index, diagram] of [...copy.querySelectorAll('[data-streamdown="mermaid"]')].entries()) {
    const excerpt = excerpts.find(({ element }) => element.contains(diagrams[index]));
    const source = excerpt?.kind === "markdown" ? excerpt.source : undefined;
    if (!excerpt || source === undefined) continue;
    if (!sources.has(excerpt.element)) sources.set(excerpt.element, mermaidSources(fromMarkdown(source)));
    const code = sources.get(excerpt.element)!.shift();
    if (code !== undefined) {
      const pre = document.createElement("pre");
      const body = document.createElement("code");
      body.setAttribute("lang", "mermaid");
      body.textContent = code;
      pre.append(body);
      diagram.replaceWith(pre);
    }
  }
  for (const katex of copy.querySelectorAll(".katex")) {
    const math = katex.querySelector("math");
    if (math) katex.replaceWith(math);
  }
  for (const code of copy.querySelectorAll("pre > code")) {
    const lines = renderedCodeLines(code);
    if (lines.length) code.textContent = joinCodeLines(lines);
  }
  for (const element of copy.querySelectorAll('[data-streamdown="strong"]')) {
    const strong = document.createElement("strong");
    strong.append(...element.childNodes);
    element.replaceWith(strong);
  }
  // 链接里的图片换成说明文字：地址是本次运行的本机资源，贴到别处是破图；整张去掉则只剩一个空链接。
  for (const image of copy.querySelectorAll<HTMLImageElement>("a img")) image.replaceWith(image.alt);
  for (const node of copy.querySelectorAll(`${PROSE_CHROME_SELECTOR}, ${COPY_DECORATION_SELECTOR}`)) node.remove();
  // content-visibility / containment 与高亮样式属于渲染器，不能随 HTML 带进接收方。
  for (const element of [copy, ...copy.querySelectorAll("*")]) {
    for (const name of element.getAttributeNames()) {
      if (["class", "style", "hidden", "role", "tabindex", "id"].includes(name) || name.startsWith("data-") || name.startsWith("aria-")) element.removeAttribute(name);
    }
  }
  return copy;
}

/** 图表可位于列表或引用内；遍历顺序与渲染 DOM 一致，同一源块中的多个图各取自己的源码。 */
function mermaidSources(node: Nodes): string[] {
  if (node.type === "code" && node.lang === "mermaid") return [node.value];
  return "children" in node ? node.children.flatMap(mermaidSources) : [];
}
