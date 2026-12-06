import type { BackgroundTaskEntry, TransportActivity, TransportToolCallPart } from "../contract";
import { toolHeading, toolIconName } from "../tools/tool-catalog";

/**
 * 活动行要说的状态。`since` 是这个状态的起点，只取后端事实：执行调用取调用的 `startedAt`，思考取模型步的
 * `startedAt`。所以「思考中 12秒」只是这一次思考，执行时计的是那次调用，换状态从头算，刷新也接得上。没有
 * 起点就不计时：静止的等待、模型步之间的空档、还在写参数的调用（后端没有「开始写参数」的时刻）。
 *
 * `icon` 是这一行前的图标（取值见 `tool-icons.tsx`，`undefined` 回落扳手）：执行调用时是那个工具的图标，
 * 等待、停止各有一个；思考（含正在准备工具）为 `null`，图标格画圆点占位（`ActivityIcon`）。与状态在同一处推导，
 * 所以「当前是哪次调用」只判一次。
 */
export type ActivityFeedback = { icon: string | null | undefined; label: string; animated: boolean; since?: string };
export const STOPPING_FEEDBACK: ActivityFeedback = { icon: "x", label: "正在停止…", animated: false };
const WAITING_ICON = "clock";
const APPROVAL_ICON = "shield-alert";
/** 没有在等批准的调用（多数时候），给参数默认值用，免得每次新建空集合。 */
export const NO_APPROVALS: ReadonlySet<string> = new Set();

/**
 * 「Agent 此刻在做什么」的唯一推导。用户感知的单位是活动段：两次中断（旁白、独立工具、Agent 来信）之间的
 * 思考与工具调用是同一段工作，只在那一段的那一行说（见 `turn-layout` 的 `ActivityGroup.live`）。独立工具与
 * 等你操作的卡片由它们自己那一行说；正在输出旁白时旁白本身就是反馈。
 */

/**
 * 调用是否正由前台执行（含模型正在写它的参数）：后台归属以看板为准，等你操作的由卡片自己表达。
 * 在等终端批准的（`approvals`，见 `approvalCallIds`）命令还没开始跑，也不算：它在等你，不是在干活。
 */
export function executingInForeground(call: TransportToolCallPart, board: ReadonlySet<string>, approvals: ReadonlySet<string> = NO_APPROVALS): boolean {
  return (call.status === "running" || call.status === "pending") && !board.has(call.toolCallId) && !call.background && !call.awaitingUser && !approvals.has(call.toolCallId);
}

/**
 * 一个活动段此刻的状态；没有要说的时为 null（段显示汇总，没有调用的空段不出现）。
 *
 * 段内有前台执行的调用时说它：真正执行中的（`running`）优先，排队的 `pending` 不冒充——批次先串行后并行，
 * 排在前面的调用未必在跑；只有排队的调用时（模型在写参数或刚写完）说第一个的标题。后台归属以看板为准：看板
 * 由 part 上的后台记录加登记表活条目投影，活条目在占位写入前就可见，只看 part 会让转后台的那一瞬同一调用仍算
 * 前台；看板只随会话最后一条回复下发，拿不到看板时才只剩 part 自己的记录。
 *
 * 否则只有回合的最后一段说无归属的状态（`unowned`，见 {@link unownedActivity}）。
 *
 * 段内有在等终端批准的调用时先说它（「待审批：标题」，与侧栏同一说法，不扫光）：命令串行执行，它不放行，
 * 后面的调用都不会开始。批准卡画在对话底部、离调用很远，所以这一行要替它说出来。计时照常从调用的 `startedAt` 算。
 */
export function segmentActivity(calls: readonly TransportToolCallPart[], board: ReadonlySet<string>, unowned: ActivityFeedback | null, approvals: ReadonlySet<string> = NO_APPROVALS): ActivityFeedback | null {
  const awaiting = approvals.size ? calls.find(call => approvals.has(call.toolCallId)) : undefined;
  if (awaiting) return { icon: APPROVAL_ICON, label: `待审批：${toolHeading(awaiting.toolName, awaiting.args).title}`, animated: false, since: awaiting.startedAt ?? undefined };
  const executing = calls.filter(call => executingInForeground(call, board, approvals));
  if (!executing.length) return unowned;
  const lead = executing.find(call => call.status === "running") ?? executing[0];
  const more = executing.length > 1 ? ` · 另 ${executing.length - 1} 项` : "";
  return { icon: toolIconName(lead.toolName), label: toolHeading(lead.toolName, lead.args).title + more, animated: true, since: lead.startedAt ?? undefined };
}

/**
 * 不属于任何调用的状态：模型在思考、Session 在等待。只读当前活动与后台登记，不扫描历史、不从意图推断执行状态。
 *
 * 运行中：输出正文时为 null（正文本身就是反馈）——但要等正文真的在回合末尾流出来（`proseStreaming`）：模型
 * 进入输出阶段后，首段正文还会在后端缓冲片刻才到，这期间仍说思考，否则这一行先消失、正文后出现，回合底部跳
 * 一下。模型写工具参数时说「正在准备工具」（调用行到齐参数前只有动词）；其余都是思考——工具结束到下一次模型请求之间也是，不另起「正在处理」，否则两种文案在每一步之间来回闪。
 * 后台作业在运行中只作后缀：Agent 在推进时不是在等它们；挂起时才由后台作业占据主文案。
 */
export function unownedActivity(activity: TransportActivity | null, background: readonly BackgroundTaskEntry[] = [], proseStreaming = true): ActivityFeedback | null {
  if (!activity || !["running", "suspended"].includes(activity.status)) return null;
  const jobs = background.filter(job => job.kind === "command" && (job.status === "running" || job.status === "settling"));
  if (activity.status === "suspended") {
    // 挂起只来自显式等待：没有在跑的命令时，它等的就是派生出去的子 Agent。子 Agent 此刻谁还在跑不在快照里
    // （状态读会话状态推送，这里是纯投影读不到），所以只说在等子 Agent、不点名，名字与状态在看板上。
    if (!jobs.length) return { icon: WAITING_ICON, label: background.some(job => job.kind === "session") ? "等待子 Agent" : "等待继续", animated: false };
    const allSettling = jobs.every(job => job.status === "settling");
    const label = jobs.length === 1 ? jobs[0].label : `${jobs.length} 项`;
    // 说「等待」而不是「后台执行」：运行中的后缀也是后台作业，挂起时要让人看出 Agent 停下来在等它们。
    return { icon: WAITING_ICON, label: `${allSettling ? "后台已结束" : "等待后台"}：${label}`, animated: false };
  }
  const model = activity.modelActivity;
  if (model?.phase === "responding" && proseStreaming) return null;
  const suffix = jobs.length ? ` · 后台 ${jobs.length} 项` : "";
  return { icon: null, label: (model?.phase === "tool_call" ? "正在准备工具" : "思考中") + suffix, animated: true, since: model?.startedAt };
}
