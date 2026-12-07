import type { ClipboardContent } from "@/lib/clipboard";
import { turnAnswerMarkdown, type TurnLayout } from "@/lib/assistant/turn/turn-layout";
import { renderedProseClipboard } from "@/lib/markdown/rendered-prose";

/**
 * 「复制回复」的内容：回复正文渲染后的样子（富文本 + 纯文本），回复脚注的复制按钮与右键菜单共用。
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
