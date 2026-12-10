import { CopyIcon, TextQuoteIcon } from "lucide-react";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { copyText } from "@/lib/clipboard";
import { useDockContentVisible } from "@/lib/dock/dock-content-visibility";
import { shortcutLabel, useAppHotkey } from "@/lib/keyboard/shortcuts";

import type { TextSelectionState } from "./use-text-selection";

/**
 * 「选中 → 对话」的浮条：选区确定后在选区第一行上方、与选区起点对齐出现「复制」「添加到对话 ⌘L」（放在下方会盖住正往下读
 * 的内容，上方放不下时由弹层自动翻到下方）。「复制」只写选中的原样文字（`PendingSelection.text`）；「添加到对话」与 ⌘L
 * 直接把摘录加进输入框上方的摘录条（`TextSelectionState.addToConversation`，右键菜单同一个动作）。对话线程、文件阅读器与
 * 终端共用，各界面只提供选区来源。
 *
 * 不能添加时浮条照样出现：复制可用，「添加到对话」置灰、提示写明原因，⌘L 不接。
 *
 * 显隐只看 `state.pending`，弹层的「点到外面」不关它（拖选结束的那次 click 也算点到外面），选区折叠才消失。来源在右侧
 * 面板里被切走或收起（`useDockContentVisible` 为假）时放弃选区、停用热键：选区仍留在隐藏的 DOM 里，否则 ⌘L 会把用户
 * 看不见的内容加进输入框。
 */
export function SelectionToolbar({ state }: { state: TextSelectionState }) {
  const { pending, origin, unavailable, addToConversation, close } = state;
  const visible = useDockContentVisible();

  useEffect(() => {
    if (!visible) close();
  }, [visible, close]);

  useAppHotkey("addToChat", addToConversation, { enabled: visible && !!pending && unavailable === null });

  if (!visible || !pending) return null;
  const copy = () => void copyText(pending.text, { success: "已复制", logEvent: "selection_copy_failed", logData: { source: origin.source, length: pending.text.length } });
  return (
    <Popover open>
      {/* 按下时不抢焦点、不动选区：两个动作都要用页面上的选区。 */}
      <PopoverContent
        anchor={pending.anchor}
        side="top"
        align="start"
        sideOffset={8}
        initialFocus={false}
        finalFocus={false}
        className="w-auto flex-row items-center gap-0.5 rounded-2xl p-1"
        data-slot="selection-toolbar"
        onMouseDown={(event) => event.preventDefault()}
      >
        <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-xl px-2.5 text-xs" onClick={copy}>
          <CopyIcon className="size-3.5" />
          复制
        </Button>
        <Tooltip disabled={unavailable === null}>
          <TooltipTrigger
            render={
              // aria-disabled 而不是 disabled：禁用的按钮收不到悬停，原因的提示条出不来。
              <Button
                variant="ghost"
                size="sm"
                aria-label="添加到对话"
                aria-disabled={unavailable !== null || undefined}
                className="h-7 gap-1.5 rounded-xl px-2.5 text-xs aria-disabled:cursor-default aria-disabled:opacity-50"
                onClick={addToConversation}
              />
            }
          >
            <TextQuoteIcon className="size-3.5" />
            添加到对话
            <Kbd className="bg-transparent">{shortcutLabel("addToChat")}</Kbd>
          </TooltipTrigger>
          <TooltipContent side="bottom">{unavailable}</TooltipContent>
        </Tooltip>
      </PopoverContent>
    </Popover>
  );
}
