import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { QUOTE_TEXT_MAX, quoteLength } from "@/electron/shared/quote-limits";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import type { QuoteCapsule } from "@/lib/assistant/capsules";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { activeSelection } from "@/lib/text-selection/active-selection";
import { copySelection } from "@/lib/text-selection/copy-selection";
import { selectedProseRange, selectsImage } from "@/lib/text-selection/selection-excerpt";

/** 浮条锚点：选区第一行的矩形（浮条放在它上方），随滚动现算（floating-ui 的虚拟元素）。 */
export type SelectionAnchor = { getBoundingClientRect: () => DOMRect; contextElement?: Element };

/**
 * 一次已确定的选区：它换成的摘录、浮条锚点，以及里面有没有正文图片。
 * `copy` 复制选中的原样内容，由来源给出：DOM 选区走浏览器的复制，编辑器与终端的选区浏览器够不到，写它们自己的文字（都不是
 * 摘录 `quote.text`，那是 Markdown、可能包了围栏）。`range` 只在 DOM 选区时有，批注框打开期间用它画替身高亮。`clear` 由来源给出：摘录后清掉页面上的选区
 * （DOM 选区与终端自己的选区清法不同）。
 */
export type PendingSelection = {
  quote: QuoteCapsule;
  hasImage: boolean;
  copy: () => void;
  anchor: SelectionAnchor;
  range: Range | null;
  clear: () => void;
};

/**
 * 这次松开是否确定选区：只认主键（左键）松开与键盘。右键松开不算——右键是打开菜单，macOS 上右键还会先选中
 * 光标下的词，不能因此弹出摘录浮条。所有选区来源（DOM、源码编辑器、终端）共用这一条。
 */
export function settlesSelection(event: SettleEvent): boolean {
  return !("button" in event) || event.button === 0;
}

/** 松开鼠标或键盘的事件（DOM 或 React 的都行）：鼠标带 `button`，键盘没有。 */
export type SettleEvent = { type: string; button?: number };

/**
 * 编辑器与终端的容器上确定选区的时机：从这里开始的拖选在哪里松开都算（拖出容器再松开很常见，只听容器上的松开会漏掉，
 * 选区亮着却没有浮条），以及容器里的按键松开。
 */
export function settleHandlers(settle: (event: SettleEvent) => void) {
  return {
    onMouseDownCapture: () => document.addEventListener("mouseup", settle, { once: true }),
    onKeyUp: settle,
  };
}

/** 选区所在界面：摘录要求输入框属于哪个工作区（`FileScope.composerWorkspaceId`，不绑工作区为 null），以及日志里的来源。 */
export type TextSelectionOrigin = { workspaceId: number | null; source: "conversation" | "file" | "terminal" };

/**
 * 现读一次来源此刻的选区：没有选中任何东西为 undefined；选中了但换不成摘录（空行、只有图片、跨了不该跨的边界）为 null。
 */
export type SelectionReader = () => PendingSelection | null | undefined;

export type TextSelectionState = {
  pending: PendingSelection | null;
  origin: TextSelectionOrigin;
  /** 批注框开着；期间选区归批注框，来源的报告与别的来源的认领都不动它。 */
  annotating: boolean;
  /** 写到一半的批注。 */
  note: string;
  setNote: (note: string) => void;
  /** 能不能摘录当前选区：浮条与右键菜单有没有「摘录」、⌘L 接不接，都只看它。 */
  canQuote: boolean;
  /** 这条消息还放得下多少字的摘录；没有能收的输入框时为 null。批注写到一半放不下时，批注框据此说明。 */
  room: number | null;
  /** 选区来源报告选区确定或消失；批注框开着时不动它。 */
  report: (selection: PendingSelection | null) => void;
  /** 选区来源交出「现读」的办法，返回收回。 */
  bindReader: (reader: SelectionReader) => () => void;
  /**
   * 现读来源的选区并报告，返回此刻有没有选中东西。给不经过「松开鼠标」的入口：终端右键菜单、阅读器的 ⌘L（选区还亮着但
   * 浮条已经关了）。
   */
  capture: () => boolean;
  /** 现读来源的选区，看能不能摘录，不报告。 */
  canQuoteNow: () => boolean;
  /** 打开批注框；没有选区、摘录不了或已经开着时返回 false。 */
  startAnnotation: () => boolean;
  /** 连同批注加进当前会话输入框的摘录条；放不下时框留着。 */
  submit: () => void;
  /** 放弃这次批注，焦点还给打开之前的地方。 */
  cancel: () => void;
  /** 来源要走了（关掉阅读器、收起面板、切换终端）：写了字的批注直接加进输入框，不丢；没写字就放弃。 */
  leave: () => void;
};

/**
 * 一个界面的「选中 → 摘录」状态：选区来源（DOM、编辑器或终端）报告选区，浮条、⌘L、阅读器与右键菜单都经
 * `startAnnotation` 打开同一个批注框、经 `submit` 加进输入框，不在入口各写一份。
 *
 * 能不能摘录只在这里判一次：有能收的输入框、选中的内容里没有图片（摘录只装文字，图片会悄悄丢掉，它有自己的「作为图片
 * 添加到对话」）、字数放得下（单条与这条消息的合计，见 `quote-limits`）。摘录不了的入口不出现，
 * 不置灰也不解释，各种原因一视同仁：这里只回答能不能，不给出原因。
 *
 * 写了字的批注只有 Esc 会丢：点别处框不关，来源走了就直接加进输入框（`leave`）。例外是切到别的会话——加过去就进错了
 * 会话，只能提示。
 *
 * 全应用同一时刻只有一个来源的选区有效（`activeSelection`）：报告新选区即认领，别的来源认领时放弃自己的选区；批注框里
 * 可能已写了字，不替用户丢掉。
 */
export function useTextSelection({ workspaceId, source }: TextSelectionOrigin): TextSelectionState {
  const bridge = useAddToConversation();
  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const [note, setNoteState] = useState("");
  const [owner] = useState(() => Symbol("text-selection"));
  const reader = useRef<SelectionReader | null>(null);
  /** 打开批注框那一刻的会话与焦点：前者防止加进别的会话，后者在放弃时还回去。 */
  const opened = useRef<{ target: string | null; focus: Element | null }>({ target: null, focus: null });
  // 没有提供方（不在应用布局里）与没有前台会话是同一回事。
  const room = bridge?.canAdd(workspaceId) ? bridge.quoteRoom : null;
  // 选区监听在 effect 里、右键菜单在打开那一刻、来源卸载在清理里，都读最新状态。
  const latest = useRef({ pending, annotating, note, bridge, room });
  latest.current = { pending, annotating, note, bridge, room };
  const canQuote = canQuoteIn(pending, room);

  const close = useCallback(() => {
    latest.current = { ...latest.current, pending: null, annotating: false, note: "" };
    setPending(null);
    setAnnotating(false);
    setNoteState("");
    activeSelection.release(owner);
  }, [owner]);
  const setNote = useCallback((next: string) => {
    latest.current.note = next;
    setNoteState(next);
  }, []);
  const startAnnotation = useCallback(() => {
    const current = latest.current;
    if (current.annotating || !canQuoteIn(current.pending, current.room)) return false;
    opened.current = { target: current.bridge?.target ?? null, focus: document.activeElement };
    current.annotating = true;
    setAnnotating(true);
    return true;
  }, []);
  const submit = useCallback(() => {
    const { pending: selection, bridge: conversation, room: left } = latest.current;
    if (!selection || !conversation || !canQuoteIn(selection, left)) return;
    const text = latest.current.note.trim();
    // 先清页面选区再添加：添加会把光标放进输入框，反过来清的就是输入框的光标。
    selection.clear();
    close();
    void conversation.add(workspaceId, [{ ...selection.quote, ...(text ? { note: text } : {}) }]);
    void frontendLog("INFO", "selection_quote_added", "摘录已加入输入框", {
      data: { source, length: quoteLength(selection.quote.text), withNote: text !== "", path: selection.quote.path, quoteSource: selection.quote.source },
    });
  }, [close, workspaceId, source]);
  const cancel = useCallback(() => {
    const { focus } = opened.current;
    close();
    if (focus instanceof HTMLElement && focus.isConnected) focus.focus();
  }, [close]);
  const leave = useCallback(() => {
    const { annotating: open, note: text, bridge: conversation } = latest.current;
    if (!open || !text.trim()) return close();
    if (conversation?.isCurrentTarget(opened.current.target)) submit();
    // 没加成（切到了别的会话，或这条消息已经放不下）：框随来源一起没了，至少说一声。
    if (!latest.current.annotating) return;
    close();
    notify.info("写了一半的批注没有保存", { description: "选中的内容所在的界面已经关闭" });
  }, [close, submit]);
  const report = useCallback((selection: PendingSelection | null) => {
    if (latest.current.annotating) return;
    // 认领时 `latest` 还没有这个选区（下一次渲染才有），先写进去，右键菜单紧接着打开批注框也读得到。
    latest.current.pending = selection;
    if (selection) activeSelection.claim(owner, { startAnnotation, canQuote: () => !latest.current.annotating && canQuoteIn(selection, latest.current.room) });
    else activeSelection.release(owner);
    setPending(selection);
  }, [owner, startAnnotation]);
  const bindReader = useCallback((next: SelectionReader) => {
    reader.current = next;
    return () => {
      if (reader.current === next) reader.current = null;
    };
  }, []);
  const capture = useCallback(() => {
    const selection = reader.current?.();
    if (selection === undefined) return false;
    report(selection);
    return true;
  }, [report]);
  const canQuoteNow = useCallback(() => !latest.current.annotating && canQuoteIn(reader.current?.() ?? null, latest.current.room), []);

  useEffect(() => {
    const unsubscribe = activeSelection.subscribe((next) => {
      if (next !== owner && !latest.current.annotating) setPending(null);
    });
    return () => {
      unsubscribe();
      leave();
    };
  }, [owner, leave]);

  return useMemo(
    () => ({ pending, origin: { workspaceId, source }, annotating, note, setNote, canQuote, room, report, bindReader, capture, canQuoteNow, startAnnotation, submit, cancel, leave }),
    [pending, workspaceId, source, annotating, note, setNote, canQuote, room, report, bindReader, capture, canQuoteNow, startAnnotation, submit, cancel, leave],
  );
}

/** 能不能摘录；`room` 是这条消息还放得下的字数，没有能收的输入框时为 null。 */
function canQuoteIn(selection: Pick<PendingSelection, "quote" | "hasImage"> | null, room: number | null): boolean {
  if (!selection || selection.hasImage || room === null) return false;
  return quoteLength(selection.quote.text) <= Math.min(QUOTE_TEXT_MAX, room);
}

/** 文件阅读器里的选区状态，交给阅读器的 ⌘L：有选区时摘录，没有选区才添加整个文件。 */
export const TextSelectionContext = createContext<TextSelectionState | null>(null);
export const useTextSelectionContext = () => useContext(TextSelectionContext);

/**
 * DOM 选区来源：`host` 里的选区在松开左键或键盘时确定（从 `host` 里开始的拖选在哪里松开都算；拖选过程中不报，浮条不闪；右键不算，见
 * `settlesSelection`），折叠即消失；`resolve` 把选区换成摘录，换不出（选到界面文字、跨了不该跨的边界）就当没有选区；
 * 里面有没有正文图片也在这里看，各来源不各自判断。
 */
export function useDomSelectionSource(
  host: HTMLElement | null,
  state: TextSelectionState,
  resolve: (range: Range) => QuoteCapsule | null,
) {
  const { report, bindReader } = state;
  const latest = useRef(resolve);
  latest.current = resolve;
  useEffect(() => {
    if (!host) return;
    const selected = () => {
      const selection = window.getSelection();
      return selection && selection.rangeCount > 0 && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    };
    const inHost = (range: Range | null) => (range && host.contains(range.commonAncestorContainer) ? range : null);
    const read: SelectionReader = () => {
      const raw = selected();
      const whole = raw && clipTo(raw, host);
      const range = inHost(whole && selectedProseRange(whole));
      if (!whole || !range) return undefined;
      const quote = latest.current(range);
      return quote && {
        quote,
        hasImage: selectsImage(whole),
        copy: copySelection,
        anchor: rangeAnchor(range.cloneRange(), host),
        range: range.cloneRange(),
        clear: clearDomSelection,
      };
    };
    const within = (target: EventTarget | null) => target instanceof Node && host.contains(target);
    let dragging = false;
    const press = (event: MouseEvent) => { dragging = within(event.target); };
    const release = (event: MouseEvent) => {
      const mine = dragging || within(event.target);
      dragging = false;
      if (mine && settlesSelection(event)) report(read() ?? null);
    };
    // 拖选后焦点在 body 上，接着用 Shift+方向键扩选的按键事件也落在那里。
    const key = (event: KeyboardEvent) => {
      if (event.target === document.body || within(event.target)) report(read() ?? null);
    };
    const change = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) report(null);
    };
    const unbind = bindReader(read);
    document.addEventListener("mousedown", press);
    document.addEventListener("mouseup", release);
    document.addEventListener("keyup", key);
    document.addEventListener("selectionchange", change);
    return () => {
      unbind();
      document.removeEventListener("mousedown", press);
      document.removeEventListener("mouseup", release);
      document.removeEventListener("keyup", key);
      document.removeEventListener("selectionchange", change);
    };
  }, [host, report, bindReader]);
}

/**
 * 在 `host` 里按下、拖到外面才松开的选区，只取 `host` 里的那一段：越出去的是别的界面的文字，不是用户在这里选的。不是从
 * `host` 里开始的选区原样返回，由调用方按位置判断归不归它。
 */
function clipTo(range: Range, host: HTMLElement): Range {
  if (host.contains(range.commonAncestorContainer) || !host.contains(window.getSelection()?.anchorNode ?? null)) return range;
  const clipped = range.cloneRange();
  if (!host.contains(range.startContainer)) clipped.setStart(host, 0);
  if (!host.contains(range.endContainer)) clipped.setEnd(host, host.childNodes.length);
  return clipped;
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
