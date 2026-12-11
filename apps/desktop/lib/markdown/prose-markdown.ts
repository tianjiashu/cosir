import { fromDom } from "hast-util-from-dom";
import { toMdast, type Handle } from "hast-util-to-mdast";

import { serializeMarkdown } from "./markdown-syntax";
import { formulaSource } from "./rendered-prose";

/** 单元格里放不下的块级元素（来自内嵌 HTML）：Markdown 的表格一行就是一行。 */
const CELL_BLOCK_SELECTOR = ":is(td, th) :is(ul, ol, li, p, div, pre, blockquote)";

/** 还原好的正文（`portableProse`，用完即弃）换成 Markdown。 */
export function proseMarkdown(prose: HTMLElement): string {
  for (const block of prose.querySelectorAll(CELL_BLOCK_SELECTOR)) {
    block.replaceWith(...block.childNodes, ...(block.nextSibling ? [document.createElement("br")] : []));
  }
  // hast 里没有取 TeX 的现成办法，先在 DOM 上取好。
  const sources = [...prose.querySelectorAll("math")].map(formulaSource);
  const math: Handle = (state, node) => {
    const value = sources.shift() ?? "";
    const formula = node.properties.display === "block" ? { type: "math" as const, value } : { type: "inlineMath" as const, value };
    state.patch(node, formula);
    return formula;
  };
  const br: Handle = (state, node) => {
    const line = state.inTable ? { type: "html" as const, value: "<br>" } : { type: "break" as const };
    state.patch(node, line);
    return line;
  };
  return serializeMarkdown(toMdast(fromDom(prose), { handlers: { math, br } }));
}
