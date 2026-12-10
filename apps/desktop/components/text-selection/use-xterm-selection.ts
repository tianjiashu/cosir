import { useCallback, useEffect } from "react";

import type { ExcerptOrigin } from "@/lib/text-selection/excerpt-origin";
import { settlesSelection, useTextSelection, type SettleEvent, type TextSelectionState } from "@/components/text-selection/use-text-selection";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";

/** 一个 xterm 选区能交出的东西：交互终端视图与命令输出阅读器的视口各自实现。 */
export type XtermSelectionSource = {
  selectionText(): string;
  selectionRect(): DOMRect | null;
  clearSelection(): void;
};

/**
 * xterm 的选区来源（交互终端、命令输出阅读器共用）：选区归 xterm 自己管（浏览器原生选区够不到），所以照源码编辑器的写法
 * 在松开左键或键盘时读一次 xterm 的选区报告给浮条（锚点按选区起点的单元格换算，`xtermSelectionRect`）。
 * 摘录是出处为终端的纯文本代码块（`plainTextExcerpt`），`conversation` 给出这份输出属于哪个会话（当前会话的终端面板不用给），加入输入框后清掉 xterm 的选区。
 *
 * - 读选区放到下一轮任务里：xterm 在文档上收尾这次拖选（单击清空选区也在它的处理里），比挂在容器上的处理晚。
 * - `resetKey` 变化（切到别的终端会话、收起面板、阅读器关闭）时放弃选区，浮条不留在看不见的地方。
 * - `quoteFromMenu` 给右键菜单的「添加到对话」：macOS 上右键会先选中一个词、右键松开不算确定选区（`settlesSelection`），
 *   所以现读一次再添加（与浮条、⌘L 同一个动作）；返回是否加上了。
 */
export function useXtermSelection(getSource: () => XtermSelectionSource | null | undefined, resetKey: unknown, conversation: Omit<ExcerptOrigin, "source"> = {}): {
  selection: TextSelectionState;
  settle: (event: SettleEvent) => void;
  quoteFromMenu: () => boolean;
} {
  const selection = useTextSelection({ workspaceId: null, source: "terminal" });
  const { report, close, addToConversation } = selection;
  const { session, name } = conversation;
  // resetKey 只用来在变化时放弃选区（cleanup 在它变化与卸载时运行）。
  useEffect(() => close, [resetKey, close]);
  const capture = useCallback(() => {
    const source = getSource();
    const selected = source?.selectionText() ?? "";
    const text = plainTextExcerpt(selected);
    report(source && text ? {
      quote: { kind: "quote", source: "terminal", ...(session ? { session } : {}), ...(session && name ? { name } : {}), text },
      text: selected,
      anchor: { getBoundingClientRect: () => source.selectionRect() ?? new DOMRect() },
      clear: () => source.clearSelection(),
    } : null);
  }, [getSource, report, session, name]);
  const settle = useCallback((event: SettleEvent) => {
    if (!settlesSelection(event)) return;
    window.setTimeout(capture, 0);
  }, [capture]);
  const quoteFromMenu = useCallback(() => {
    capture();
    return addToConversation();
  }, [capture, addToConversation]);
  return { selection, settle, quoteFromMenu };
}
