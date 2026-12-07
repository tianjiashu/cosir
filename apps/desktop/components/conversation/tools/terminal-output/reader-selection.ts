import { useCallback, useEffect, type RefObject } from "react";

import { settlesSelection, useTextSelection, type SettleEvent, type TextSelectionState } from "@/components/text-selection/use-text-selection";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";

import type { TerminalViewportHandle } from "./viewport";

/**
 * 终端阅读器的选区来源：完整输出在 xterm 里，选区归 xterm 自己管（浏览器原生选区够不到），所以照源码编辑器的写法
 * 在松开左键或键盘时读一次 xterm 的选区报告给浮条（`range: null`，锚点按选区起点的单元格换算）。摘录是不带位置的
 * 纯文本代码块（`plainTextExcerpt`），加入输入框后清掉 xterm 的选区。
 *
 * 读选区放到下一轮任务里：xterm 在文档上收尾这次拖选（单击清空选区也在它的处理里），比挂在阅读器上的处理晚。
 * 阅读器关闭时放弃选区，重新打开不带着上一次的浮条。
 */
export function useTerminalReaderSelection(viewport: RefObject<TerminalViewportHandle | null>, open: boolean): {
  selection: TextSelectionState;
  settle: (event: SettleEvent) => void;
} {
  const selection = useTextSelection();
  const { report, close } = selection;
  useEffect(() => {
    if (!open) close();
  }, [open, close]);
  const settle = useCallback((event: SettleEvent) => {
    if (!settlesSelection(event)) return;
    window.setTimeout(() => {
      const handle = viewport.current;
      const text = handle ? plainTextExcerpt(handle.selectionText()) : null;
      report(handle && text ? {
        quote: { kind: "quote", text },
        range: null,
        anchor: { getBoundingClientRect: () => handle.selectionRect() ?? new DOMRect() },
        clear: () => handle.clearSelection(),
      } : null);
    }, 0);
  }, [viewport, report]);
  return { selection, settle };
}
