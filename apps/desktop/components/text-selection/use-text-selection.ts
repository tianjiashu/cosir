import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import type { QuoteCapsule } from "@/lib/assistant/capsules";
import { frontendLog } from "@/lib/logging/frontend-log";
import { activeSelection } from "@/lib/text-selection/active-selection";

/** 浮条锚点：选区第一行的矩形（浮条放在它上方），随滚动现算（floating-ui 的虚拟元素）。 */
export type SelectionAnchor = { getBoundingClientRect: () => DOMRect; contextElement?: Element };

/**
 * 一次已确定的选区：能换成的摘录与浮条锚点。
 * `text` 是选中的原样文字，浮条的「复制」只写它（摘录 `quote.text` 已按出处重组成 Markdown、可能包了围栏，不是
 * 用户选中的样子）。`clear` 由来源给出：摘录加进输入框后清掉页面上的选区（DOM 选区与终端自己的选区清法不同）。
 */
export type PendingSelection = { quote: QuoteCapsule; text: string; anchor: SelectionAnchor; clear: () => void };

/**
 * 这次松开是否确定选区：只认主键（左键）松开与键盘。右键松开不算——右键是打开菜单，macOS 上右键还会先选中
 * 光标下的词，不能因此弹出摘录浮条。所有选区来源（DOM、源码编辑器、终端）共用这一条。
 */
export function settlesSelection(event: SettleEvent): boolean {
  return !("button" in event) || event.button === 0;
}

/** 松开鼠标或键盘的事件（DOM 或 React 的都行）：鼠标带 `button`，键盘没有。 */
export type SettleEvent = { type: string; button?: number };

/** 选区所在界面：摘录要求输入框属于哪个工作区（`FileScope.composerWorkspaceId`，不绑工作区为 null），以及日志里的来源。 */
export type TextSelectionOrigin = { workspaceId: number | null; source: "conversation" | "file" | "terminal" };

export type TextSelectionState = {
  pending: PendingSelection | null;
  origin: TextSelectionOrigin;
  /** 此刻不能添加到对话的原因，能加为 null；浮条、⌘L 与右键菜单同一个说法。 */
  unavailable: string | null;
  /** 选区来源报告选区确定或消失。 */
  report: (selection: PendingSelection | null) => void;
  /** 把选区作为摘录加进当前会话的输入框；没有选区或此刻不能加时返回 false，由入口说明。 */
  addToConversation: () => boolean;
  close: () => void;
};

/**
 * 一个界面的「选中 → 对话」状态：选区来源（DOM、编辑器或终端）报告选区，浮条、⌘L、阅读工具栏与右键菜单都经
 * `addToConversation` 加进输入框——只有这一个动作，不在入口各写一份。批注在输入框的摘录条上补（`QuoteBar`）。
 *
 * 全应用同一时刻只有一个来源的选区有效（`activeSelection`）：报告新选区即认领，别的来源认领时放弃自己的选区。
 */
export function useTextSelection({ workspaceId, source }: TextSelectionOrigin): TextSelectionState {
  const bridge = useAddToConversation();
  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [owner] = useState(() => Symbol("text-selection"));
  // 没有提供方（不在应用布局里）与没有前台会话是同一回事。
  const unavailable = bridge ? bridge.unavailableReason(workspaceId) : "先打开一个会话";
  const latest = useRef({ pending, bridge, unavailable });
  latest.current = { pending, bridge, unavailable };

  const close = useCallback(() => {
    latest.current.pending = null;
    setPending(null);
    activeSelection.release(owner);
  }, [owner]);
  const addToConversation = useCallback(() => {
    const { pending: selection, bridge: conversation, unavailable: reason } = latest.current;
    if (!selection || !conversation || reason !== null) return false;
    // 先清页面选区再添加：添加会把光标放进输入框，反过来清的就是输入框的光标。
    selection.clear();
    close();
    void conversation.add(workspaceId, [selection.quote]);
    void frontendLog("INFO", "selection_quote_added", "摘录已加入输入框", {
      data: { source, length: selection.quote.text.length, path: selection.quote.path, quoteSource: selection.quote.source },
    });
    return true;
  }, [close, workspaceId, source]);
  const report = useCallback((selection: PendingSelection | null) => {
    // 认领时 `latest` 还没有这个选区（下一次渲染才有），先写进去，右键菜单紧接着添加也读得到。
    latest.current.pending = selection;
    if (selection) activeSelection.claim(owner, { addToConversation, unavailableReason: () => latest.current.unavailable });
    else activeSelection.release(owner);
    setPending(selection);
  }, [owner, addToConversation]);

  useEffect(() => {
    const unsubscribe = activeSelection.subscribe((next) => {
      if (next !== owner) setPending(null);
    });
    return () => {
      unsubscribe();
      activeSelection.release(owner);
    };
  }, [owner]);

  return useMemo(
    () => ({ pending, origin: { workspaceId, source }, unavailable, report, addToConversation, close }),
    [pending, workspaceId, source, unavailable, report, addToConversation, close],
  );
}

/** 文件阅读器里的选区状态，交给工具栏的「添加到对话」与 Cmd+L（有选区加摘录，没有就加整个文件）。 */
export const TextSelectionContext = createContext<TextSelectionState | null>(null);
export const useTextSelectionContext = () => useContext(TextSelectionContext);

/**
 * DOM 选区来源：`host` 里的选区在松开左键或键盘时确定（拖选过程中不报，浮条不闪；右键不算，见
 * `settlesSelection`），折叠即消失；`resolve` 把选区换成摘录，换不出（选到界面文字、跨了不该跨的边界）就当没有选区。
 *
 * 选中的行内代码同时打上 `data-selected`：浏览器不给行内元素的内边距上选区色，代码块两侧会留灰边，
 * 由样式按这个标记整块上色（`globals.css` 的 `--selection`）。
 */
export function useDomSelectionSource(
  host: HTMLElement | null,
  state: TextSelectionState,
  resolve: (range: Range) => QuoteCapsule | null,
) {
  const latest = useRef({ resolve, report: state.report });
  latest.current = { resolve, report: state.report };
  useEffect(() => {
    if (!host) return;
    const current = () => {
      const selection = window.getSelection();
      const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      return range && !range.collapsed && host.contains(range.commonAncestorContainer) ? range : null;
    };
    const settle = (event: MouseEvent | KeyboardEvent) => {
      if (!settlesSelection(event)) return;
      if (event.target instanceof Node && !host.contains(event.target)) return;
      const range = current();
      const quote = range && latest.current.resolve(range);
      // 原样文字取浏览器对选区的纯文本（与 Cmd+C 一致，块之间有换行）；`Range.toString` 只拼文本节点，段落会粘在一起。
      latest.current.report(range && quote
        ? { quote, text: window.getSelection()?.toString() ?? "", anchor: rangeAnchor(range.cloneRange(), host), clear: clearDomSelection }
        : null);
    };
    let frame = 0;
    const change = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => markInlineCode(host, current()));
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) latest.current.report(null);
    };
    document.addEventListener("mouseup", settle);
    document.addEventListener("keyup", settle);
    document.addEventListener("selectionchange", change);
    return () => {
      cancelAnimationFrame(frame);
      markInlineCode(host, null);
      document.removeEventListener("mouseup", settle);
      document.removeEventListener("keyup", settle);
      document.removeEventListener("selectionchange", change);
    };
  }, [host]);
}

/** 页面上的 DOM 选区（对话、文件阅读器的渲染视图与 PDF；源码编辑器的选区也随之清掉高亮）。 */
export function clearDomSelection(): void {
  window.getSelection()?.removeAllRanges();
}

function rangeAnchor(range: Range, host: HTMLElement): SelectionAnchor {
  return {
    getBoundingClientRect: () => {
      // 第一个有面积的矩形：选区从行首、元素边界起时，最前面常有一个零宽矩形（空文本节点、上一行末尾），
      // 弹层会把它当成锚点已不可见而隐藏自己。
      const first = [...range.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);
      return first ?? range.getBoundingClientRect();
    },
    contextElement: host,
  };
}

function markInlineCode(host: HTMLElement, range: Range | null) {
  for (const code of host.querySelectorAll<HTMLElement>('[data-streamdown="inline-code"]')) {
    code.toggleAttribute("data-selected", !!range && range.intersectsNode(code));
  }
}
