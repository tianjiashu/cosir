import { ArrowUpRightIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { contextTargetRef, type ContextTarget } from "@/lib/context-menu/context-targets";

/**
 * 行尾的「打开」：跳到调用对应的资源（Session、终端会话、浏览器标签、工作区文件）。低频入口，所在区域（`data-reveal-scope`）
 * 被悬停或键盘聚焦时才显示；隐藏时仍占位，显隐不推动行内文字。
 */
export function CallOpenButton({ label, onClick, contextTarget }: {
  /** 读屏名称：打开什么，如「打开分叉会话：前端部分」。 */
  label: string;
  onClick: () => void;
  /** 打开的是文件、网页这类链接目标时，登记给对话右键菜单（Session、终端、浏览器标签不是链接，不传）。 */
  contextTarget?: ContextTarget;
}) {
  return (
    <Button
      ref={contextTarget ? contextTargetRef(contextTarget) : undefined}
      type="button"
      variant="ghost"
      size="xs"
      data-reveal
      className="text-muted-foreground hover:text-foreground shrink-0"
      onClick={onClick}
      aria-label={label}
    >
      打开<ArrowUpRightIcon aria-hidden="true" />
    </Button>
  );
}
