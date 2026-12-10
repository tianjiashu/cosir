import { PathText } from "@/components/workspace-references/workspace-path-link";
import { DeferredDetail } from "./deferred-detail";
import { projectCallStatus, type CallAwaiting } from "@/lib/assistant/tools/call-status";
import { toolResultSignal } from "@/lib/assistant/tools/tool-result-signals";
import { memo, useRef, type ReactNode } from "react";
import { useScrollLock } from "@assistant-ui/react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { DISCLOSURE_ANIMATION_MS, DISCLOSURE_CONTENT_CLASS } from "@/components/conversation/turn/turn-tokens";
import { callKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { toolHeading, toolIconName } from "@/lib/assistant/tools/tool-catalog";
import type { ToolArtifact } from "@/lib/assistant/tools/tool-artifact";
import { excerptSource } from "@/lib/text-selection/excerpt-origin";
import { cn } from "@/lib/utils";
import { useBackgroundTasksStore } from "@/lib/background-tasks/background-tasks-store";
import type { BackgroundTaskEntry } from "@/lib/assistant/contract";
import { useDockActions } from "@/lib/dock/dock-actions-context";
import { ThinkingLabel } from "../turn/thinking-label";
import { CallStatus } from "./call-status-badge";
import { detailsLiveOnBoard, type CallViewContext } from "./call-view";
import { resolveCallView } from "./call-view-registry";
import { CallElapsed } from "./call-elapsed";
import { ToolIcon } from "./tool-icons";

export type CallRowProps = {
  /** 拥有该调用的会话：工具取消、决定与面板都按 Session 寻址，开合状态也按 Session 分桶。 */
  /** 上层过程/分组是否可见，不影响独立弹层。 */
  visible?: boolean;
  /** 分叉复制来的记录：只用持久化结果，不装配源实体的实时订阅；仍在本会话的看板上（看板带继承条目）。 */
  inherited?: boolean;
  /** 只读展示面（子 Agent 阅读器）：看的是别的会话，聚焦会话的看板里找不到它的调用，不查看板。 */
  readonly?: boolean;
  sessionId: number;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  artifact: ToolArtifact;
  /** 只读展示面（子 Agent 阅读器、后台看板）不提供写入交互。 */
  interactive?: boolean;
  /** 用户已请求停止整个 Session 的当前活动，工具级停止入口随之收起。 */
  sessionCancelling?: boolean;
  /**
   * 这条命令在等你批准（回合布局的 `approvals`）。批准卡画在对话底部、离调用很远，行要自己说「待审批」，
   * 否则看起来像卡在执行中。
   */
  awaitingApproval?: boolean;
};

const ROW_CLASS = "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 -mx-1.5 py-0.5 text-left text-2sm";
/**
 * 可点的行悬停时图标与标题转成前景色（`group/row` 只挂在可点的行上，不可点的行悬停不变），与回合标题、活动段头
 * 同一种悬停反馈；展开箭头仍悬停才出现。
 */
const CLICKABLE_ROW_CLASS = "group/row cursor-pointer";
const ROW_HOVER_TEXT = "group-hover/row:text-foreground";

/**
 * 统一调用行：图标 · 标题（意图） · 运行时长 · 目标 · 元信息 · 状态位，所有工具调用从排队到终态都是这一行，只有内容在变。
 * 行只说「在做什么」和「出了问题」：运行中标题扫光（`projectCallStatus`），跑过 3 秒标题后出现时长，成功不说话，异常按工具失败、取消、
 * 等你操作、实体异常（视图的 `status`）的优先级出现在元信息。
 *
 * 等你操作时例外：视图给了等待卡片（`CallPresentation.awaiting`，如提问）就原地画成卡片，决定之后变回这一行。
 * 元信息与展开体由 kind 视图注册表按 `displayData.kind` 给出（没有 kind 时只有标题与状态）；已有结构化部分
 * 结果仍可展开。在看板上的工作没有详情与操作，整行是进停靠区看板的按钮（子 Agent 进它的子会话详情，命令定位并展开）。
 * 可展开时整行是折叠按钮，视图给的行尾动作渲染在按钮之外（避免按钮嵌套），悬停范围因此放在外层；开合记在
 * disclosure store，虚拟列表卸载再挂载不丢，时间线详情默认折叠，显式开合跨状态保留。
 */
export const CallRow = memo(function CallRow(props: CallRowProps) {
  return props.readonly ? <CallRowContent {...props} /> : <BoardCallRow {...props} />;
});

/** 时间线上的调用订阅看板：在看板上（后台命令与派生子 Agent 的委派，含继承来的）就只留一行，命令另带收尾状态。 */
function BoardCallRow(props: CallRowProps) {
  const entry = useBackgroundTasksStore(state => state.sessions[props.sessionId]?.find(item => item.toolCallId === props.toolCallId));
  return <CallRowContent {...props} onBoard={entry !== undefined} boardEntry={entry} workStatus={entry?.kind === "command" ? entry.status : undefined} />;
}

function CallRowContent({ sessionId, toolCallId, toolName, args, artifact, interactive = true, inherited = false, sessionCancelling = false, visible = true, workStatus, onBoard = false, boardEntry, awaitingApproval = false }: CallRowProps & Pick<CallViewContext, "workStatus" | "onBoard"> & { boardEntry?: BackgroundTaskEntry }) {
  const status = artifact.backendStatus;
  const failed = status === "failed";
  const cancelled = status === "cancelled";
  const context: CallViewContext = { sessionId, toolCallId, toolName, artifact, args, interactive, inherited, sessionCancelling, workStatus, onBoard };
  const resolved = resolveCallView(context);
  // 在看板上的调用点击进停靠区「后台任务」（看板就是这个会话的：时间线只在聚焦会话里可交互）；没有聚焦会话时
  // 按钮禁用，不静默无效。
  const openBoardEntry = useDockActions()?.openBoardEntry;
  const detail = resolved?.detail;
  const expandable = detail !== undefined;
  const defaultOpen = detail?.defaultOpen ?? false;
  const [open, setOpen] = useDisclosure(sessionId, callKey(toolCallId), defaultOpen);
  const collapsibleRef = useRef<HTMLDivElement>(null);
  const lockScroll = useScrollLock(collapsibleRef, DISCLOSURE_ANIMATION_MS);

  // 等你操作且视图给了卡片：就地画卡片，取代这一行。
  if (artifact.awaitingUser && resolved?.awaiting) {
    return <div data-tool-call-id={toolCallId} data-tool-status={status} className="min-w-0">{resolved.awaiting()}</div>;
  }

  // 标题与 `turn-layout.callTitle` 同源：都按工具目录从参数算出。
  const { title, target, targetIsPath } = toolHeading(toolName, args);
  const awaiting: CallAwaiting = artifact.awaitingUser ? "decision" : awaitingApproval ? "approval" : null;
  const feedback = projectCallStatus(status, awaiting, artifact.background, workStatus);
  const kindMeta = resolved?.meta;
  const signal = failed || cancelled ? null : toolResultSignal(artifact.displayData);
  // 失败只靠状态位的标志（`CallStatus`），不写原因：原因是给模型的，用户要的只是「这一步没成」。
  const stateMeta: ReactNode = failed
    ? null
    : cancelled
      ? artifact.cancelReason
      : awaiting === "decision"
        ? <span className="text-info">等你操作</span>
        : awaiting === "approval"
          ? <span className="text-warning">待审批</span>
          : resolved?.status;
  const actions = resolved?.actions;

  const contents = (
    <>
      <ToolIcon name={toolIconName(toolName)} className={cn("text-muted-foreground size-3.5", ROW_HOVER_TEXT)} aria-hidden="true" />
      <ThinkingLabel data-slot="call-title" active={feedback.animated} className={cn("min-w-0 truncate", ROW_HOVER_TEXT)} title={title}>{title}</ThinkingLabel>
      <CallElapsed startedAt={artifact.startedAt} />
      {/* 窄时目标先让位（收缩系数更大），标题后让位；路径省略中间目录、保住文件名。 */}
      <span data-slot="call-target" className="text-muted-foreground flex min-w-0 shrink-[4] font-mono text-xs" title={target ?? undefined}>
        {resolved?.target ?? (target === null ? null : targetIsPath ? <PathText path={target} /> : <span className="truncate">{target}</span>)}
      </span>
      {expandable && <DisclosureChevron open={open} reveal className="text-muted-foreground" />}
      <span className="flex-1" aria-hidden="true" />
      {/* 窄时让位的先后：目标 → 标题 → 结果量（只在超过 45% 时截断）；问题（失败原因、取消、等你操作、实体状态、
          结果信号）单独一格、不收缩，长标题挤不掉它。 */}
      {kindMeta && <span data-slot="call-meta" className="text-muted-foreground flex max-w-[45%] shrink-0 items-center gap-1.5 truncate text-xs">{kindMeta}</span>}
      {(stateMeta || signal) && (
        <span data-slot="call-problem" className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
          {stateMeta}
          {signal && <span className="text-warning">{stateMeta ? "· " : ""}{signal}</span>}
        </span>
      )}
      <CallStatus status={status} awaiting={awaiting} label={feedback.label} />
    </>
  );

  const row = detailsLiveOnBoard(context) ? (
    <button
      type="button"
      data-slot="call-row"
      className={cn(ROW_CLASS, CLICKABLE_ROW_CLASS)}
      disabled={!openBoardEntry || !boardEntry}
      onClick={() => boardEntry && openBoardEntry?.(boardEntry)}
    >
      <span className="sr-only">在后台任务中查看：</span>
      {contents}
    </button>
  ) : expandable ? (
    <CollapsibleTrigger data-slot="call-row" className={cn(ROW_CLASS, CLICKABLE_ROW_CLASS)}>
      {contents}
    </CollapsibleTrigger>
  ) : (
    <div data-slot="call-row" className={ROW_CLASS}>{contents}</div>
  );

  const line = (
    <div data-reveal-scope className="flex min-w-0 items-center gap-1">
      <div className="min-w-0 flex-1">{row}</div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  );

  return (
    <div data-tool-call-id={toolCallId} data-tool-status={status} {...excerptSource("tool")} className={cn("min-w-0", artifact.awaitingUser && "rounded-xl border border-border/60 px-3 py-2")}>
      {expandable ? (
        <Collapsible
          ref={collapsibleRef}
          open={open}
          onOpenChange={(next) => {
            lockScroll();
            setOpen(next);
          }}
          style={{ "--animation-duration": `${DISCLOSURE_ANIMATION_MS}ms` } as React.CSSProperties}
        >
          {line}
          <CollapsibleContent keepMounted className={DISCLOSURE_CONTENT_CLASS}>
            <div className="mt-1 mb-1.5 ml-[22px] min-w-0 text-xs"><DeferredDetail visible={visible && open} render={detail!.render} /></div>
          </CollapsibleContent>
        </Collapsible>
      ) : line}
      {resolved?.overlay}
    </div>
  );
}
