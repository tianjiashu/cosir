import { useThreadViewport } from "@assistant-ui/react";
import { useCallback } from "react";

import { SelectionToolbar } from "@/components/text-selection/selection-toolbar";
import { useDomSelectionSource, useTextSelection } from "@/components/text-selection/use-text-selection";
import type { QuoteCapsule } from "@/lib/assistant/capsules";
import { excerptBlocksIn } from "@/lib/text-selection/excerpt-blocks";
import { excerptOriginOf } from "@/lib/text-selection/excerpt-origin";
import { blocksWithSelectedText, selectionExcerpt } from "@/lib/text-selection/selection-excerpt";

/**
 * 对话线程的选区来源：选区两端在同一条消息里（助手回复、用户消息、Agent 来信）时，取这条消息里登记过的可摘录块
 * （正文 Markdown 与工具卡片的纯文本，见 `excerpt-blocks`），换成带出处（内容自己声明的，见 `excerpt-origin`）、不带位置的摘录；浮条是
 * 通用的 `SelectionToolbar`。块外的界面文字与输入框不进摘录。看板子会话详情里的只读线程同样挂它：摘录插进的是当前会话的输入框。
 *
 * 摘录自带原文、不指向任何工作区路径，所以不绑工作区（`workspaceId={null}`）：任何前台会话都能加，会话的工作区归属
 * 还在加载时也不该因此不能加。
 */
export function ThreadSelection() {
  const host = useThreadViewport((state) => state.element.viewport);
  const selection = useTextSelection({ workspaceId: null, source: "conversation" });
  const resolve = useCallback((range: Range): QuoteCapsule | null => {
    const message = host && selectedMessage(range, host);
    if (!message) return null;
    const blocks = excerptBlocksIn(message);
    const text = selectionExcerpt(range, blocks);
    return text ? { kind: "quote", ...excerptOriginOf(blocksWithSelectedText(range, blocks), message), text } : null;
  }, [host]);
  useDomSelectionSource(host, selection, resolve);
  return <SelectionToolbar state={selection} />;
}

/**
 * 选区所在的那条消息（assistant-ui 的消息根节点自带 `data-message-id`）；两端不在同一条消息里时为 null。
 * 摘录只取一条消息：跨消息的选区说不清是谁的哪段原话，宁可不出摘录入口。
 */
function selectedMessage(range: Range, host: HTMLElement): HTMLElement | null {
  const messageOf = (node: Node) => {
    const message = elementOf(node)?.closest<HTMLElement>("[data-message-id]") ?? null;
    return message && host.contains(message) ? message : null;
  };
  const message = messageOf(range.startContainer);
  return message && message === messageOf(range.endContainer) ? message : null;
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}
