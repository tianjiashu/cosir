import type { Element, Root } from "hast";

/**
 * 给每个单元格的内容包一层 `[data-table-cell-content]`，列宽下限才能按内容算（「内容宽与定值取小」，见 `styles/markdown.css`）：
 * 浏览器不支持在单元格自己身上写这种宽度，写定值又会让短列多的小表无故横向滚动。
 *
 * 用 span 不用 div：复制回复时样式被去掉，块级元素会在纯文本的单元格之间多出换行（原生复制同理，见样式里的 display）。
 */
function wrapCells(node: Root | Element): void {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    wrapCells(child);
    if (child.tagName !== "td" && child.tagName !== "th") continue;
    child.children = [{ type: "element", tagName: "span", properties: { dataTableCellContent: "" }, children: child.children }];
  }
}

/** rehype 插件：所有 Markdown 渲染面（含表格全屏）共用；放在清洗之后，包的那层不会被去掉。 */
export function rehypeTableCellContent() {
  return (tree: Root) => wrapCells(tree);
}
