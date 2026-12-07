import { executingInForeground, NO_APPROVALS, segmentActivity, unownedActivity, type ActivityFeedback } from "./current-activity";
import type { BackgroundTaskEntry } from "../contract";
import { callImages, type CallImage } from "../tools/call-images";
import { readFileChanges, type FileChange, type NetChange } from "../tools/file-changes";
import { collectDeliverableBatches, type DeliverablesBatch } from "./deliverable-layout";
import type { TransportActivity, TransportAgentMessagePart, TransportMessagePart, TransportOutcome, TransportTextPart, TransportToolCallPart } from "../contract";
import { readNextStepOffer, type NextStepOffer } from "../tools/next-step-offer";
import { collectMCPSignIns, type MCPSignInEntry } from "./mcp-sign-in-layout";
import { collectSessionProposals, SESSION_PROPOSAL_KIND, type SessionProposalEntry } from "./session-proposal-layout";
import { toolHeading, toolIconName, toolMention, toolVerb, type ToolMention } from "../tools/tool-catalog";
import { toolResultSignal } from "../tools/tool-result-signals";

export type TurnPhase = "running" | "suspended" | "settled";
const NO_REPORTS: ReportCard[] = [];
/** Only the current canonical reply receives activity; runtime placeholders do not own a Run. */
export function turnPhaseOf(activity: TransportActivity | null): TurnPhase {
  return activity?.status === "running" ? "running" : activity?.status === "suspended" ? "suspended" : "settled";
}
export const CHANGES_KIND = "file-changes";
/** 落定后画进报告区的独立工具（配置提议卡），按 `displayData.kind` 认，不按工具名。 */
export const STANDALONE_REPORT_KINDS = ["configuration-proposal"] as const;
export const NEXT_STEP_KIND = "next-step";
export type StandaloneReportKind = (typeof STANDALONE_REPORT_KINDS)[number];
/**
 * `inProcess`：这段正文已定性为过程（不是最终回复，且 Run 已有结局），随过程开合。Run 运行中、挂起时
 * 正文尚未定性（可能就是最终回复），手动分叉继承的历史没有本地 Run、无从定性，这两种都始终可见、
 * 不构成过程。
 */
export type NarrationItem = { kind: "narration"; index: number; part: TransportTextPart; inProcess: boolean };
/** `live`：独立工具正由前台执行，它那一行自己说状态（活动段因此不说），运行中收起过程也常显。 */
export type StandaloneItem = { kind: "standalone"; index: number; part: TransportToolCallPart; live: boolean };
export type CallItem = { kind: "call"; index: number; part: TransportToolCallPart };
export type AgentItem = { index: number; part: TransportAgentMessagePart };
/** 相邻的来信合成一块。来信是别人交来的结论、不是这一回合的过程，所以不随过程收起。`index` 取第一封的槽位。 */
export type AgentGroup = { kind: "agents"; index: number; messages: AgentItem[] };
export type ProcessItem = NarrationItem | CallItem | StandaloneItem;
/** 一个动词下的调用：次数，与每次调用在摘要里的短语（取不到为 null，见 `toolMention`）；`icon` 取这一类第一次调用的工具图标。 */
export type VerbGroup = { label: string; icon: string | undefined; count: number; mentions: (ToolMention | null)[] };
/**
 * 活动段：两次中断（旁白、独立工具、来信）之间的思考与工具调用，用户眼里的「一段工作」，只占一行。
 * `live` 是这段此刻在做什么（执行中的调用，或回合最后一段上的思考、等待）：运行时这一行说它并计这个状态的
 * 时长（起点见 `ActivityFeedback.since`），段结束原地换回 `summary` 汇总；还没有调用的段（`calls` 为空）只在
 * 运行时存在，出现旁白即被替换。`key` 取上一次中断之后的位置，所以从思考进入第一次调用、中间夹着空白正文或
 * 静默调用，都是同一段、同一行。运行中的段在收起过程时也常显。
 */
export type ActivityGroup = { kind: "activity"; key: string; index: number; calls: CallItem[]; summary: CallSummary; live: ActivityFeedback | null };
/**
 * 交付卡（一次 `present_deliverables` 一张）是回合里的一个块，不属于过程：过程收起时也常显，所以收起后它紧贴在
 * 最终回复上方。它像旁白一样切断活动段——交付是一件有结果的事，前后的调用分成两段。
 */
export type DeliverablesBlock = DeliverablesBatch;
export type TurnBlock = NarrationItem | StandaloneItem | AgentGroup | ActivityGroup | DeliverablesBlock;
/**
 * 工具组摘要：按动词归组的调用（次数与对象短语）、失败与取消数，以及这一段的产出——文件改动的增删行数之和（逐次操作相加，不是
 * 工作区净变化）与产出的图片（按出现顺序）。只在组上有，回合过程不另做汇总。问题之外的结果信号（非零退出、
 * 部分成功）仍只留在调用行。
 */
export type CallSummary = {
  verbs: VerbGroup[];
  failedCount: number;
  cancelledCount: number;
  diff: { insertions: number; deletions: number };
  images: readonly CallImage[];
};
export type FileOperation = { toolCallId: string; change: FileChange };
/**
 * 一个文件在这一回合的最终去向：`net` 是从回合起点算起的净变化（取最后一次操作那一份），
 * `status` 按第一次操作定（本回合新建又改过几次，仍是新建）；`operations` 是过程，降一层才看。
 */
export type ChangedFile = { path: string; status: FileChange["status"]; net: NetChange; operations: FileOperation[] };
/**
 * `totals` 是各文件净变化之和（同一文件改两次只按最终结果计一次）。改动卡只展示这一个口径，
 * 逐次操作的累计只留在活动段摘要（见 `CallSummary.diff`）。
 */
export type ChangesCard = {
  kind: "changes"; files: ChangedFile[]; totals: { insertions: number; deletions: number }; callIndexes: number[];
};
export type StandaloneReportCard = { kind: StandaloneReportKind; index: number; part: TransportToolCallPart };
export type ReportCard = ChangesCard | StandaloneReportCard;
export type AnswerItem = { index: number; part: TransportTextPart };
export type TurnLayout = {
  /** 直接引用 canonical parts，供下一版复用未变区间；不反向还原 AUI content。 */
  parts: readonly TransportMessagePart[];
  phase: TurnPhase;
  /** Compact introduction before prose/tools. Derived presentation only, not a model execution phase. */
  intro: "waiting" | null;
  blocks: TurnBlock[];
  /** 过程里的全部条目（标题据此判断能否展开）。 */
  process: { items: ProcessItem[] };
  /**
   * 报告卡（改动、配置提议）是这一回合的报告，只在落定后出现，与过程默认收起同一刻：它排在回复之后，运行中
   * 出现会被之后的过程一路往下推，挂起时出现又会在唤醒时消失。运行中每次操作的那一行就是反馈。交付卡不在这里，
   * 它是 `blocks` 里的块（见 `DeliverablesBlock`）。
   */
  reports: ReportCard[];
  /**
   * 这一回合最后一次成功的 `offer_next_step`（同一回合多次调用只认最后一次），展示数据在这里解析一次。这里只说
   * 「有这个建议」；画成可点卡片还是过期痕迹（会话最后一条回复、Run 正常完成才可点）由回合组件按消息位置与结局
   * 判断，不存状态。
   */
  nextStep: { index: number; part: TransportToolCallPart; offer: NextStepOffer } | null;
  /**
   * 这一回合的 `start_session`（静默调用，调用行只在失败时出现）合成的一张提议卡，画在回复下方、各阶段都常显
   * （见 `collectSessionProposals`）；没有提议时为空数组。
   */
  proposals: SessionProposalEntry[];
  /**
   * 这一回合因需要登录而失败的 MCP 服务（按服务去重），合成回复下方的一张需要登录卡，各阶段都常显：调用行收在过程里，
   * 过程收起时用户也得看得到要去登录（见 `collectMCPSignIns`）；没有时为空数组。
   */
  signIns: readonly MCPSignInEntry[];
  /** 「这条回复」的正文：有最终回复时只是它，否则是全部非空正文（复制回复、复制为 Markdown 都取这一份）。 */
  answer: AnswerItem[];
  hasFinalReply: boolean;
  defaultProcessOpen: boolean;
  /** Run 没有正常完成的结局：回复后有一行未完成提示，失败时还有错误条。渲染与估高共用，不各自判断结局。 */
  stopped: "failed" | "cancelled" | null;
  /** 这一回合里在等终端批准的调用 id（`approvalCallIds`）：活动段据此说「待审批」，调用行据此标「待审批」。 */
  approvals: ReadonlySet<string>;
};

/** 回复正文的 Markdown 源文（各段之间空一行），无正文时为空串。 */
export function turnAnswerMarkdown(layout: Pick<TurnLayout, "answer">): string {
  return layout.answer.map((item) => item.part.text).join("\n\n");
}

export function callTitle(part: TransportToolCallPart): string { return toolHeading(part.toolName, part.args).title; }
export function callVerb(part: TransportToolCallPart): string { return toolVerb(part.toolName); }
export function isUnfinished(part: TransportToolCallPart): boolean { return part.status === "pending" || part.status === "running"; }
export function visibleCall(part: TransportToolCallPart): boolean {
  return part.presentation !== "quiet" || part.status === "failed" || part.status === "cancelled"
    || Boolean(part.background) || toolResultSignal(part.displayData) !== null;
}

/**
 * 工具组摘要里的生命周期问题。结果信号（非零退出、部分成功等）只留在调用行：`grep` 无匹配、探测可选
 * 目录都会非零退出，Agent 读到结果后自行处理，汇总上浮只会把常态写成异常；Run 的结局由回合标题表达。
 */
export function describeCallProblems(summary: CallSummary): string | null {
  return [
    summary.failedCount ? `${summary.failedCount} 个失败` : null,
    summary.cancelledCount ? `${summary.cancelledCount} 个取消` : null,
  ].filter(Boolean).join(" · ") || null;
}

export function describeAgentGroup(group: AgentGroup): { senders: string; failed: number } {
  const senders = [...new Set(group.messages.map(({ part }) => part.source.name))].join("、");
  const failed = group.messages.filter(({ part }) => part.source.report?.status === "failed").length;
  return { senders, failed };
}

/** 同一动词至多几次调用时写出对象；再多就是噪音，改写次数。 */
const MENTION_LIMIT = 2;
/** 组头至多写几类动词，其余并入「等 N 类」：写出对象后一类就可能很长，两类保证一行（估高按一行算）。 */
const VERB_GROUP_LIMIT = 2;

/**
 * 工具组头的摘要：让用户不展开就知道这段碰了什么。同一动词调用不超过两次且每次都取得到短语时写出对象
 * （`读取文件 auth.py、db.py`；写了意图的直接写意图，`查看配置项`），否则写次数（只有一次又取不到对象时
 * 只写动词）。动词按首次出现排列：运行中次数一直在涨，按次数排会让已显示的类别来回换位。
 */
export function describeVerbGroups(summary: CallSummary): string {
  const shown = summary.verbs.slice(0, VERB_GROUP_LIMIT).map(describeVerbGroup).join("，");
  return shown + (summary.verbs.length > VERB_GROUP_LIMIT ? ` 等 ${summary.verbs.length} 类` : "");
}

function describeVerbGroup({ label, count, mentions }: VerbGroup): string {
  const named = mentions.filter((mention): mention is ToolMention => mention !== null);
  if (count > MENTION_LIMIT || named.length < count) return count === 1 ? label : `${label} ${count} 次`;
  const texts = [...new Set(named.map((mention) => mention.text))].join("、");
  return named[0].standalone ? texts : `${label} ${texts}`;
}

/** Summaries count calls, not files/steps. Control calls can expose errors without pretending to be work. */
export function summarizeCalls(calls: readonly CallItem[]): CallSummary {
  const verbs = new Map<string, VerbGroup>();
  let failedCount = 0, cancelledCount = 0, insertions = 0, deletions = 0;
  const images: CallImage[] = [];
  for (const { part } of calls) {
    if (part.presentation !== "quiet") {
      const label = callVerb(part);
      const group = verbs.get(label) ?? verbs.set(label, { label, icon: toolIconName(part.toolName), count: 0, mentions: [] }).get(label)!;
      group.count++;
      if (group.mentions.length < MENTION_LIMIT) group.mentions.push(toolMention(part.toolName, part.args));
    }
    if (part.status === "failed") failedCount++;
    else if (part.status === "cancelled") cancelledCount++;
    if (part.displayData?.kind === CHANGES_KIND) {
      for (const change of readFileChanges(part.displayData.changes)) { insertions += change.insertions; deletions += change.deletions; }
    }
    images.push(...callImages(part.displayData));
  }
  return { verbs: [...verbs.values()], failedCount, cancelledCount, diff: { insertions, deletions }, images };
}

/**
 * Stable ordered slots are independent of outcome and subsequent tools; no text ever migrates between parents.
 * 正文是否属于过程取决于 Run 结局（见 `NarrationItem.inProcess`）：结局到达时只改变它随不随过程开合，槽位不动。
 */
export function projectTurn(parts: readonly TransportMessagePart[], phase: TurnPhase, outcome?: TransportOutcome | null, previous?: TurnLayout | null, activity: TransportActivity | null = null, background: readonly BackgroundTaskEntry[] = [], approvals: ReadonlySet<string> = NO_APPROVALS): TurnLayout {
  const hasFinalReply = outcome?.status === "completed" && parts.some((part) => part.type === "text" && part.finalReply && part.text.trim());
  const blocks: TurnBlock[] = [], items: ProcessItem[] = [];
  const answer: AnswerItem[] = [], reports: ReportCard[] = [];
  const changes: CallItem[] = [];
  const proposalCalls: { index: number; part: TransportToolCallPart }[] = [];
  const previousReports = new Map(previous?.reports.flatMap(card => card.kind === "changes" ? [] : [[card.index, card] as const]));
  // 交付卡要先看完整个回合（后来重交的成果从前一张卡里去掉），再在调用的位置插进块序列。
  const batches = new Map(collectDeliverableBatches(parts.flatMap((part, index) => part.type === "tool-call" && part.deliverables?.length ? [{ index, part }] : []))
    .map((batch) => [batch.index, reuseBatch(batch, previous)] as const));
  let group: ActivityGroup | null = null;
  // 中间只隔空白正文仍算相邻。
  let agents: AgentGroup | null = null;
  // 当前活动段从哪里开始：上一次中断之后的位置，段的身份取它（见 `ActivityGroup`）。
  let segmentStart = 0;
  let nextStep: TurnLayout["nextStep"] = null;
  for (const [index, part] of parts.entries()) {
    if (part.type !== "agent-message" && (part.type !== "text" || part.text.trim())) agents = null;
    if (part.type === "text") {
      // 纯空白正文不显示，也不切断前后的活动段（模型常在调用前吐一个换行）。
      if (!part.text.trim()) continue;
      group = null;
      segmentStart = index + 1;
      const item: NarrationItem = { kind: "narration", index, part, inProcess: Boolean(outcome) && !part.finalReply };
      blocks.push(item);
      if (!hasFinalReply || part.finalReply) answer.push({ index, part });
      if (item.inProcess) items.push(item);
    } else if (part.type === "tool-call") {
      const batch = batches.get(index);
      if (batch) {
        group = null;
        segmentStart = index + 1;
        blocks.push(batch);
        continue;
      }
      if (part.presentation === "standalone") {
        group = null;
        segmentStart = index + 1;
        const kind = part.displayData?.kind;
        if (STANDALONE_REPORT_KINDS.includes(kind as StandaloneReportKind)) {
          const old = previousReports.get(index);
          reports.push(old?.part === part ? old : { kind: kind as StandaloneReportKind, index, part });
          // 落定后它就是报告区里的卡，不再在过程里占一行；落定前报告区不显示（见 `reports`），仍是过程里的一行。
          if (phase === "settled") continue;
        }
        const item: StandaloneItem = { kind: "standalone", index, part, live: false };
        blocks.push(item);
        items.push(item);
        continue;
      }
      if (!group) { group = { kind: "activity", key: `interval:${segmentStart}`, index, calls: [], summary: summarizeCalls([]), live: null }; blocks.push(group); }
      const item: CallItem = { kind: "call", index, part };
      if (visibleCall(part)) { group.calls.push(item); items.push(item); }
      const kind = part.displayData?.kind;
      if (kind === CHANGES_KIND) changes.push(item);
      else if (kind === SESSION_PROPOSAL_KIND) proposalCalls.push(item);
      else if (kind === NEXT_STEP_KIND) {
        if (previous?.nextStep?.part === part) nextStep = previous.nextStep;
        else {
          const offer = readNextStepOffer(part.displayData);
          if (offer) nextStep = { index, part, offer };
        }
      }
    } else {
      group = null;
      segmentStart = index + 1;
      if (part.type === "agent-message") {
        if (!agents) { agents = { kind: "agents", index, messages: [] }; blocks.push(agents); }
        agents.messages.push({ index, part });
      }
    }
  }
  // 只有当前回复在运行或挂起时才有「正在做」：继承或历史里未结束的调用不是。
  const board = new Set(background.map(entry => entry.toolCallId));
  const active = phase !== "settled";
  // 独立工具在执行、或有等你操作的卡片时，它们自己那一行说状态，活动段不再说无归属的状态。
  const owned = blocks.some(block => block.kind === "standalone" && (block.part.awaitingUser || active && executingInForeground(block.part, board, approvals)));
  // 正文真的在流：末尾是一段输出中的非空正文（不看块，块尾的旁白可能是上一步说完的）。
  const tail = parts.at(-1);
  const proseStreaming = tail?.type === "text" && tail.status === "running" && tail.text.trim() !== "";
  const unowned = active && !owned ? unownedActivity(activity, background, proseStreaming) : null;
  // 无归属的状态只归最后一段；回合末尾不是活动段时（刚说完旁白、独立工具刚结束）补一个还没有调用的段承载它。
  if (unowned && blocks.at(-1)?.kind !== "activity") {
    blocks.push({ kind: "activity", key: `interval:${segmentStart}`, index: parts.length, calls: [], summary: summarizeCalls([]), live: null });
  }
  const last = blocks.at(-1);
  // 只比较 canonical part 身份、槽位与段状态；正文追加不重建活动段、摘要或文件聚合。
  const previousGroups = new Map(previous?.blocks.filter(block => block.kind === "activity").map(block => [block.key, block]));
  const previousAgents = new Map(previous?.blocks.filter(block => block.kind === "agents").map(block => [block.index, block]));
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.kind === "agents") {
      const old = previousAgents.get(block.index);
      if (old && old.messages.length === block.messages.length && old.messages.every((item, j) => item.part === block.messages[j].part)) blocks[i] = old;
      continue;
    }
    if (block.kind === "standalone") {
      block.live = active && executingInForeground(block.part, board, approvals);
      continue;
    }
    if (block.kind !== "activity") continue;
    block.live = active ? segmentActivity(block.calls.map(call => call.part), board, block === last ? unowned : null, approvals) : null;
    const old = previousGroups.get(block.key);
    if (old && old.index === block.index && sameLive(old.live, block.live) && old.calls.length === block.calls.length && old.calls.every((call, j) => call.index === block.calls[j].index && call.part === block.calls[j].part)) {
      blocks[i] = old;
    } else block.summary = summarizeCalls(block.calls);
  }
  hoistDeliverablesAboveReply(blocks);
  if (changes.length) {
    const old = previous?.reports.find(card => card.kind === "changes");
    const card = old?.kind === "changes" && sameCalls(old.callIndexes, changes, previous) ? old : aggregateChanges(changes);
    // 只改了工作区外的文件（如会话临时目录）时没有改动卡。
    if (card.files.length) reports.unshift(card);
  }
  // Any tool (including a hidden wait) ends the first-output introduction. A later silent model
  // request is not observable here, so it must not be inferred from the absence of visible cards.
  const intro = phase === "running" && !outcome && parts.every((part) => part.type === "text" && !part.text.trim())
    ? "waiting" : null;
  const reported = phase !== "settled" ? NO_REPORTS
    : previous?.reports.length === reports.length && reports.every((card, i) => card === previous.reports[i]) ? previous.reports : reports;
  const collected = collectSessionProposals(proposalCalls, previous?.proposals);
  const proposals = previous?.proposals.length === collected.length && collected.every((entry, i) => entry === previous.proposals[i]) ? previous.proposals : collected;
  const signIns = collectMCPSignIns(parts, previous?.signIns);
  return { parts, phase, intro, blocks, process: { items }, reports: reported, nextStep, proposals, signIns, answer, hasFinalReply,
    defaultProcessOpen: !hasFinalReply, stopped: outcome?.status === "failed" || outcome?.status === "cancelled" ? outcome.status : null, approvals };
}

/**
 * 渲染和虚拟估高共用：正在做的事常显（运行中的活动段与独立工具、等你操作的调用），其余过程遵循用户开合——
 * 运行中收起过程不能把唯一说「在做什么」的那一行也藏起来。需要用户决定的工具一律是独立工具（后端
 * `test_tool_registry_display_guard.py` 守着），所以只有独立块要看 `awaitingUser`——收在工具组里的调用会被
 * 折叠的组藏住，不能承载等待。
 */
export function visibleTurnBlock(block: TurnBlock, open: boolean): boolean {
  if (block.kind === "deliverables") return true;
  if (block.kind === "narration") return open || !block.inProcess;
  if (block.kind === "agents") return true;
  if (block.kind === "standalone") return open || block.live || block.part.awaitingUser;
  return block.live !== null || block.calls.length > 0 && open;
}

/**
 * 交付卡排在最终回复之上：模型先交付、再写答案时（提示词要求的顺序）它本来就在那里；把答案和交付写进同一条回复时，
 * 调用排在答案正文之后，落定后（有了最终回复的标记）把它提到第一段最终回复之前，多张保持原顺序。运行中不移动——
 * 那时还不知道哪段是最终回复。只挪块的位置，槽位（`index`）不变。
 */
function hoistDeliverablesAboveReply(blocks: TurnBlock[]): void {
  const reply = blocks.findIndex(block => block.kind === "narration" && block.part.finalReply);
  if (reply === -1) return;
  const late = blocks.filter((block, i) => i > reply && block.kind === "deliverables");
  if (!late.length) return;
  const rest = blocks.filter(block => !late.includes(block));
  rest.splice(rest.indexOf(blocks[reply]), 0, ...late);
  blocks.splice(0, blocks.length, ...rest);
}

/** 交付卡能否沿用上一版：同一槽位、同一 canonical part，且去重后留下的成果不变。 */
function reuseBatch(batch: DeliverablesBatch, previous?: TurnLayout | null): DeliverablesBatch {
  const old = previous?.blocks.find((block): block is DeliverablesBlock => block.kind === "deliverables" && block.index === batch.index);
  return old && old.part === batch.part && old.items.length === batch.items.length && old.items.every((entry, i) => entry.deliverable === batch.items[i].deliverable) ? old : batch;
}

function sameLive(left: ActivityFeedback | null, right: ActivityFeedback | null): boolean {
  return left === right || (left !== null && right !== null && left.icon === right.icon && left.label === right.label && left.animated === right.animated && left.since === right.since);
}

/** 改动聚合卡能否复用上一版：参与的调用槽位与 canonical part 身份都没变。 */
function sameCalls(oldIndexes: readonly number[], calls: readonly CallItem[], previous?: TurnLayout | null): boolean {
  return oldIndexes.length === calls.length && calls.every((call, i) => oldIndexes[i] === call.index && previous?.parts[call.index] === call.part);
}

/**
 * 按文件归并这一回合在工作区里的文件操作：身份是后端解析后的绝对路径（相对、绝对两种写法是同一个文件），
 * 工作区外的（如会话临时目录）不进卡片、只留在过程里。净变化取最后一次操作带的那一份（后端按回合起点算，
 * 前端不合并 patch），状态取第一次操作，操作历史按原顺序保留。总计由各文件的净变化相加，不累加逐次操作。
 */
export function aggregateChanges(calls: ReadonlyArray<{ index: number; part: TransportToolCallPart }>): ChangesCard {
  const files = new Map<string, ChangedFile>();
  for (const { part } of calls) {
    for (const change of readFileChanges(part.displayData?.changes)) {
      if (change.workspacePath === null) continue;
      let file = files.get(change.absolutePath);
      if (file) file.net = change.net;
      else files.set(change.absolutePath, file = { path: change.workspacePath, status: change.status, net: change.net, operations: [] });
      file.operations.push({ toolCallId: part.toolCallId, change });
    }
  }
  const totals = [...files.values()].reduce(
    (sum, file) => ({ insertions: sum.insertions + file.net.insertions, deletions: sum.deletions + file.net.deletions }),
    { insertions: 0, deletions: 0 },
  );
  return { kind: "changes", files: [...files.values()], totals, callIndexes: calls.map((call) => call.index) };
}
