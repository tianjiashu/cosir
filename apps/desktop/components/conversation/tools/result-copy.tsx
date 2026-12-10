import type { ReactNode } from "react";

import { CopyIconButton } from "@/components/ui/copy-icon-button";
import { cn } from "@/lib/utils";

/** 复制什么：按钮名（如「复制补丁」）、点击时才取的正文，以及写剪贴板失败时的日志事件与字段。 */
export type ResultCopy = { label: string; getText: () => string; logEvent: string; logData?: Record<string, unknown> };

/**
 * 结果正文与它右上角的「复制」：与终端卡「复制输出」同一位置与样式——叠在正文右上角、悬停或键盘聚焦这块正文才出现
 * （`data-reveal-scope` / `data-reveal`，显隐规则只在 `globals.css`）。按钮是界面元素，不进选区摘录（摘录跳过按钮）。
 *
 * 复制的是结果的原文（补丁、子 Agent 的最终输出、结果列表），不是界面上截断或省略后的样子；正文按 kind 视图各自的
 * 展示数据给，这里不解释。`buttonClassName` 给按钮底色：要与所在的底面一致，盖住下面的正文而不显出色块。
 */
export function ResultCopyScope({ copy, buttonClassName, className, children }: {
  copy: ResultCopy;
  buttonClassName?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div data-reveal-scope className={cn("relative", className)}>
      {children}
      <div data-reveal className={cn("absolute top-0 right-0 flex rounded-md", buttonClassName ?? "bg-background")}>
        <CopyIconButton label={copy.label} size="xs" getText={copy.getText} logEvent={copy.logEvent} logData={copy.logData} />
      </div>
    </div>
  );
}
