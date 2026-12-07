import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  unstable_useThreadMessageIds,
  useAui,
  useAuiState,
  useThreadViewport,
  type ThreadMessage,
} from "@assistant-ui/react";
import { Fragment, memo, useCallback, useMemo, useRef, type FC } from "react";
import type { AssistantPerformanceProbe } from "@/lib/assistant/assistant-performance-probe";
import { rememberMessageHeight, rememberedMessageHeight } from "@/lib/assistant/turn/message-height-cache";
import { estimateMessageHeight } from "@/lib/assistant/turn/message-height-estimate";
import { queueBarMessageIdsKey } from "@/lib/assistant/composer/action-policy";
import { VirtualizedThreadMessageRow, type MessageComponents } from "@/components/conversation/thread/virtualized-thread-message-row";
import { ForkBoundary } from "@/components/conversation/thread/fork-boundary";
import { FORK_HISTORY_KEY, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";
import { useThreadHistoryPaging } from "@/components/conversation/thread/use-thread-history-paging";
import { measureRenderedElement } from "@/lib/virtual/measure-rendered-element";

type VirtualizedThreadMessagesProps = {
  /** 行高缓存按 Session 分桶。 */
  sessionId: number;
  components: MessageComponents;
  performanceProbe?: AssistantPerformanceProbe | null;
};

/**
 * 按消息 id 定位的对话虚拟列表；不负责消息内容状态维护。
 * 排队消息不在消息流里（由输入框上方的排队条渲染），这里滤掉；插话照常留在消息流。
 * 运行中始终保留正在输出的回复挂载，避免流式增长时被移出可见区后丢失测量。
 *
 * 屏幕外消息只由这里跳过，消息根节点不能再叠加 `content-visibility`：视口外但在 overscan 内的行会被
 * 浏览器按占位高度布局，虚拟列表量到假高度，行接近视口时再按真实高度修正一次 scrollTop，卸载后
 * 重新挂载又回到占位高度，于是每经过一次修正一次。行高的初始值依次取本 Session 记下的实测值
 * （`message-height-cache`）与按内容的估计（`estimateMessageHeight`），实测值以 TanStack 测量为准。
 *
 * 列表只含已加载的一段历史；往上翻页与插入后保持视口见 `useThreadHistoryPaging`。
 *
 * 分叉出的会话在复制来的历史（消息的 `inherited`，总在最前）之后插一行分隔（`ForkBoundary`），整段继承历史在这里收起，
 * 默认收起：行的身份是 `FORK_BOUNDARY_ROW`，与消息 id 同列，虚拟列表与翻页都按行 id 工作。
 */
export const VirtualizedThreadMessages: FC<VirtualizedThreadMessagesProps> = memo(function VirtualizedThreadMessages({
  sessionId,
  components,
  performanceProbe = null,
}) {
  const aui = useAui();
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollElement = useThreadViewport((state) => state.element.viewport);
  const threadMessageIds = unstable_useThreadMessageIds();
  // 排队的消息画在输入框上方的排队条里（含正在提交的排队发送），插话照常留在消息流。
  const queuedIdsKey = useAuiState((state) => queueBarMessageIdsKey(state.thread.messages));
  // The external-store runtime creates a trailing optimistic assistant while sending/queuing.
  // Only canonical backend replies own execution UI; sending feedback belongs to the user row.
  const optimisticId = useAuiState((state) => {
    const last = state.thread.messages.at(-1);
    return last?.metadata.isOptimistic ? last.id : null;
  });
  const visibleIds = useMemo(() => {
    if (!queuedIdsKey && !optimisticId) return threadMessageIds;
    const queued = new Set(queuedIdsKey.split("|"));
    return threadMessageIds.filter((id) => id !== optimisticId && !queued.has(id));
  }, [queuedIdsKey, optimisticId, threadMessageIds]);
  const forked = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.lineage.fork !== undefined);
  const inheritedIdsKey = useAuiState((state) => forked
    ? state.thread.messages.filter((message) => message.metadata.custom?.inherited === true).map((message) => message.id).join("|")
    : "");
  const [historyOpen, setHistoryOpen] = useDisclosure(sessionId, FORK_HISTORY_KEY, false);
  const messageIds = useMemo(() => {
    if (!inheritedIdsKey) return visibleIds;
    const inherited = new Set(inheritedIdsKey.split("|"));
    return [...(historyOpen ? visibleIds.filter((id) => inherited.has(id)) : []), FORK_BOUNDARY_ROW, ...visibleIds.filter((id) => !inherited.has(id))];
  }, [visibleIds, inheritedIdsKey, historyOpen]);
  // 当前回复（frame store 只把运行中状态挂在 `activity.turn` 那一回合的回复上；运行时发送时补的乐观回复不算）；
  // 返回 id 字符串，流式 token 不让列表重渲染。不按位置猜：末尾可能是还没并入的插话与正在提交的消息。
  const activeReplyId = useAuiState((state) => state.thread.messages
    .findLast((message) => message.status?.type === "running" && !message.metadata.isOptimistic)?.id ?? null);
  const activeIndexes = useMemo(() => {
    const index = activeReplyId === null ? -1 : messageIds.indexOf(activeReplyId);
    return index >= 0 ? [index] : [];
  }, [activeReplyId, messageIds]);
  // TanStack 把 key 函数身份作为布局缓存依赖；滚动重渲染不能让所有未测行重新估高。
  const getItemKey = useCallback((index: number) => messageIds[index] ?? index, [messageIds]);
  const virtualizer = useVirtualizer({
    count: messageIds.length,
    // 不能读祖先 ref：Viewport 的组合 ref 在运行状态切换时换身份，React 先置 null 再重绑，而子组件的
    // layout effect 跑在重绑之前。读到 null 虚拟列表会拆掉滚动监听，下次渲染再按旧 offset 滚回去，顶掉
    // 浏览器的滚动锚定，过程自动收起时正在读的段落因此一帧跳走。这里取渲染时的元素，不受提交过程影响。
    getScrollElement: () => scrollElement,
    // 只在算布局时读一次消息，不订阅：订阅会让流式输出的每个 token 都重算整个列表。
    estimateSize: (index) => {
      const messageId = messageIds[index];
      if (messageId === FORK_BOUNDARY_ROW) return FORK_BOUNDARY_HEIGHT;
      const width = containerRef.current?.clientWidth || null;
      const message = messagesById(aui.thread().getState().messages).get(messageId ?? "");
      return (messageId === undefined ? undefined : rememberedMessageHeight(sessionId, width, messageId, message))
        ?? estimateMessageHeight(message, sessionId, width);
    },
    // 浏览器铺满时对话区被隐藏：隐藏期间的读数既不进虚拟列表缓存，也不进按列宽分桶的行高记忆
    // （列宽读成 0 会把整桶换掉）。
    measureElement: (element, entry, instance) => measureRenderedElement(element, entry, instance, (size) => {
      const messageId = messageIds[instance.indexFromElement(element)];
      if (messageId !== undefined && messageId !== FORK_BOUNDARY_ROW) rememberMessageHeight(sessionId, element.clientWidth, messageId, size, messagesById(aui.thread().getState().messages).get(messageId));
    }),
    getItemKey,
    // 按行数算、行是整条消息（一轮回复常有几屏高）：两侧各留 2 行就够滚到时已挂好、已量过。原先的 8 行让
    // 十来轮的会话一打开就全部挂载、解析全部 Markdown，打开会话的耗时随会话长短而不是随视口增长。
    overscan: 2,
    rangeExtractor: (range) => Array.from(new Set([
      ...defaultRangeExtractor(range),
      ...activeIndexes,
    ])).sort((left, right) => left - right),
  });
  useThreadHistoryPaging({ virtualizer, messageIds, scrollElement });
  const virtualItems = virtualizer.getVirtualItems();
  const firstItem = virtualItems[0];
  const lastItem = virtualItems.at(-1);
  const measureElement = useCallback(
    (element: HTMLDivElement | null) => virtualizer.measureElement(element),
    [virtualizer],
  );

  return (
    <div
      ref={containerRef}
      className="empty:hidden"
      style={{
        paddingTop: firstItem?.start ?? 0,
        paddingBottom: Math.max(0, virtualizer.getTotalSize() - (lastItem?.end ?? 0)),
      }}
    >
      {virtualItems.map((item, position) => {
        const messageId = messageIds[item.index];
        if (!messageId) return null;
        // 活动尾行可以与可见历史不相邻；首尾 padding 之外也必须保留虚拟坐标中的间隙。
        const gap = position === 0 ? 0 : Math.max(0, item.start - virtualItems[position - 1].end);
        return (
          <Fragment key={messageId}>
            {gap > 0 && <div aria-hidden="true" data-slot="virtual-message-gap" style={{ height: gap }} />}
            {messageId === FORK_BOUNDARY_ROW ? (
              <div data-index={item.index} ref={measureElement} className="w-full pb-6">
                <ForkBoundary open={historyOpen} onToggle={() => setHistoryOpen(!historyOpen)} />
              </div>
            ) : <VirtualizedThreadMessageRow
              index={item.index}
              messageId={messageId}
              components={components}
              measureElement={measureElement}
              performanceProbe={performanceProbe}
            />}
          </Fragment>
        );
      })}
    </div>
  );
});

/** 分叉切点那一行的身份：消息 id 都是后端编号或 `assistant-turn-N`，不会撞上。 */
const FORK_BOUNDARY_ROW = "fork-boundary";
const FORK_BOUNDARY_HEIGHT = 40;

// virtualizer 每次重算布局都会对全部未测量的行取估计，按 id 线性查找会随消息数平方增长。
// 消息数组随每次更新换新引用，按引用建一次索引。
const messageIndexes = new WeakMap<readonly ThreadMessage[], Map<string, ThreadMessage>>();

function messagesById(messages: readonly ThreadMessage[]): Map<string, ThreadMessage> {
  let index = messageIndexes.get(messages);
  if (!index) {
    index = new Map(messages.map((message) => [message.id, message]));
    messageIndexes.set(messages, index);
  }
  return index;
}
