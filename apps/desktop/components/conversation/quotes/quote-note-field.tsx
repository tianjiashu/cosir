import { useRef, type KeyboardEvent } from "react";

import { isImeComposing } from "@/lib/keyboard/ime";
import { cn } from "@/lib/utils";

/**
 * 写批注的输入框：选中文字点「摘录」后的批注框，与点开摘录条的对话框共用。回车是「写完了」（`onDone`），Shift+回车换行；
 * 输入法选词的回车不算。随内容长高，超出后滚动，高度与外观由 `className` 给。
 */
export function QuoteNoteField({ value, onChange, onDone, label, placeholder, rows, autoFocus, disabled, className }: {
  value: string;
  onChange: (value: string) => void;
  onDone: () => void;
  label: string;
  placeholder: string;
  rows: number;
  autoFocus?: boolean;
  disabled?: boolean;
  className: string;
}) {
  const composing = useRef(false);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || isImeComposing(event, composing.current)) return;
    event.preventDefault();
    onDone();
  };
  return (
    <textarea
      aria-label={label}
      rows={rows}
      autoFocus={autoFocus}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      className={cn("placeholder:text-muted-foreground field-sizing-content resize-none outline-none", className)}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
    />
  );
}
