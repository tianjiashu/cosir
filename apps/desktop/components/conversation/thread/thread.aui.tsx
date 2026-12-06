import { moveMessageToComposer } from "@/lib/assistant/composer/move-to-composer";
import { SplitIcon, ArrowUpIcon, CheckIcon, CopyIcon, Loader2Icon, PlayIcon, Undo2Icon } from "lucide-react";
import { useContext, createContext, memo, Profiler, useEffect, useMemo, useRef, useState, type FC } from "react";
import {
  AuiIf,
  ActionBarPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  unstable_useComposerInput,
  useAuiState,
  type AssistantState,
} from "@assistant-ui/react";

import { StopButton } from "@/components/conversation-runtime/stop-button";
import { SessionContextUsage } from "@/components/conversation-runtime/usage-display";
import { ComposerAddMenu } from "@/components/composer/add-menu/add-menu";
import { TerminalPermissionSelector } from "@/components/terminal/terminal-permission-selector";
import { TerminalApprovalCards } from "@/components/conversation/tools/awaiting/terminal-approval-card";
import { ModelSelector } from "@/components/composer/composer-model-selector";
import { ComposerToolbar } from "@/components/composer/composer-toolbar";
import { ComposerConfigBar } from "@/components/composer/composer-config-bar";
import { ComposerFeedback, ComposerFeedbackProvider } from "@/components/composer/composer-feedback";
import { RenderErrorCard } from "@/components/render-isolation/render-error-card";
import { RenderIsolationBoundary } from "@/components/render-isolation/render-isolation-boundary";
import { CurrentActivity } from "@/components/conversation/turn/current-activity";
import { Turn } from "@/components/conversation/turn/turn";
import { Button } from "@/components/ui/button";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import {
  deriveComposerAction,
  isWithdrawableLatestUserMessage,
  messageDelivery,
} from "@/lib/assistant/composer/action-policy";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";
import { isActiveRunStatus, type TransportActivity, type TransportMessageSource, type TransportSessionTask } from "@/lib/assistant/contract";
import { shortcutLabel } from "@/lib/keyboard/shortcuts";
import { frontendLog } from "@/lib/logging/frontend-log";
import { cn } from "@/lib/utils";
import { COMPOSER_LAUNCH_BLOCKER_TEXT, useComposerLaunch, type ComposerLaunchBlocker } from "@/lib/assistant/composer/composer-launch";
import { AttachmentWorkspaceContext } from "@/components/conversation/thread/attachment-context";
import { SessionOrigin } from "@/components/conversation/thread/session-origin";
import { FORK_BLOCKER_TEXT, useForkBlocker } from "@/lib/session-fork/fork-readiness";
import { SessionTaskCard } from "@/components/conversation/thread/session-task-card";
import { VirtualizedThreadMessages } from "@/components/conversation/thread/virtualized-thread-messages";
import { ConversationAsideSlot } from "@/components/conversation/thread/conversation-aside";
import { EmptyThreadFrameContext } from "@/components/conversation/thread/empty-thread-frame";
import { QueuedMessageBar, QueuedMessageRow } from "@/components/conversation/thread/queued-message-bar";
import { QueuedMessageActions } from "@/components/conversation/thread/queued-message-actions";
import { AgentInboundMessage } from "@/components/conversation/thread/agent-message";
import { withdrawSessionMessage } from "@/lib/assistant/session-commands";
import type { AssistantPerformanceProbe } from "@/lib/assistant/assistant-performance-probe";
import { UserMessageContent, useHasUserMessageContent } from "@/components/conversation/thread/user-message-content";
import { UserMessageImages } from "@/components/conversation/thread/user-message-images";
import { UserMessageBubble } from "@/components/conversation/thread/user-message-bubble";
import {
  ComposerSendButton,
  InlineComposerInput,
  useComposerImageSink,
} from "@/components/composer/assistant-composer";
import { ComposerImageAttachments } from "@/components/composer/composer-image-attachments";
import { COMPOSER_EDITOR_CLASS_NAME, COMPOSER_PLACEHOLDER } from "@/components/composer/composer-editor";
import { COMPOSER_SURFACE_CLASS_NAME } from "@/components/composer/composer-surface";
import { ComposerInsertionProvider } from "@/components/composer/composer-insertion-context";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { UserFacingError } from "@/lib/errors/user-facing-error";
import { notify } from "@/lib/notify";
import { LinkSessionContext, useOpenLink } from "@/components/links/use-open-link";
import { MarkdownLinkScope } from "@/components/links/markdown-links";
import { MarkdownSurface } from "@/components/markdown/markdown-surface";
import { ReplySelection } from "@/components/conversation/quotes/reply-selection";
import { ScrollToBottomButton } from "@/components/conversation/thread/scroll-to-bottom-button";
import { FollowAfterSend } from "@/components/conversation/thread/follow-after-send";

export type ThreadProps = {
  /** 只渲染 canonical message UI，不提供写入操作。 */
  readonly?: boolean;
  sessionId: number;
  workspaceId: number;
  workspaceRoot?: string;
  /** 正在分叉的回复 id。 */
  forkingMessageId?: string | null;
  onForkMessage?: (messageId: string) => void;
  /** 可写对话必传（由 AssistantThreadSurface 提供）；只读对话不渲染 Composer，不需要。 */
  onResumeBusiness?: () => Promise<void>;
  /** 用户已请求停止 Session 的当前活动、尚未收敛（Session 级，前端看不到 Run）。 */
  cancelling?: boolean;
  performanceProbe?: AssistantPerformanceProbe | null;
};

const RESUME_FEEDBACK_TIMEOUT_MS = 15_000;
type ThreadContextValue = Pick<ThreadProps, "forkingMessageId" | "onForkMessage" | "onResumeBusiness" | "workspaceRoot" | "cancelling" | "readonly" | "sessionId" | "workspaceId">;
const ThreadContext = createContext<ThreadContextValue | null>(null);

/** 线程内部组件只在 Thread 下渲染；缺 Provider 是装配错误，直接暴露。 */
function useThreadContext(): ThreadContextValue {
  const context = useContext(ThreadContext);
  if (!context) throw new Error("ThreadContext 只能在 Thread 内使用");
  return context;
}

const isNewChatView = (state: AssistantState) => state.thread.messages.length === 0;

export const Thread: FC<ThreadProps> = memo(function Thread({ readonly = false, sessionId, workspaceId, workspaceRoot, forkingMessageId = null, onForkMessage, onResumeBusiness, cancelling = false, performanceProbe = null }) {
  const isEmpty = useAuiState(isNewChatView);
  // 空对话有外框提供方时（未开始的会话），输入框交给它摆放；只读阅读器没有输入框，不走这里。
  const emptyFrame = useContext(EmptyThreadFrameContext);
  const framed = isEmpty && !readonly ? emptyFrame : null;
  const messageComponents = useMemo(() => ({ Message: ThreadMessage }), []);
  // 线程里所有消息（助手回复、用户消息、Agent 来信）共用一个链接作用域：所属 Session 就是这个线程的。
  const messageLinks = useOpenLink("message", sessionId);
  return (
    <ThreadContext.Provider value={{ sessionId, workspaceId, workspaceRoot, forkingMessageId, onForkMessage, onResumeBusiness, cancelling, readonly }}>
      <AttachmentWorkspaceContext.Provider value={workspaceId}>
      <LinkSessionContext.Provider value={sessionId}>
      <MarkdownLinkScope opener={messageLinks} icons>
      <ThreadPrimitive.Root className="aui-root aui-thread-root bg-background flex h-full min-h-0 min-w-0 flex-col">
        {/*
          视口按底部锚定：发送时画面不跳、不插占位空白。assistant-ui 只负责打开与切换会话时落底和「回到底部」；
          它的自动跟随与「运行开始就滚到底」都关掉，发送之后怎么跟随只归 FollowAfterSend 一处（跟到你的消息顶到
          上方就停）。没有发送时内容增长不跟随，由你决定何时回到底部。屏幕外消息只由虚拟列表跳过（见 VirtualizedThreadMessages）。
          视口不能加 CSS scroll-smooth：虚拟列表重新测量行高时会程序化修正 scrollTop，
          平滑滚动会把这些修正变成可见的漂移。
        */}
        {framed ? framed(<ComposerBoundary performanceProbe={performanceProbe} />) : (<>
        <SessionOrigin />
        <ThreadPrimitive.Viewport autoScroll={false} scrollToBottomOnRunStart={false} className="relative flex min-h-0 min-w-0 w-full flex-1 flex-col overflow-x-hidden overflow-y-auto">
            <div aria-hidden="true" className="scroll-fade-top" />
            <ReplySelection workspaceId={workspaceId} />
            {!readonly && <FollowAfterSend sessionId={sessionId} />}
            {/* 内容列与对话附注同处一个网格，附注在滚动容器里、滚动条在最外侧（见 ConversationAsideSlot）。 */}
            <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto]">
              <div className={cn("col-start-1 row-start-1 mx-auto flex min-w-0 w-full max-w-conversation flex-col pt-6", readonly ? "px-3" : "px-4", isEmpty && "justify-center")}>
                {/*
                  消息内容区隔离成一层：表格按钮、图表操作条、终端输出卡片（Streamdown、xterm 自带正层级）只在区内比较，
                  吸底的输入框页脚与悬浮侧栏照常盖在上面（档位规则见 globals.css）。隔离整片、不隔离单条消息：
                  消息里的下拉菜单要能盖住下一条消息。
                */}
                <div className="isolate mb-14">
                  {/* 对话里的 Markdown 都在这一片（回复与旁白、用户消息、Agent 来信）；输入框不在这里，它的摘录条不算对话内容。 */}
                  <MarkdownSurface kind="conversation">
                    <VirtualizedThreadMessages
                      sessionId={sessionId}
                      components={messageComponents}
                      performanceProbe={performanceProbe}
                    />
                    <CurrentActivity cancelling={cancelling ?? false} />
                    {!readonly && <TerminalApprovalCards sessionId={sessionId} />}
                  </MarkdownSurface>
                </div>
                {!readonly && (
                  // `thread-footer`：发送后跟随据此认出页脚里的操作（点输入框、打字）不是滚动意图。
                  <ThreadPrimitive.ViewportFooter data-slot="thread-footer" className="bg-background sticky bottom-0 z-sticky mt-auto flex min-w-0 flex-col gap-4 pb-4 md:pb-6">
                    <div aria-hidden="true" className="scroll-fade-bottom" />
                    <ScrollToBottomButton />
                    {/* 排队条贴在输入框上方，两者是一组。 */}
                    <div className="flex min-w-0 flex-col gap-2">
                      <QueuedMessageBar components={messageComponents} />
                      <ComposerBoundary performanceProbe={performanceProbe} />
                    </div>
                  </ThreadPrimitive.ViewportFooter>
                )}
              </div>
              <ConversationAsideSlot />
            </div>
        </ThreadPrimitive.Viewport>
        </>)}
      </ThreadPrimitive.Root>
      </MarkdownLinkScope>
      </LinkSessionContext.Provider>
      </AttachmentWorkspaceContext.Provider>
    </ThreadContext.Provider>
  );
});

const ComposerBoundary = memo(function ComposerBoundary({
  performanceProbe,
}: {
  performanceProbe?: AssistantPerformanceProbe | null;
}) {
  const composer = <Composer />;
  if (!performanceProbe) return composer;
  return (
    <Profiler
      id="assistant-composer"
      onRender={(_, phase, actualDuration) => performanceProbe.recordReactCommit({
        scope: "composer",
        id: "assistant-composer",
        phase,
        actualDurationMs: actualDuration,
      })}
    >
      {composer}
    </Profiler>
  );
});

const Composer = memo(function Composer() {
  // 运行中照常可以发送：回车插话（下一步并入当前 Run），⌘回车排到当前 Run 结束后；只有停止请求在途时不提交，
  // 避免与停止交错。运行中占位文字提示排队的键，回车发送不用教。
  const { cancelling = false, sessionId, workspaceId, workspaceRoot } = useThreadContext();
  // 这次发送用哪个发起配置、能不能发：选择器、发送按钮与回车读同一份结论（运行期锁定也在其中）。
  const launch = useComposerLaunch({ sessionId, workspaceId });
  const running = useAuiState((state) => isActiveRunStatus(readRuntimeTransportState(state.thread.state)?.activity?.status));
  return (
    <ComposerInsertionProvider>
      <ComposerFeedbackProvider>
        {/* 收窄判断的容器包住输入框与框外配置行：按对话区自己的宽度让位，不按窗口（停靠面板会让对话区变窄而窗口不变）。 */}
        <div className="@container flex min-w-0 flex-col gap-1.5">
          <ComposerPrimitive.Root data-slot="composer-surface" className={COMPOSER_SURFACE_CLASS_NAME}>
            <div className="min-h-0 min-w-0 w-full">
              <ComposerImageAttachments />
              <InlineComposerInput
                persistSessionDraft
                placeholder={running ? `${shortcutLabel("queueMessage")} 加入队列` : COMPOSER_PLACEHOLDER}
                className={COMPOSER_EDITOR_CLASS_NAME}
                autoFocus
                submitDisabled={cancelling || launch.blocker !== null}
                aria-label="消息输入"
              />
            </div>
            <ComposerToolbar
              add={<ThreadComposerAddMenu workspaceRoot={workspaceRoot} />}
              action={<ComposerAction sendBlocker={launch.blocker} />}
            />
            <ComposerFeedback />
          </ComposerPrimitive.Root>
          <ComposerConfigBar
            config={<><ModelSelector scope={{ sessionId, workspaceId }} launch={launch} /><TerminalPermissionSelector sessionId={sessionId} /></>}
            status={<SessionContextUsage />}
          />
        </div>
      </ComposerFeedbackProvider>
    </ComposerInsertionProvider>
  );
});

/** 会话页的「+」菜单：图片交给 assistant-ui composer，Skill 按 Session 所在工作区列出。 */
const ThreadComposerAddMenu: FC<{ workspaceRoot?: string }> = ({ workspaceRoot }) => {
  const composer = unstable_useComposerInput();
  const { workspaceId } = useThreadContext();
  return <ComposerAddMenu images={useComposerImageSink()} workspaceRoot={workspaceRoot} workspaceId={workspaceId} disabled={composer.isDisabled} />;
};

/** `sendBlocker`：模型还不能用的原因（见 `useComposerLaunch`），有值时发送按钮禁用并说明原因。 */
const ComposerAction: FC<{ sendBlocker: ComposerLaunchBlocker | null }> = ({ sendBlocker }) => {
  const isRunning = useAuiState((state) => state.thread.isRunning);
  const isDraftEmpty = useAuiState((state) =>
    state.composer.text.trim().length === 0 && state.composer.attachments.length === 0,
  );
  const { cancelling = false, onResumeBusiness, sessionId } = useThreadContext();
  // 能否恢复是后端事实（cancelled / failed 且最后一个回合没被撤回），前端不推断。
  const canResume = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.activity?.resumable === true);
  const waiting = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.activity?.status === "suspended");
  const isCancelling = cancelling;
  const action = deriveComposerAction({ isRunning, isDraftEmpty, canResume, isCancelling });
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  // toast「重试」持有旧闭包：用 ref 读取当下是否仍可继续、是否已有请求在途，避免重复 business resume。
  const resumingRef = useRef(false);
  const actionRef = useRef(action);
  actionRef.current = action;

  useEffect(() => {
    void frontendLog("DEBUG", "composer_action_derived", "Composer action 状态发生变化", {
      data: { sessionId, action, isRunning, isDraftEmpty, canResume, isCancelling },
    });
  }, [action, canResume, isCancelling, isDraftEmpty, isRunning, sessionId]);

  useEffect(() => {
    if (isRunning || !canResume) {
      resumingRef.current = false;
      setResuming(false);
      setResumeError(null);
    }
  }, [canResume, isRunning]);

  useEffect(() => {
    if (!resuming) return;
    const timeout = window.setTimeout(() => {
      const message = "继续运行请求未得到响应，请重试";
      resumingRef.current = false;
      setResuming(false);
      setResumeError(message);
      notify.error("继续运行失败", { error: new UserFacingError(message) });
      void frontendLog("WARNING", "composer_resume_feedback_timeout", "继续运行请求超时未建立连接", {
        data: { sessionId, timeoutMs: RESUME_FEEDBACK_TIMEOUT_MS },
      });
    }, RESUME_FEEDBACK_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [resuming, sessionId]);

  if (action === "stop") {
    return <StopButton sessionId={sessionId} waiting={waiting} />;
  }

  if (action === "cancelling") {
    return <StopButton sessionId={sessionId} isCancelling />;
  }

  if (action === "resume") {
    const resume = async () => {
      if (resumingRef.current || actionRef.current !== "resume") return;
      resumingRef.current = true;
      setResuming(true);
      setResumeError(null);
      try {
        await onResumeBusiness!();
      } catch (error) {
        resumingRef.current = false;
        setResuming(false);
        const fallback = "继续运行失败，请检查本机后端状态";
        setResumeError(userErrorMessage(error, fallback));
        notify.error("继续运行失败", { error, fallback, action: { label: "重试", onClick: () => void resume() } });
        void frontendLog("ERROR", "composer_resume_failed", "继续运行请求失败", {
          data: { sessionId },
          error,
        });
      }
    };

    return (
      <Button
        type="button"
        size="icon"
        className="size-8 rounded-full"
        aria-label={resuming ? "正在继续运行" : "继续运行"}
        title={resumeError ?? "继续运行"}
        disabled={resuming}
        onClick={() => void resume()}
      >
        {resuming ? <Loader2Icon className="size-4 animate-spin" /> : <PlayIcon className="size-4 fill-current" />}
      </Button>
    );
  }

  // 一个按钮位：有草稿就是发送，停止只在草稿为空时出现（见 `deriveComposerAction`）。Run 活动期间
  // 按钮与回车同为插话（⌘回车才排队）；并入时机由后端最终判定，这里不预告。
  return (
    <ComposerSendButton
      aria-label="发送"
      blocked={sendBlocker !== null}
      title={sendBlocker === null ? undefined : COMPOSER_LAUNCH_BLOCKER_TEXT[sendBlocker]}
    >
      <ArrowUpIcon className="size-4" />
    </ComposerSendButton>
  );
};

const ThreadMessage: FC = () => {
  const { sessionId } = useThreadContext();
  const role = useAuiState((state) => state.message.role);
  const source = useAuiState((state) => messageSource(state.message.metadata.custom));
  const task = useAuiState((state) => state.message.metadata.custom?.task as TransportSessionTask | undefined);
  // Agent 消息在这里就分流：它不能进入 UserMessage 的编辑态恢复与排队判定。按提议开出的会话收到的任务说明画成任务卡。
  if (source !== null) return task ? <SessionTaskCard task={task} source={source} /> : <AgentInboundMessage source={source} sessionId={sessionId} />;
  return role === "user" ? <UserMessage /> : <AssistantMessage />;
};

/** 读 converter 放进 `metadata.custom` 的发送方；只有 Agent 消息非空。 */
function messageSource(custom: Record<string, unknown> | undefined): TransportMessageSource | null {
  const source = custom?.source;
  return source && typeof source === "object" ? (source as TransportMessageSource) : null;
}

const UserMessage: FC = () => {
  const { sessionId } = useThreadContext();
  const queued = useAuiState((state) => messageDelivery(state.message.metadata.custom) === "next_run");
  // 排队的消息只在输入框上方的排队条里渲染（见 QueuedMessageBar），消息流里已滤掉；插话照常是气泡。
  return queued ? <QueuedMessageRow sessionId={sessionId} /> : <UserMessageView />;
};

/**
 * 气泡上的「撤回」：撤回这条消息开启的回合，把正文与附件放回输入框（编辑即撤回后改完再发）。只对
 * Session 已停下时的最新一条可用，撤回不通知模型、不撤销已经做过的事。
 */
const WithdrawMessageButton: FC = () => {
  const message = useAuiState((state) => state.message);
  const canonical = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.messages
    .find((item) => item.id === state.message.id));
  const { sessionId } = useThreadContext();
  const [busy, setBusy] = useState(false);
  const withdraw = async () => {
    if (busy || message.role !== "user" || !canonical) return;
    setBusy(true);
    try {
      await moveMessageToComposer({
        sessionId,
        message,
        canonical,
        remove: () => withdrawSessionMessage(sessionId, message.id),
      });
      void frontendLog("INFO", "message_withdrawn", "消息已撤回并放回输入框", { data: { sessionId, messageId: message.id } });
    } catch (error) {
      notify.error("撤回失败", { error, fallback: "这条消息可能已不是最新一条，请以对话内容为准" });
      void frontendLog("WARNING", "message_withdraw_failed", "撤回消息失败", { data: { sessionId, messageId: message.id }, error });
    } finally {
      setBusy(false);
    }
  };
  return (
    <TooltipIconButton tooltip="撤回（放回输入框）" aria-label="撤回" size="sm" disabled={busy} onClick={() => void withdraw()}>
      {busy ? <Loader2Icon className="animate-spin" /> : <Undo2Icon />}
    </TooltipIconButton>
  );
};

const UserMessageView: FC = () => {
  const messageId = useAuiState((state) => state.message.id);
  const pending = useAuiState((state) => state.message.metadata.custom?.pending === true);
  // 后端队列里还没并入的插话：操作同排队条（立即发送、编辑、删除），停止或失败后留下的也由此处理。
  const interjection = useAuiState((state) => !pending && messageDelivery(state.message.metadata.custom) === "immediate");
  const hasContent = useHasUserMessageContent();
  // 渲染失败时的纯文本兜底：只拼正文，胶囊所在位置留空。
  const userText = useAuiState((state) => state.message.parts.map((part) => part.type === "text" ? part.text : "").join(""));
  const { readonly: readonlyThread, sessionId } = useThreadContext();
  const readonly = readonlyThread === true;
  const canWithdraw = useAuiState((state) => {
    if (readonly) return false;
    const transportState = readRuntimeTransportState(state.thread.state);
    if (!isWithdrawableLatestUserMessage(transportState, messageId)) return false;

    // Transport runtime 可能在 canonical snapshot 到达前乐观渲染新的用户命令；
    // 此期间不能因为旧 snapshot 仍在，就把上一条用户消息重新标记为可撤回。后端队列里还没并入的消息不算：
    // 它们排在已并入的消息之后，但不妨碍撤回最新一条已并入的消息。
    const latestRenderedUserMessageId = [...state.thread.messages]
      .reverse()
      .find((message) => message.role === "user"
        && (message.metadata.custom?.pending === true || messageDelivery(message.metadata.custom) === null))?.id;
    return latestRenderedUserMessageId === messageId;
  });

  return (
    <MessagePrimitive.Root
      data-role="user"
      data-reveal-scope
      className="flex flex-col items-end px-2"
    >
      <div className="flex max-w-[85%] flex-col items-end gap-2">
        <UserMessageImages />
        {hasContent && (
          <UserMessageBubble sessionId={sessionId} messageId={messageId}>
            {/* 正文与行内胶囊是一个整体渲染单元（见 UserMessageContent），按消息隔离而不是按 part。 */}
            <RenderIsolationBoundary
              scope="message"
              resetKey={messageId}
              metadata={{ messageId, renderer: "用户 Markdown" }}
              fallback={({ onRetry }) => (
                <RenderErrorCard
                  scope="markdown"
                  label="用户内容"
                  fallbackText={userText}
                  onRetry={onRetry}
                />
              )}
            >
              <UserMessageContent />
            </RenderIsolationBoundary>
          </UserMessageBubble>
        )}
      </div>
      <div className="mt-1 h-6 shrink-0">
        {pending ? <span role="status" className="text-muted-foreground text-xs leading-6">正在发送</span>
          : interjection ? <QueuedMessageActions sessionId={sessionId} /> : <ActionBarPrimitive.Root
          data-reveal
          className="flex h-6 gap-1 transition-opacity"
        >
          {canWithdraw && <WithdrawMessageButton />}
          <ActionBarPrimitive.Copy render={<TooltipIconButton tooltip="复制" aria-label="复制" size="sm" />}>
            <AuiIf condition={(state) => state.message.isCopied}><CheckIcon /></AuiIf>
            <AuiIf condition={(state) => !state.message.isCopied}><CopyIcon /></AuiIf>
          </ActionBarPrimitive.Copy>
        </ActionBarPrimitive.Root>}
      </div>
    </MessagePrimitive.Root>
  );
};

/**
 * 助手消息 = 一个回合（`Turn`）：分区、开合与脚注都在回合组件里，这里只接上线程级上下文。
 * 渲染上下文（`turn` / `inherited` / `outcome` / `activity`）随消息一并投影（见 frame store 的 contextFor），消息渲染
 * 只依赖消息自身事实；不回查 `thread.state`，只读作用域也能正常渲染。
 */
const AssistantMessage: FC = () => {
  const { cancelling = false, sessionId, readonly = false } = useThreadContext();
  return (
    <MessagePrimitive.Root data-role="assistant" data-reveal-scope className="relative -mb-6 px-2 pb-6">
      <div className="text-foreground wrap-break-word">
        <Turn sessionId={sessionId} readonly={readonly} cancelling={cancelling} footerAction={<ForkReplyAction />} />
      </div>
    </MessagePrimitive.Root>
  );
};

/**
 * 从这条回复往后分叉。这一回合还没了结（回复在进行，或截至这里交出去的后台任务还在跑）时入口不隐藏、置灰，悬停说明
 * 原因（规则见 `fork-readiness`）；用 aria-disabled 而不是 disabled：禁用的按钮收不到悬停，提示条出不来。
 */
function ForkReplyAction() {
  const { readonly, onForkMessage, forkingMessageId, sessionId } = useThreadContext();
  const id = useAuiState((state) => state.message.id);
  const turn = useAuiState((state) => state.message.metadata.custom?.turn as number);
  const inProgress = useAuiState((state) => isActiveRunStatus((state.message.metadata.custom?.activity as TransportActivity | null | undefined)?.status));
  const blocker = useForkBlocker(sessionId, turn, inProgress);
  if (readonly || !onForkMessage) return null;
  const unavailable = blocker !== null || forkingMessageId != null;
  return <TooltipIconButton tooltip={blocker !== null ? FORK_BLOCKER_TEXT[blocker] : "从这里分叉：开一个新会话，当前会话保持不变"} aria-label="从这里分叉" size="sm"
    aria-disabled={unavailable || undefined} className="aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
    onClick={() => { if (!unavailable) onForkMessage(id); }}>
    {forkingMessageId === id ? <Loader2Icon className="animate-spin" /> : <SplitIcon />}
  </TooltipIconButton>;
}
