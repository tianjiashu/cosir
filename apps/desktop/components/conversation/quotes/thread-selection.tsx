import { useThreadViewport } from "@assistant-ui/react";
import { useCallback } from "react";

import { SelectionToolbar } from "@/components/text-selection/selection-toolbar";
import { useDomSelectionSource, useTextSelection } from "@/components/text-selection/use-text-selection";
import type { QuoteCapsule } from "@/lib/assistant/capsules";
import { excerptBlocksIn } from "@/lib/text-selection/excerpt-blocks";
import { selectionExcerpt } from "@/lib/text-selection/selection-excerpt";

/**
 * 对话线程的选区来源：选区两端在同一条消息里（助手回复、用户消息、Agent 来信）时，取这条消息里登记过的可摘录块
 * （正文 Markdown 与工具卡片的纯文本，见 `excerpt-blocks`），换成不带位置的摘录；浮条与评论框是通用的
 * `SelectionToolbar`。块外的界面文字与输入框不进摘录。看板子会话详情里的只读线程同样挂它：摘录插进的是当前会话的输入框。
 */
export function ThreadSelection({ workspaceId }: { workspaceId: number }) {
  const host = useThreadViewport((state) => state.element.viewport);
  const selection = useTextSelection();
  const resolve = useCallback((range: Range): QuoteCapsule | null => {
    const message = host && selectedMessage(range, host);
    if (!message) return null;
    const text = selectionExcerpt(range, excerptBlocksIn(message));
    return text ? { kind: "quote", text } : null;
  }, [host]);
  useDomSelectionSource(host, selection, resolve);
  return <SelectionToolbar state={selection} workspaceId={workspaceId} source="conversation" />;
}

/**
 * 选区所在的那条消息（assistant-ui 的消息根节点自带 `data-message-id`）；两端不在同一条消息里时为 null。
 * 摘录只取一条消息：跨消息的选区说不清是谁的哪段原话，宁可不出摘录入口。
 */
function selectedMessage(range: Range, host: HTMLElement): HTMLElement | null {
  const messageOf = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement;
    const message = element?.closest<HTMLElement>("[data-message-id]") ?? null;
    return message && host.contains(message) ? message : null;
  };
  const message = messageOf(range.startContainer);
  return message && message === messageOf(range.endContainer) ? message : null;
}
