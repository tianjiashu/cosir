import { CopyIcon, CornerDownLeftIcon, TextQuoteIcon } from "lucide-react";
import { useEffect } from "react";

import { QUOTE_TOTAL_MAX } from "@/electron/shared/quote-limits";
import { QuoteNoteField } from "@/components/conversation/quotes/quote-note-field";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { quoteHeadline } from "@/lib/assistant/capsules";
import { useDockContentVisible } from "@/lib/dock/dock-content-visibility";
import { shortcutLabel, useAppHotkey } from "@/lib/keyboard/shortcuts";

import type { PendingSelection, TextSelectionState } from "./use-text-selection";

/** 批注框打开期间原选区的替身高亮：焦点进了批注框，页面上的原选区会消失。 */
const PENDING_HIGHLIGHT = "cosir-selection-pending";

/**
 * 选中文字的浮条：选区确定后在选区第一行上方、与选区起点对齐出现「复制」「摘录 ⌘L」（放在下方会盖住正往下读的内容，上方
 * 放不下时由弹层自动翻到下方）。「复制」与 ⌘C 一样；「摘录」、⌘L 与右键菜单的「摘录」是同一个动作，在原位展开
 * 批注框。对话线程、文件阅读器与终端共用，各界面只提供选区来源。
 *
 * 摘录不了时没有「摘录」这个按钮（`TextSelectionState.canQuote`），不置灰也不解释，只剩「复制」。
 *
 * 显隐只看 `state.pending`：浮条状态下弹层的「点到外面」不关它（拖选结束的那次 click 也算点到外面），选区折叠才消失。
 * 来源在右侧面板里被切走或收起（`useDockContentVisible` 为假）时放弃选区、停用热键：选区仍留在隐藏的 DOM 里，否则 ⌘L
 * 会摘录用户看不见的内容；写了字的批注随之加进输入框（`TextSelectionState.leave`）。
 */
export function SelectionToolbar({ state }: { state: TextSelectionState }) {
  const { pending, annotating, canQuote, room, startAnnotation, leave } = state;
  const visible = useDockContentVisible();

  useEffect(() => {
    if (!visible) leave();
  }, [visible, leave]);

  useAppHotkey("addToChat", startAnnotation, { enabled: visible && canQuote && !annotating });

  if (!visible || !pending) return null;
  // 批注框开着时切到了没有输入框的界面（配置页等）：先收起，回来接着写。
  if (annotating) return room !== null ? <AnnotationPopover state={state} pending={pending} /> : null;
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
        <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-xl px-2.5 text-xs" onClick={pending.copy}>
          <CopyIcon className="size-3.5" />
          复制
        </Button>
        {canQuote && (
          <Button variant="ghost" size="sm" aria-label="摘录" className="h-7 gap-1.5 rounded-xl px-2.5 text-xs" onClick={startAnnotation}>
            <TextQuoteIcon className="size-3.5" />
            摘录
            <Kbd className="bg-transparent">{shortcutLabel("addToChat")}</Kbd>
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * 摘录的批注框：上面是原文首行，下面写批注（可留空），回车或按钮连同原文加进输入框上方的摘录条，Esc 放弃。写了字时点到
 * 别处不关，空着就关。写的过程中这条消息的摘录变多、放不下了，框留着并说明（用户已经动手，
 * 不说就以为加上了），腾出地方还能接着加。
 */
function AnnotationPopover({ state, pending }: { state: TextSelectionState; pending: PendingSelection }) {
  const { note, setNote, canQuote, room, submit, cancel, leave } = state;

  useEffect(() => {
    if (!pending.range) return;
    CSS.highlights.set(PENDING_HIGHLIGHT, new Highlight(pending.range));
    return () => {
      CSS.highlights.delete(PENDING_HIGHLIGHT);
    };
  }, [pending]);

  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (details.reason === "escape-key") cancel();
        else if (!note.trim()) leave();
      }}
    >
      <PopoverContent
        anchor={pending.anchor}
        side="top"
        align="start"
        sideOffset={8}
        finalFocus={false}
        className="w-96 gap-2.5 rounded-2xl p-3"
        data-slot="quote-annotation"
      >
        <div className="text-muted-foreground line-clamp-2 border-l-2 pl-2.5 text-xs leading-relaxed">{quoteHeadline(pending.quote.text)}</div>
        <div className="flex items-end gap-2">
          <QuoteNoteField
            value={note}
            onChange={setNote}
            onDone={submit}
            label="写批注"
            placeholder="写批注（可留空）"
            rows={1}
            className="max-h-32 min-h-8 flex-1 bg-transparent py-1.5 text-sm"
          />
          {/* 图标用回车符（与回车提交一致）、浅色样式：深色圆形上箭头只代表输入框的「发给 Agent」，这里只是放进输入框。 */}
          <TooltipIconButton tooltip="添加到输入框（↵）" aria-label="添加到输入框" variant="secondary" className="size-8 shrink-0" onClick={submit}>
            <CornerDownLeftIcon />
          </TooltipIconButton>
        </div>
        {!canQuote && room !== null && (
          <p role="status" className="text-muted-foreground text-xs">
            这条消息的摘录最多 {QUOTE_TOTAL_MAX.toLocaleString("en-US")} 字，还能加 {room.toLocaleString("en-US")} 字
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
