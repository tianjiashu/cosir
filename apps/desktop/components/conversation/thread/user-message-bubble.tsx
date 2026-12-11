import type { ReactNode } from "react";

import { ClampedContent } from "@/components/ui/clamped-content";
import { useDisclosure, userMessageKey } from "@/lib/assistant/turn/disclosure-store";
import { USER_MESSAGE_CLAMP_HEIGHT } from "@/lib/assistant/turn/user-message-clamp";

/**
 * 用户消息气泡：长消息默认收起到固定高度，底部渐隐，气泡内给「显示全部 / 收起」。
 *
 * 浅底、正文色：对话的主角是 Agent 的回答，用户的话不该是整页最重的元素。气泡里的 Markdown 与链接
 * 沿用主题默认样式，不再反色；行内代码默认底色就是 `--muted`（与气泡同色），所以气泡就地覆盖
 * `--inline-code-background`。需要定位气泡时用 `data-slot="user-message-bubble"`，不按配色类名选择。
 *
 * 长消息是用户自己刚写的，全文铺开只会把回复推远，所以刚发出的那条也收起（规则见 `ClampedContent`）。开合记在 Session 分桶的开合状态里，虚拟列表卸载再挂载不丢；估高读同一个键与
 * 同一组尺寸（`user-message-clamp`）。复制取消息全文，与收起无关。
 *
 * 气泡按内容定宽（外层列 `items-end`），`max-w-full` 不能省：没有它，内容的最小宽度会把气泡撑出列外，左半截连同
 * 「显示全部」一起落到视口外，里面的表格、公式也因为没有边界而不会自己滚动。
 */
export function UserMessageBubble({ sessionId, messageId, children }: { sessionId: number; messageId: string; children: ReactNode }) {
  const [open, setOpen] = useDisclosure(sessionId, userMessageKey(messageId), false);
  return (
    <div data-slot="user-message-bubble" className="bg-muted text-foreground max-w-full rounded-2xl px-4 py-3 text-chat wrap-break-word [--inline-code-background:color-mix(in_oklab,currentColor_10%,transparent)]">
      <ClampedContent limit={USER_MESSAGE_CLAMP_HEIGHT} open={open} onOpenChange={setOpen}>{children}</ClampedContent>
    </div>
  );
}
