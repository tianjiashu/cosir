import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

import { remoteImageHost } from "@/components/markdown/remote-image-links";
import type { ClipboardContent } from "@/lib/clipboard";
import { turnAnswerMarkdown, type TurnLayout } from "@/lib/assistant/turn/turn-layout";
import { renderedProseClipboard } from "@/lib/markdown/rendered-prose";

/**
 * 「复制回复」的内容：回复正文渲染后的文字（富文本 + 纯文本，不带图片），回复脚注的复制按钮与右键菜单共用。
 *
 * 取回合里正文块（`data-slot="prose-part"`，按 `data-part-index` 对上 `layout.answer`）渲染好的 DOM。按钮与菜单都在这条
 * 回复上，回合必然已挂载；正文块一个都没渲染出来时（还没生成正文）退回 Markdown 源文。
 */
export function turnAnswerClipboard(turnRoot: Element, layout: Pick<TurnLayout, "answer">): ClipboardContent {
  const blocks = layout.answer.flatMap(({ index }) => {
    const block = turnRoot.querySelector<HTMLElement>(`[data-slot="prose-part"][data-part-index="${index}"]`);
    return block ? [block] : [];
  });
  return blocks.length ? renderedProseClipboard(blocks) : { text: turnAnswerMarkdown(layout) };
}

/** 回复里只有图片、没有文字可复制：「复制回复」不出现（「复制为 Markdown」照常，源文里有图片的写法）。 */
export function isImageOnlyAnswer(markdown: string): boolean {
  // 绝大多数回复没有图片，不必解析；流式期间每次更新都会问。
  if (!/!\[|<img/i.test(markdown)) return false;
  const tree = fromMarkdown(markdown);
  // 引用式写法（`![图][1]`）的地址写在别处的定义里。
  const addresses = new Map(tree.children.flatMap((node) => (node.type === "definition" ? [[node.identifier, node.url] as const] : [])));
  return !hasText(tree, addresses);
}

/** 网站图片在界面上就是一段链接文字（`remote-image-links`），算文字；其余图片显示成图，不算。 */
function hasText(node: Nodes, addresses: ReadonlyMap<string, string>): boolean {
  if (node.type === "image") return remoteImageHost(node.url) !== null;
  if (node.type === "imageReference") return remoteImageHost(addresses.get(node.identifier)) !== null;
  if (node.type === "html") return node.value.replace(/<[^>]*>/g, "").trim() !== "";
  if ("value" in node) return node.value.trim() !== "";
  return "children" in node && node.children.some((child) => hasText(child, addresses));
}
