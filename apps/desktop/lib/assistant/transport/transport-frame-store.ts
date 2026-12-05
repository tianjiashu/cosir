import { ToolCallIndex, type ToolCalls } from "../tools/tool-call-index";
import { approvalCallIds } from "@/lib/assistant/tools/terminal-approval-calls";
import { projectTurn, turnPhaseOf, type TurnLayout } from "../turn/turn-layout";
import type { ThreadMessage } from "@assistant-ui/react";
import { dequal } from "dequal";

import type { AssistantPerformanceProbe } from "@/lib/assistant/assistant-performance-probe";
import {
  isActiveRunStatus,
  isTerminalRunStatus,
  type TransportActivity,
  type TransportHistoryPage,
  type TransportMessage,
  type TransportQueuedMessage,
  type TransportRunStatus,
  type TransportState,
} from "@/lib/assistant/contract";
import {
  getOrCreateTransportCommandId,
  toPendingUserMessage,
  toThreadMessageWithRenderContext,
  type TransportMessageRenderContext,
  type UserAddMessageCommand,
} from "@/lib/assistant/transport-message-converter";
import { parseTransportState, validateTransportUpdate } from "@/lib/assistant/transport/snapshot-validation";

type TransportFrameBase = {
  sessionId: number;
  /** 本 Session 已发布到第几帧（后端工作副本锁内递增）；只用来与历史页的 `revision` 比先后。 */
  revision: number;
  mutations: Array<{
    kind: "set" | "append-text";
    path: Array<string | number>;
    value: unknown;
  }>;
  resyncReason?: string | null;
};

/** full 帧必带 state（`parseTransportFrame` 是唯一入口，在那里强制）；其余帧的 state 可有可无。 */
export type TransportFrameEnvelope =
  | (TransportFrameBase & { kind: "full"; state: TransportState })
  | (TransportFrameBase & { kind: "mutation" | "resync_required"; state?: TransportState });

type TransportMutation = TransportFrameEnvelope["mutations"][number];
/** 缓存的增量连同所在帧的号：页合并时只回放号比页新的。 */
type RevisedMutation = { revision: number; mutation: TransportMutation };

/** 一次往上翻页：`end` 是请求时的 `messageOffset`，`generation` 用来认出期间被完整快照替换的窗口。 */
export type HistoryFetch = { generation: number; end: number };

export type FrameStoreItem =
  | { kind: "canonical"; message: TransportMessage | TransportQueuedMessage; context: TransportMessageRenderContext; turnLayout: TurnLayout | null }
  | { kind: "pending"; command: UserAddMessageCommand };

/**
 * 当前活动的状态跳变。`started`：从非活动进入活动态（这次运行开始）；`settled`：从活动态进入终态
 * （这次运行结束）。挂起仍是活动态，不产生事件；首次构造只记基线，不产生事件。
 */
export type ActivityTransition = {
  kind: "started" | "settled";
  status: TransportRunStatus;
};

type StoreSnapshot = {
  toolCalls: ToolCalls;
  state: TransportState;
  items: readonly FrameStoreItem[];
  isRunning: boolean;
  pendingCommands: readonly UserAddMessageCommand[];
  resyncRequired: boolean;
};

type Listener = () => void;
type ActivityListener = (transition: ActivityTransition) => void;

type ScheduledCommit = {
  cancel: () => void;
};

type PublicationKind = "stream" | "canonical" | "pending";

export type TransportFrameStoreOptions = {
  /** 注入开发期性能探针；生产构建不传入该能力。 */
  performanceProbe?: AssistantPerformanceProbe;
  /** 初始状态所在 full 帧的号：空闲会话之后可能再无帧到达，翻页要拿它和页的号比。 */
  revision?: number;
  /**
   * 一页合并时回放缓存增量后不满足快照契约，被丢弃（之后可以重翻）。合并可能发生在之后某个无关帧的处理里，
   * 不能把异常抛进那一帧、拆掉长订阅，所以交给调用方记录。
   */
  onHistoryPageRejected?: (error: unknown) => void;
};

/**
 * 在投影存储接收 SSE frame 前校验并归一化轻量 envelope。
 * 完整 state 仍由 snapshot validator 负责；这里仅负责 frame 元数据和 mutation 形状，
 * 让格式错误在 Transport 边界暴露，不把无效数据带入投影状态。
 */
export function parseTransportFrame(value: unknown): TransportFrameEnvelope {
  if (typeof value !== "object" || value === null) {
    throw new Error("transport frame must be an object");
  }
  const frame = value as Record<string, unknown>;
  if (!Number.isInteger(frame.sessionId)) throw new Error("transport frame sessionId is invalid");
  if (frame.kind !== "full" && frame.kind !== "mutation" && frame.kind !== "resync_required") {
    throw new Error("transport frame kind is invalid");
  }
  const kind = frame.kind as TransportFrameEnvelope["kind"];
  if (!Array.isArray(frame.mutations)) throw new Error("transport frame mutations are invalid");
  const mutations = frame.mutations.map((value, index) => {
    if (typeof value !== "object" || value === null) {
      throw new Error(`transport frame mutation[${index}] is invalid`);
    }
    const mutation = value as Record<string, unknown>;
    if (mutation.kind !== "set" && mutation.kind !== "append-text") {
      throw new Error(`transport frame mutation[${index}].kind is invalid`);
    }
    if (!Array.isArray(mutation.path) || !mutation.path.every(
      (part) => (typeof part === "string") || (typeof part === "number" && Number.isInteger(part)),
    )) {
      throw new Error(`transport frame mutation[${index}].path is invalid`);
    }
    return {
      kind: mutation.kind as "set" | "append-text",
      path: mutation.path as Array<string | number>,
      value: mutation.value,
    };
  });
  if (kind === "full" && frame.state === undefined) {
    throw new Error("full transport frame must include state");
  }
  if (frame.resyncReason !== undefined && frame.resyncReason !== null && typeof frame.resyncReason !== "string") {
    throw new Error("transport frame resyncReason is invalid");
  }
  if (!Number.isInteger(frame.revision) || (frame.revision as number) < 0) throw new Error("transport frame revision is invalid");
  const base = {
    sessionId: frame.sessionId as number,
    revision: frame.revision as number,
    mutations,
    resyncReason: frame.resyncReason as string | null | undefined,
  };
  if (kind === "full") return { ...base, kind, state: parseTransportState(frame.state) };
  return { ...base, kind, state: frame.state === undefined ? undefined : parseTransportState(frame.state) };
}

/**
 * 为单个 session 持有前端的 Transport frame 投影。
 *
 * mutation 只复制路径上的 state 祖先；发生变化的消息得到新的源对象，未变化的历史消息
 * 保持原对象身份，以便 assistant-ui 的按消息订阅复用转换结果。它只是渲染工作副本，
 * 不建立第二个持久化事实源，也不会向 wire state 添加排序或版本字段。流式消息内容在
 * 下一动画帧统一通知订阅者，结构变化和活动状态变化则立即通知，保证 active row 不会被同一帧内
 * 的多个 token 重复提交。
 *
 * 「这次运行结束」只由这里判定：每次 state 变化后比较 `activity.status`，活动态（运行中 / 挂起）
 * 进入终态时向活动监听者发一次 `settled`。连接断开是另一件事，由 transport hook 处理，这里不感知。
 *
 * 历史窗口：`state.messages` 只含已加载的一段，`messageOffset` 是它前面还没加载的条数。增量路径里的
 * 消息下标是完整历史里的位置，只在 `localize` 这一处换算成本地位置；指向未加载消息的增量丢弃，
 * 那一页加载时后端会给出它当时的内容。页与帧走两条通道，先后只按 `revision` 比：页带读取那一刻
 * 后端已发布到的帧号，号不大于它的增量已含在页里。翻页在途时落在未加载区的增量连同帧号先缓存；页到达时
 * 若帧还没追上页的号，页先暂存，等追上的那一帧到达再合并——之前的增量都已缓存、之后的都直接落在合并后
 * 的窗口上，合并时只回放号比页新的那些。不按「页到了就回放全部缓存」：已含在页里的 `append-text`
 * 会重复。位置只在完整快照处才会变：完整快照替换窗口、作废在途翻页（含暂存的页）。
 */
/**
 * 完整快照与上一份状态的结构共享：内容没变的消息（按 id）与顶层字段沿用旧对象。
 *
 * full 帧（订阅首帧、重连、撤回、背压重同步）里的对象都是刚解析出来的，下游的投影、转换、行高与
 * React 的缓存全按对象身份命中；不共享的话，一次重连就让整列表重新投影、重新渲染。比较一次远比
 * 重建便宜。状态更新一律写时复制（不就地改对象），所以沿用旧对象是安全的。
 */
function shareUnchanged(previous: TransportState, next: TransportState): TransportState {
  const previousMessages = new Map(previous.messages.map((message) => [message.id, message]));
  const messages = next.messages.map((message) => {
    const old = previousMessages.get(message.id);
    return old !== undefined && dequal(old, message) ? old : message;
  });
  const shared: Record<string, unknown> = { ...next, messages };
  const before = previous as unknown as Record<string, unknown>;
  for (const key of Object.keys(shared)) {
    if (key !== "messages" && key in before && dequal(before[key], shared[key])) shared[key] = before[key];
  }
  return shared as TransportState;
}

export class TransportFrameStore {
  private readonly toolIndex = new ToolCallIndex();
  private state: TransportState;
  private items: FrameStoreItem[] = [];
  private canonicalItems: FrameStoreItem[] = [];
  private pendingCommands: readonly UserAddMessageCommand[] = [];
  private readonly queuedItems = new WeakMap<TransportQueuedMessage, FrameStoreItem>();
  private readonly pendingItems = new WeakMap<UserAddMessageCommand, FrameStoreItem>();
  private resyncRequired = false;
  private snapshot: StoreSnapshot;
  private readonly listeners = new Set<Listener>();
  private readonly activityListeners = new Set<ActivityListener>();
  private scheduledCommit: ScheduledCommit | null = null;
  private scheduledFrameTimestamp: number | null = null;
  private readonly performanceProbe: AssistantPerformanceProbe | undefined;
  private historyGeneration = 0;
  private historyFetch: (HistoryFetch & { buffered: RevisedMutation[]; page: TransportHistoryPage | null }) | null = null;
  /** 最近收到的帧号（见 `TransportFrameEnvelope.revision`），与历史页的号比先后。 */
  private receivedRevision = 0;
  private readonly onHistoryPageRejected: ((error: unknown) => void) | undefined;

  public constructor(initialState: TransportState, options: TransportFrameStoreOptions = {}) {
    this.state = initialState;
    this.performanceProbe = options.performanceProbe;
    this.receivedRevision = options.revision ?? 0;
    this.onHistoryPageRejected = options.onHistoryPageRejected;
    this.rebuildAllItems();
    this.snapshot = this.makeSnapshot();
  }

  public subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 订阅当前活动的「开始 / 结束」跳变；监听者在本次 publication 之后同步调用。 */
  public subscribeActivity = (listener: ActivityListener): (() => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  public getSnapshot = (): StoreSnapshot => this.snapshot;

  public applyFrame(frame: TransportFrameEnvelope): void {
    const startedAt = this.performanceProbe?.startTiming() ?? null;
    if (this.resyncRequired && frame.kind !== "full") {
      this.recordFrame(frame, startedAt);
      return;
    }
    if (frame.kind === "resync_required") {
      this.cancelScheduledCommit();
      this.resyncRequired = true;
      this.publish();
      this.recordFrame(frame, startedAt);
      return;
    }
    if (frame.kind === "full") {
      this.resyncRequired = false;
      this.receivedRevision = frame.revision;
      this.replaceState(frame.state);
      this.recordFrame(frame, startedAt);
      return;
    }

    this.receivedRevision = frame.revision;
    const buffered: RevisedMutation[] = [];
    const mutations = frame.mutations.flatMap((mutation) => {
      const local = this.localize(mutation);
      if (local === null && this.historyFetch) buffered.push({ revision: frame.revision, mutation });
      return local === null ? [] : [local];
    });
    if (mutations.length === 0) {
      this.historyFetch?.buffered.push(...buffered);
      this.mergeHeldPage();
      this.recordFrame(frame, startedAt);
      return;
    }
    const previous = this.state;
    let next = previous;
    const contentOnlyIndexes = new Set<number>();
    let structural = false;
    for (const mutation of mutations) {
      if (isMessageContentMutation(mutation, next)) {
        contentOnlyIndexes.add(mutation.path[1] as number);
      } else {
        structural = true;
      }
      next = applyMutation(next, mutation);
    }
    validateTransportUpdate(previous, next, mutations.map((mutation) => mutation.path));
    this.historyFetch?.buffered.push(...buffered);
    this.state = next;
    if (structural) {
      this.rebuildAllItems();
      this.reconcilePending();
      this.publishNow();
      this.emitActivityTransition(previous);
    } else {
      this.refreshMessageItems(contentOnlyIndexes);
      const activeRowOnly = [...contentOnlyIndexes].every((index) => this.isActiveRowIndex(index));
      if (activeRowOnly && contentOnlyIndexes.size > 0) this.publishOnNextAnimationFrame();
      else this.publishNow();
    }
    this.mergeHeldPage();
    this.recordFrame(frame, startedAt);
  }

  /** 开始往上翻一页；已加载到最早或已有在途翻页时返回 null。 */
  public beginHistoryFetch(): HistoryFetch | null {
    if (this.state.messageOffset === 0 || this.historyFetch) return null;
    this.historyFetch = { generation: this.historyGeneration, end: this.state.messageOffset, buffered: [], page: null };
    return { generation: this.historyGeneration, end: this.state.messageOffset };
  }

  /**
   * 收下取到的一页：帧已追上页的号就立即合并，否则暂存到追上的那一帧（见类说明）。窗口已被完整快照
   * 替换、或这一页与已加载部分不衔接时丢弃，返回 false。
   */
  public completeHistoryFetch(fetch: HistoryFetch, page: TransportHistoryPage): boolean {
    const current = this.historyFetch;
    if (!current || current.generation !== fetch.generation || current.generation !== this.historyGeneration) return false;
    if (page.messageOffset + page.messages.length !== this.state.messageOffset) {
      this.historyFetch = null;
      return false;
    }
    current.page = page;
    this.mergeHeldPage();
    return true;
  }

  /** 翻页失败或被放弃：结束在途状态，之后可以重新翻。 */
  public abortHistoryFetch(fetch: HistoryFetch): void {
    if (this.historyFetch?.generation === fetch.generation && this.historyFetch.end === fetch.end) this.historyFetch = null;
  }

  /**
   * 暂存的页在帧追上它的号后插到已加载消息前面，并回放号比页新、落在这一页里的缓存增量。
   *
   * 不经过 `reconcilePending`：页里的用户消息是更早的历史，不是刚并入的乐观命令。
   */
  private mergeHeldPage(): void {
    const current = this.historyFetch;
    const page = current?.page;
    if (!current || !page || this.receivedRevision < page.revision) return;
    this.historyFetch = null;
    let next = { ...this.state, messages: [...page.messages, ...this.state.messages], messageOffset: page.messageOffset };
    for (const { revision, mutation } of current.buffered) {
      if (revision <= page.revision) continue;
      const local = this.localize(mutation, page.messageOffset);
      if (local !== null) next = applyMutation(next, local);
    }
    try {
      parseTransportState(next);
    } catch (error) {
      this.onHistoryPageRejected?.(error);
      return;
    }
    this.cancelScheduledCommit();
    this.state = next;
    this.rebuildAllItems();
    this.publishNow();
  }

  public setPendingCommands(commands: readonly UserAddMessageCommand[]): void {
    this.pendingCommands = [...commands];
    this.composeItems();
    this.publish(null, "pending");
  }

  /** 去掉被拒的那条乐观命令（按引用匹配：提交方拿着的就是放进来的同一个对象）。 */
  public clearPendingCommand(rejected: UserAddMessageCommand): void {
    if (this.pendingCommands.length === 0) return;
    this.pendingCommands = this.pendingCommands.filter((command) => command !== rejected);
    this.composeItems();
    this.publish(null, "pending");
  }

  /**
   * 立即执行已排队的流式提交。
   *
   * 生产代码通常不需要调用它；它用于连接结束前和确定性测试，确保排队的 active row
   * 更新不会在之后再次触发一次渲染通知。
   */
  public flushScheduledPublication(): void {
    if (!this.scheduledCommit) return;
    const frameTimestamp = this.scheduledFrameTimestamp;
    this.cancelScheduledCommit();
    this.publish(frameTimestamp, "stream");
  }

  private replaceState(state: TransportState): void {
    const previous = this.state;
    this.cancelScheduledCommit();
    // 完整快照重新划定窗口：已加载的旧页随之丢弃，在途翻页按代次作废。
    this.historyGeneration += 1;
    this.historyFetch = null;
    this.state = shareUnchanged(previous, state);
    this.rebuildAllItems();
    this.reconcilePending();
    this.publish();
    this.emitActivityTransition(previous);
  }

  /** 把完整历史里的消息位置换成本地位置；指向尚未加载的更早消息时返回 null。 */
  private localize(mutation: TransportMutation, messageOffset = this.state.messageOffset): TransportMutation | null {
    const [head, index, ...rest] = mutation.path;
    if (head !== "messages" || typeof index !== "number") return mutation;
    const local = index - messageOffset;
    return local < 0 ? null : { ...mutation, path: ["messages", local, ...rest] };
  }

  /**
   * 乐观命令的收敛：快照里出现了带同一客户端 id 的用户消息（排队或已并入）就去掉那一条命令。命令被拒由
   * 提交方按 HTTP 结果经 `clearPendingCommand` 收回，不经这里。
   *
   * 按身份对账、不按「新出现了几条」推断：HTTP 响应与推送帧谁先到没有保证，立即发送会让排队消息换身份，
   * 确认删除与并入投影之间也可能有一帧里消息两头都不在——计数在这些地方都会收错命令。客户端 id 由
   * 提交时随请求发出（`getOrCreateTransportCommandId`），后端在三处投影里原样带回。
   */
  private reconcilePending(): void {
    if (this.pendingCommands.length === 0) return;
    const arrived = clientMessageIds(this.state);
    const remaining = this.pendingCommands.filter((command) => !arrived.has(getOrCreateTransportCommandId(command)));
    if (remaining.length === this.pendingCommands.length) return;
    this.pendingCommands = remaining;
    this.composeItems();
  }

  /**
   * 比较前后两份 state 的当前活动：从非活动态进入活动态发 `started`，从活动态落到终态发 `settled`。
   * 前端看不到 Run：重连时一份 full 帧里旧 Run 已结束、新 Run 已开始，在这里只是一段没有中断的活动，
   * 不补发 `settled`（下游只用它记日志与刷新 Session 列表，Session 状态另由 session-status 推送收敛）。
   */
  private emitActivityTransition(previous: TransportState): void {
    const before = previous.activity;
    const after = this.state.activity;
    const transitions: ActivityTransition[] = [];
    const wasActive = before !== null && isActiveRunStatus(before.status);
    const isActive = after !== null && isActiveRunStatus(after.status);
    if (isActive && !wasActive) {
      transitions.push({ kind: "started", status: after.status });
    } else if (wasActive && after !== null && isTerminalRunStatus(after.status)) {
      transitions.push({ kind: "settled", status: after.status });
    }
    for (const transition of transitions) {
      if (transition.kind === "settled") this.performanceProbe?.recordTerminalConvergence();
      for (const listener of this.activityListeners) listener(transition);
    }
  }

  private rebuildAllItems(): void {
    this.toolIndex.replace(this.state.messages);
    const previousById = new Map(
      this.canonicalItems
        .filter((item): item is Extract<FrameStoreItem, { kind: "canonical" }> => item.kind === "canonical")
        .map((item) => [item.message.id, item]),
    );
    this.canonicalItems = this.state.messages.map((message) => {
      const context = this.contextFor(message);
      const previous = previousById.get(message.id);
      if (previous && previous.message === message && sameContext(previous.context, context)) return previous;
      return canonicalItem(message, context, previous?.turnLayout);
    });
    this.composeItems();
  }

  /** 只有消息内容变化（流式 token、工具状态）时就地替换这几条，不重算其余消息。 */
  private refreshMessageItems(indexes: ReadonlySet<number>): void {
    if (indexes.size === 0) return;
    this.canonicalItems = [...this.canonicalItems];
    for (const index of indexes) {
      const current = this.canonicalItems[index];
      const message = this.state.messages[index];
      if (!current || current.kind !== "canonical" || !message) continue;
      this.toolIndex.update(message);
      this.canonicalItems[index] = canonicalItem(message, current.context, current.turnLayout);
    }
    this.composeItems();
  }

  private contextFor(message: TransportMessage): TransportMessageRenderContext {
    const activity = this.state.activity;
    const isLastReply = message.role === "assistant" && message === this.state.messages.at(-1);
    // 只有当前回复（`activity.turn` 那一回合的回复）消费活动（运行中状态、实时用量）；其余消息不挂，
    // 活动元数据变化时不必重建它们。
    return {
      turn: message.turn,
      inherited: message.inherited,
      source: message.source,
      task: message.task,
      outcome: message.outcome,
      activity: isCurrentReply(message, activity) ? activity : null,
      backgroundTasks: isLastReply ? this.state.background.tasks : undefined,
      approvalCallIds: isLastReply ? approvalCallIds(this.state.terminal.approvals) : undefined,
    };
  }

  private composeItems(): void {
    // assistant-ui 按包装对象缓存转换结果；正文帧不应使未变的排队/乐观消息重新转换。
    // WeakMap 随原始不可变对象回收，撤回、确认和替换无需额外维护缓存生命周期。
    const pending = this.pendingCommands.map((command) => {
      let item = this.pendingItems.get(command);
      if (!item) {
        item = { kind: "pending", command };
        this.pendingItems.set(command, item);
      }
      return item;
    });
    const queued = this.state.queuedMessages.map((message) => {
      let item = this.queuedItems.get(message);
      if (!item) {
        item = canonicalItem(message, message.source === null ? QUEUED_CONTEXT : { ...QUEUED_CONTEXT, source: message.source });
        this.queuedItems.set(message, item);
      }
      return item;
    });
    this.items = [...this.canonicalItems, ...queued, ...pending];
  }

  private makeSnapshot(): StoreSnapshot {
    return {
      state: this.state,
      toolCalls: this.toolIndex.snapshot,
      items: this.items,
      isRunning: this.pendingCommands.length > 0 || isActiveRunStatus(this.state.activity?.status),
      pendingCommands: this.pendingCommands,
      resyncRequired: this.resyncRequired,
    };
  }

  private publish(
    frameTimestamp: number | null = null,
    publicationKind: PublicationKind = "canonical",
  ): void {
    const startedAt = this.performanceProbe?.startTiming() ?? null;
    this.snapshot = this.makeSnapshot();
    if (this.performanceProbe) {
      this.performanceProbe.recordPublication({
        durationMs: this.performanceProbe.finishTiming(startedAt),
        itemCount: this.items.length,
        activeMessageId: this.state.messages.at(-1)?.id ?? null,
        publicationKind,
        animationFrameTimestamp: frameTimestamp,
        terminalConvergence: false,
      });
    }
    // 先登记本次 publication 的 active message 与宿主动画帧，再通知 React 订阅者，
    // 避免异步 commit 落到下一次 publication 的测量上下文。
    for (const listener of this.listeners) listener();
  }

  private recordFrame(frame: TransportFrameEnvelope, startedAt: number | null): void {
    if (!this.performanceProbe) return;
    this.performanceProbe.recordFrame({
      kind: frame.kind,
      mutationCount: frame.mutations.length,
      durationMs: this.performanceProbe.finishTiming(startedAt),
    });
  }

  private publishOnNextAnimationFrame(): void {
    if (this.scheduledCommit) return;
    this.scheduledFrameTimestamp = null;
    this.scheduledCommit = scheduleAnimationFrameCommit((frameTimestamp) => {
      this.scheduledCommit = null;
      this.scheduledFrameTimestamp = frameTimestamp ?? null;
      this.publish(this.scheduledFrameTimestamp, "stream");
      this.scheduledFrameTimestamp = null;
    });
  }

  private publishNow(): void {
    this.cancelScheduledCommit();
    this.publish();
  }

  private cancelScheduledCommit(): void {
    this.scheduledCommit?.cancel();
    this.scheduledCommit = null;
    this.scheduledFrameTimestamp = null;
  }

  /** 流式内容只合并到下一动画帧提交给「运行中的当前回复」，其它消息的变化立即提交。 */
  private isActiveRowIndex(index: number): boolean {
    const activity = this.state.activity;
    const message = this.state.messages[index];
    return message !== undefined
      && isCurrentReply(message, activity)
      && isActiveRunStatus(activity?.status);
  }
}

const QUEUED_CONTEXT: TransportMessageRenderContext = {
  turn: null,
  inherited: false,
  source: null,
  outcome: null,
  activity: null,
};

/** 当前回复：当前活动最后一个可见回合（`activity.turn`）的回复。 */
function isCurrentReply(message: TransportMessage, activity: TransportActivity | null): boolean {
  return message.role === "assistant" && activity !== null && activity.turn === message.turn;
}

/** 判断 mutation 是否只改写某条已存在消息的内部内容（不增删消息、不改结局）。路径已是本地位置。 */
function isMessageContentMutation(
  mutation: TransportFrameEnvelope["mutations"][number],
  state: TransportState,
): boolean {
  return mutation.path[0] === "messages"
    && typeof mutation.path[1] === "number"
    && mutation.path[1] < state.messages.length
    && mutation.path.length > 2
    && mutation.path[2] === "parts";
}

/** 快照里已有的客户端 id：已加载的用户消息与排队消息（Agent 消息与历史输入没有）。 */
function clientMessageIds(state: TransportState): Set<string> {
  const ids = new Set<string>();
  for (const message of state.messages) if (message.clientMessageId !== null) ids.add(message.clientMessageId);
  for (const message of state.queuedMessages) if (message.clientMessageId !== null) ids.add(message.clientMessageId);
  return ids;
}

function sameContext(left: TransportMessageRenderContext, right: TransportMessageRenderContext): boolean {
  return left.turn === right.turn
    && left.inherited === right.inherited
    && left.outcome === right.outcome
    && left.activity === right.activity
    && left.backgroundTasks === right.backgroundTasks
    && left.approvalCallIds === right.approvalCallIds;
}

function scheduleAnimationFrameCommit(callback: (frameTimestamp?: number) => void): ScheduledCommit {
  if (typeof requestAnimationFrame === "function") {
    const handle = requestAnimationFrame((frameTimestamp) => callback(frameTimestamp));
    return { cancel: () => cancelAnimationFrame(handle) };
  }
  const handle = setTimeout(() => callback(performance.now()), 16);
  return { cancel: () => clearTimeout(handle) };
}

/** canonical → 展示的唯一装配点；只携带当前布局，不保留历史版本链。 */
function canonicalItem(message: TransportMessage | TransportQueuedMessage, context: TransportMessageRenderContext, previous?: TurnLayout | null): Extract<FrameStoreItem, { kind: "canonical" }> {
  return { kind: "canonical", message, context,
    turnLayout: message.role === "assistant" ? projectTurn(message.parts, turnPhaseOf(context.activity), context.outcome, previous, context.activity, context.backgroundTasks, context.approvalCallIds) : null };
}

export function convertFrameStoreItem(item: FrameStoreItem): ThreadMessage {
  if (item.kind === "canonical") {
    return toThreadMessageWithRenderContext(item.message, item.context, item.turnLayout);
  }
  const message = toPendingUserMessage(item.command);
  if (!message) throw new Error("pending add-message command has no renderable parts");
  return message;
}

function applyMutation(
  state: TransportState,
  mutation: TransportFrameEnvelope["mutations"][number],
): TransportState {
  if (mutation.path.length === 0) {
    if (mutation.kind !== "set" || typeof mutation.value !== "object" || mutation.value === null) {
      throw new Error("root transport mutation must set an object");
    }
    return mutation.value as TransportState;
  }
  return updateAtPath(state, mutation.path, mutation.kind, mutation.value) as TransportState;
}

function updateAtPath(
  root: unknown,
  path: readonly (string | number)[],
  kind: "set" | "append-text",
  value: unknown,
): unknown {
  const [key, ...rest] = path;
  if (Array.isArray(root)) {
    if (typeof key !== "number" || key < 0 || key > root.length) {
      throw new Error("array mutation requires an existing index or append position");
    }
    const next = [...root];
    if (rest.length === 0) {
      if (kind === "append-text") throw new Error("cannot append text to an array");
      if (key === next.length) next.push(value);
      else next[key] = value;
      return next;
    }
    next[key as number] = updateAtPath(next[key as number], rest, kind, value);
    return next;
  }
  if (typeof root !== "object" || root === null) throw new Error("mutation path has no object parent");
  const next = { ...(root as Record<string, unknown>) };
  if (rest.length === 0) {
    if (kind === "append-text") {
      if (typeof next[key as string] !== "string" || typeof value !== "string") {
        throw new Error("append-text mutation requires string target and value");
      }
      next[key as string] += value;
    } else {
      next[key as string] = value;
    }
    return next;
  }
  next[key as string] = updateAtPath(next[key as string], rest, kind, value);
  return next;
}
