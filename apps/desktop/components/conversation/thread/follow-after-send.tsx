import { useAui, useAuiState, useThreadViewport, type AssistantState, type ThreadMessage } from "@assistant-ui/react";
import { useEffect, useRef, type FC } from "react";

import { messageDelivery } from "@/lib/assistant/composer/action-policy";
import { frontendLog } from "@/lib/logging/frontend-log";

/**
 * 发送后跟随：你发出一条进入对话流的消息（普通发送、插话、点回复下方的建议按钮）后，视口跟着底部走，消息留在
 * 输入框上方、回复往上长；你这条消息的顶边碰到视口顶部（顶部渐隐带之下）就停，回复开头留在眼前，之后的内容往下长，
 * 由「回到底部」提示。排队（⌘回车）的消息画在输入框正上方的排队条里，本来就看得见，不跟随。
 *
 * 只在两种情况下停：到了上面说的位置；你自己滚动或操作对话内容（滚轮、触摸、按下指针、翻页与方向键，输入框所在的
 * 页脚除外——点输入框、在里面打字不是要看别处）。运行结束不算：结束那一刻回复末尾还会长出脚注与操作行，此时停下
 * 就差这一截到不了底；之后没有新内容也就没有滚动，跟着不妨事。没有发送就不跟随：打开会话落底与「回到底部」归
 * assistant-ui 的视口（见 Thread），这里只管发送之后这一段，视口上的跟随只有这一个主人。
 */
export const FollowAfterSend: FC<{ sessionId: number }> = ({ sessionId }) => {
  const aui = useAui();
  const viewport = useThreadViewport((state) => state.element.viewport);
  const sentId = useAuiState(SendFollowScroller.sentMessageId);
  const scroller = useRef<SendFollowScroller | null>(null);
  // 挂载时已在的发送不算这一次的发送：只认挂载之后出现的新消息。
  const seenSentId = useRef(sentId);

  useEffect(() => {
    if (!viewport) return;
    const instance = new SendFollowScroller(viewport, sessionId, () => SendFollowScroller.anchorMessageId(aui.thread().getState().messages));
    scroller.current = instance;
    return () => {
      instance.dispose();
      scroller.current = null;
    };
  }, [aui, sessionId, viewport]);

  useEffect(() => {
    const previous = seenSentId.current;
    seenSentId.current = sentId;
    if (sentId !== null && sentId !== previous) scroller.current?.engage(sentId);
  }, [sentId]);

  return null;
};

type ReleaseReason = "capped" | "user_scroll";

/** 停下时消息顶边离视口顶的距离：与顶部渐隐带（`scroll-fade-top`，h-6）同高，消息正好露在渐隐之下。 */
const CAP_MARGIN_PX = 24;
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]);
const FOOTER_SELECTOR = '[data-slot="thread-footer"]';

/**
 * 一个对话视口上的发送后跟随状态。`engage` 开始跟随，之后每次内容或视口尺寸变化都在下一帧决定滚到哪：
 * 锚点消息（对话流里最新一条用户消息）还能再往上走就贴底，否则停在锚点顶边并结束跟随。
 *
 * 锚点按消息 id 找消息根节点（assistant-ui 的 `MessagePrimitive.Root` 自带 `data-message-id`），不按「最后一个渲染出来的
 * 用户行」猜：翻看历史时发送，新消息那一行在跳到底之前还没渲染，猜到的会是视野里的旧消息。锚点还没出现时只贴底、不判定停下。
 */
class SendFollowScroller {
  private following = false;
  private frame: number | null = null;
  private readonly resizeObserver = new ResizeObserver(() => this.schedule());

  constructor(
    private readonly viewport: HTMLElement,
    private readonly sessionId: number,
    private readonly anchorId: () => string | null,
  ) {
    viewport.addEventListener("wheel", this.onPointerIntent, { passive: true });
    viewport.addEventListener("touchstart", this.onPointerIntent, { passive: true });
    viewport.addEventListener("pointerdown", this.onPointerIntent);
    viewport.addEventListener("keydown", this.onKeyIntent);
  }

  /** 刚发出、还在提交中的那条进入对话流的消息（乐观消息带 `pending`；排队的 `next_run` 不进对话流）。 */
  static sentMessageId(state: AssistantState): string | null {
    return state.thread.messages.findLast((message) => message.role === "user"
      && message.metadata.custom?.pending === true
      && messageDelivery(message.metadata.custom) !== "next_run")?.id ?? null;
  }

  /** 对话流里最新一条用户消息：提交中的乐观消息被后端消息替换后 id 会变，所以每帧现取，不记发送时的 id。 */
  static anchorMessageId(messages: readonly ThreadMessage[]): string | null {
    return messages.findLast((message) => message.role === "user" && messageDelivery(message.metadata.custom) !== "next_run")?.id ?? null;
  }

  engage(messageId: string): void {
    this.following = true;
    this.resizeObserver.observe(this.viewport);
    for (const child of this.viewport.children) this.resizeObserver.observe(child);
    void frontendLog("INFO", "thread_follow_engaged", "发送后开始跟随底部", { data: { sessionId: this.sessionId, messageId } });
    // 先即时到底：翻看历史时发送，新消息所在的行要等滚到底附近才会被虚拟列表渲染出来。
    this.viewport.scrollTop = this.viewport.scrollHeight;
    this.schedule();
  }

  release(reason: ReleaseReason): void {
    if (!this.following) return;
    this.stop();
    void frontendLog("INFO", "thread_follow_released", "发送后跟随结束", { data: { sessionId: this.sessionId, reason } });
  }

  dispose(): void {
    this.stop();
    this.viewport.removeEventListener("wheel", this.onPointerIntent);
    this.viewport.removeEventListener("touchstart", this.onPointerIntent);
    this.viewport.removeEventListener("pointerdown", this.onPointerIntent);
    this.viewport.removeEventListener("keydown", this.onKeyIntent);
  }

  private stop(): void {
    this.following = false;
    this.resizeObserver.disconnect();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private schedule(): void {
    if (this.following && this.frame === null) this.frame = requestAnimationFrame(() => this.step());
  }

  private step(): void {
    this.frame = null;
    const { viewport } = this;
    const bottom = viewport.scrollHeight - viewport.clientHeight;
    const anchor = this.anchorRow();
    if (!anchor) {
      viewport.scrollTop = bottom;
      return;
    }
    const cap = Math.max(0, anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop - CAP_MARGIN_PX);
    if (bottom < cap) {
      viewport.scrollTop = bottom;
      return;
    }
    viewport.scrollTop = cap;
    this.release("capped");
  }

  private anchorRow(): Element | null {
    const id = this.anchorId();
    return id === null ? null : this.viewport.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
  }

  private readonly onPointerIntent = (event: Event): void => {
    if (this.following && !SendFollowScroller.inFooter(event.target)) this.release("user_scroll");
  };

  private readonly onKeyIntent = (event: KeyboardEvent): void => {
    if (!this.following || !SCROLL_KEYS.has(event.key) || SendFollowScroller.inFooter(event.target)) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"))) return;
    this.release("user_scroll");
  };

  private static inFooter(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest(FOOTER_SELECTOR) !== null;
  }
}
