import { CAPSULE_HEIGHT, deliverableRows, type DeliverablesBatch } from "./deliverable-layout";
import type { TransportOutcome, TransportToolCallPart } from "../contract";
import type { NextStepOffer } from "../tools/next-step-offer";
import { resolveDisclosure, processKey, activityKey, agentKey, userMessageKey, nextStepKey } from "./disclosure-store";
import { USER_MESSAGE_CLAMP_HEIGHT } from "./user-message-clamp";
import type { ThreadMessage } from "@assistant-ui/react";

import { capsuleTextToPlainText } from "@/lib/assistant/capsules";
import { IMAGE_TILE_GAP, IMAGE_TILE_SIZE } from "@/lib/image/tile-size";
import { CLAMP_TOGGLE_HEIGHT, worthClamping } from "@/lib/layout/content-clamp";
import { IMAGES_PER_ROW, shouldStackImages } from "./image-stack-policy";
import { questionCardHeight, readUserQuestionDisplay } from "@/lib/assistant/tools/user-question";
import { readConfigurationProposal } from "@/lib/configuration-proposal/proposal-display";
import { useQuestionDraftStore } from "./question-draft-store";
import { visibleTurnBlock, type AgentGroup, type TurnLayout } from "./turn-layout";
import { projectTurnHeading, TURN_HEADING_HEIGHT } from "./turn-heading";

/**
 * 按消息内容粗估虚拟列表行高（px，含行间距），只作首次测量前的初始值。
 *
 * 估计越接近真实高度，行首次挂载时虚拟列表对 scrollTop 的修正就越小：向上滚动时每条新挂载的行
 * 都会按「真实 − 估计」补偿滚动位置，固定常量（曾为 120px，而回答常见 700px 以上）会让补偿量
 * 达到数百像素，惯性滚动会因此被打断（最初在已移除的 WKWebView 宿主上观察到）。真实高度仍以测量为准，这里只逐行区分 Markdown
 * 的块类型（标题、列表、表格、代码、正文）与用户附件；过程区和工具组读取用户开合覆盖（未传 Session 时
 * 按默认值计），调用行展开体、公式与 Mermaid 不建模。正文常量用单一特性的消息在标定行宽
 * （`CALIBRATED_WIDTH`）下逐项实测得出；`width` 是行宽（停靠面板会让它变窄），每行容纳的字数按它与标定列宽之比
 * 换算——行高记忆按列宽分桶，列宽一变整桶作废、全部回到这里，所以估算也必须认列宽。还没布局、拿不到列宽时按标定列宽算。
 */
export function estimateMessageHeight(message: ThreadMessage | undefined, sessionId?: number, width?: number | null): number {
  if (!message) return ROW_GAP + ASSISTANT_CHROME;
  const scale = width ? width / CALIBRATED_WIDTH : 1;
  // 内容计算按不可变消息版本与列宽缓存；开合仍实时读取，不能缓存依赖 Session 偏好的最终高度。
  return Math.round(message.role !== "user" ? assistantHeight(message, scale, sessionId)
    : isAgentMessage(message) ? ROW_GAP + agentRowHeight(message.id, message.id, message.content.map((part) => part.type === "text" ? part.text : "").join("\n"), scale, sessionId)
      : userHeight(message, scale, sessionId));
}

/** 正文常量实测标定时的行宽，只作换算基准，不是当前对话列宽（那归 `--container-conversation`）；重新标定常量时才改。 */
const CALIBRATED_WIDTH = 736;

/** `text` 是按 `scale` 折行的正文高度，列宽变了只重算这一项。 */
const userEstimates = new WeakMap<ThreadMessage, { fixed: number; plain: string; scale: number; text: number }>();
const assistantEstimates = new WeakMap<ThreadMessage, {
  layout: TurnLayout;
  hasHeading: boolean;
  /** 正文高度按 `scale` 缓存，列宽变了清空。 */
  scale: number;
  proseHeights: Map<number, number>;
}>();

// 行容器 `pb-6`。
const ROW_GAP = 24;

// 用户消息：附件区在气泡上方右对齐、可折行；气泡最宽为列宽的 85%。
const USER_CHROME = 29;
const USER_BUBBLE_PADDING = 24;
// 气泡正文与回复同一行高（`--prose-line-height`）。
const USER_LINE_HEIGHT = 26;
const USER_LINE_UNITS = 41;
const ATTACHMENT_GAP = IMAGE_TILE_GAP;
const IMAGE_HEIGHT = IMAGE_TILE_SIZE.regular.height;
// 超过阈值时收成一叠（`ImageStack`）：错开的两层是 transform，不占布局高度，收起态与单张图同高。
const IMAGE_STACK_HEIGHT = IMAGE_HEIGHT;

/**
 * 气泡正文值得收起时（`worthClamping`，与渲染同一条规则）按开合封顶：收起高度 + 「显示全部」一行。内容部分按
 * 消息版本缓存，开合每次实时读取；是否截断以渲染测量为准，这里的行数只是估计。
 */
function userHeight(message: ThreadMessage, scale: number, sessionId?: number): number {
  let estimate = userEstimates.get(message);
  if (!estimate) {
    let text = "";
    let images = 0;
    for (const part of message.content) {
      // 文件、引用、Skill 是正文里的行内胶囊：按可读名称计入正文宽度，标签本身不占额外行。
      if (part.type === "text") text += (text ? "\n" : "") + capsuleTextToPlainText(part.text);
      else if (part.type === "image") images += 1;
    }
    const blocks: number[] = [];
    if (shouldStackImages(images)) blocks.push(IMAGE_STACK_HEIGHT);
    else if (images > 0) blocks.push(Math.ceil(images / IMAGES_PER_ROW) * (IMAGE_HEIGHT + ATTACHMENT_GAP) - ATTACHMENT_GAP);
    const hasText = text.trim().length > 0;
    const blockCount = blocks.length + (hasText ? 1 : 0);
    estimate = {
      fixed: ROW_GAP + USER_CHROME + blocks.reduce((sum, block) => sum + block, 0) + Math.max(0, blockCount - 1) * ATTACHMENT_GAP,
      plain: hasText ? text : "", scale: Number.NaN, text: 0,
    };
    userEstimates.set(message, estimate);
  }
  if (estimate.scale !== scale) {
    estimate.text = estimate.plain ? textLines(estimate.plain, USER_LINE_UNITS * scale) * USER_LINE_HEIGHT : 0;
    estimate.scale = scale;
  }
  if (estimate.text === 0) return estimate.fixed;
  if (!worthClamping(estimate.text, USER_MESSAGE_CLAMP_HEIGHT)) return estimate.fixed + USER_BUBBLE_PADDING + estimate.text;
  const open = sessionId !== undefined && resolveDisclosure(sessionId, userMessageKey(message.id), false);
  return estimate.fixed + USER_BUBBLE_PADDING + (open ? estimate.text : USER_MESSAGE_CLAMP_HEIGHT) + CLAMP_TOGGLE_HEIGHT;
}

// 来信：常量按样式类推算，未单独实测。
const AGENT_LABEL = 22;
// 应用配置的消息只画成一行小卡（`configuration-applied-row`），不按正文排版。
const AGENT_PANEL_PADDING = 20;

function isAgentMessage(message: ThreadMessage): boolean {
  return Boolean((message.metadata?.custom as { source?: unknown } | undefined)?.source);
}

/** 来信默认收起，展开的才解析正文，不做缓存。不含行间距：独立行与回合内的片段间距不同。 */
function agentRowHeight(hostId: string, id: string, text: string, scale: number, sessionId?: number): number {
  const open = sessionId !== undefined && resolveDisclosure(sessionId, agentKey(hostId, id), false);
  return AGENT_LABEL + (open ? AGENT_PANEL_PADDING + markdownHeight(text, scale) : 0);
}

function agentGroupHeight(messageId: string, group: AgentGroup, scale: number, sessionId?: number): number {
  const rows = group.messages.map(({ part }) => agentRowHeight(messageId, part.id, part.text, scale, sessionId));
  if (rows.length === 1) return rows[0];
  const open = sessionId !== undefined && resolveDisclosure(sessionId, agentKey(messageId, `group-${group.index}`), false);
  return AGENT_LABEL + (open ? rows.reduce((sum, height) => sum + PROCESS_ITEM_GAP + height, 0) : 0);
}

// 回答：脚注（操作栏及其前面的区间距）与留白；各区之间的间距。回合按 `projectTurn` 分区计高（规则与渲染
// 同源，见 `turn-layout.ts`）：过程默认按 outcome 折叠、运行中保留正文及活动摘要；等待卡与报告卡常显；正文按
// Markdown 逐块计。正文与脚注常量按 Chromium 的对话列宽实测校准，
// 区卡常量仍是按设计稿（§5.9）取的预估值。
// 脚注是一行操作条（实测 24px）；悬停显示只改透明度，始终占位。
const ASSISTANT_CHROME = 24;
const ZONE_GAP = 12;
const PROCESS_HEADER = 24;
const PROCESS_ITEM = 28;
// 活动段内段头与各调用之间是 `gap-1`（process-block）。
const PROCESS_ITEM_GAP = 4;
// Run 没有正常完成：一行未完成提示（`text-2sm`），失败时再加一条单行错误条（`py-2` + 一行）。
const PARTIAL_REPLY_LINE = 20;
const TURN_ERROR = 36;
const AWAITING_CARD = 96;
const CHANGES_CARD_CHROME = 40;
const CHANGES_FILE_ROW = 28;
// 配置提议卡：待应用时是页头 + 底栏，加每个条目一行、每个密钥槽一组输入；有结局后收成一行。
const PROPOSAL_CARD_CHROME = 120;
const PROPOSAL_ITEM_ROW = 32;
const PROPOSAL_SECRET_SLOT = 96;
const PROPOSAL_SETTLED_ROW = 44;
// 报告区内卡片之间是 `gap-2`（report-zone），整个报告区与其余块之间才是 ZONE_GAP。
const ARTIFACT_GAP = 8;
// 胶囊行间 `gap-2`。
const CAPSULE_ROW_GAP = 8;
// 交付说明：`text-sm leading-6`，按内容列宽每行约 48 个汉字宽。
const NOTE_LINE_HEIGHT = 24;
const NOTE_LINE_UNITS = 48;
function deliverablesHeight(card: DeliverablesBatch, scale: number): number {
  const { tileRows, cardHeight, capsuleRows } = deliverableRows(card);
  const sections = [
    card.note ? textLines(card.note, NOTE_LINE_UNITS * scale) * NOTE_LINE_HEIGHT : 0,
    cardHeight,
    tileRows * IMAGE_TILE_SIZE.regular.height + Math.max(0, tileRows - 1) * IMAGE_TILE_GAP,
    capsuleRows * CAPSULE_HEIGHT + Math.max(0, capsuleRows - 1) * CAPSULE_ROW_GAP,
  ].filter((height) => height > 0);
  // 说明、方块区与胶囊区之间是 gap-2（deliverables-card）。
  return sections.reduce((sum, height) => sum + height, 0) + Math.max(0, sections.length - 1) * CAPSULE_ROW_GAP;
}

// 另开会话卡：表头一行，每行按待开始的提议计（标题、两行预览与按钮行）；已处理的单行更矮，由首次测量修正。
const PROPOSALS_HEADER = 37;
const PROPOSAL_ROW = 110;
/** 需要登录卡：标题行 + 底栏，每个服务一行（与 `MCPSignInCard` 的样式对应）。 */
const SIGN_IN_CHROME = 80;
const SIGN_IN_ROW = 40;

// 下一步建议：已落定的回合按过期痕迹计（一行 `leading-6`，展开为回顾与选项列表，块间 `gap-2`）。最后一条回复
// 上是可点的卡片，估算拿不到消息位置，按痕迹计、由首次测量修正——只有这一条行会差。
const NEXT_STEP_ROW = 24;
const NEXT_STEP_GAP = 8;
function nextStepHeight(offer: NextStepOffer, open: boolean, scale: number): number {
  if (!open) return NEXT_STEP_ROW;
  return NEXT_STEP_ROW + NEXT_STEP_GAP + textLines(offer.recap, NOTE_LINE_UNITS * scale) * NOTE_LINE_HEIGHT
    + NEXT_STEP_GAP + offer.replies.length * NEXT_STEP_ROW;
}

/** 等你操作的调用就地画成卡片：提问卡片随当前那一题的选项数变化，其余等待卡是固定的一两行。 */
function awaitingHeight(part: TransportToolCallPart, sessionId?: number): number {
  const display = readUserQuestionDisplay(part.displayData);
  if (!display) return AWAITING_CARD;
  const index = sessionId === undefined ? 0 : useQuestionDraftStore.getState().sessions[sessionId]?.[part.toolCallId]?.index ?? 0;
  return questionCardHeight(display.questions[Math.min(index, display.questions.length - 1)]);
}

function assistantHeight(message: ThreadMessage, scale: number, sessionId?: number): number {
  let estimate = assistantEstimates.get(message);
  if (!estimate) {
    const outcome = (message.metadata?.custom?.outcome ?? null) as TransportOutcome | null;
    const layout = message.metadata.custom.turnLayout as TurnLayout;
    estimate = { layout, hasHeading: projectTurnHeading(layout, outcome) !== null, scale, proseHeights: new Map() };
    assistantEstimates.set(message, estimate);
  }
  if (estimate.scale !== scale) {
    estimate.proseHeights.clear();
    estimate.scale = scale;
  }
  const { layout, hasHeading, proseHeights } = estimate;
  const open = sessionId === undefined ? layout.defaultProcessOpen : resolveDisclosure(sessionId, processKey(message.id), layout.defaultProcessOpen);
  const blocks: number[] = [];
  if (hasHeading) blocks.push(TURN_HEADING_HEIGHT);
  for (const block of layout.blocks) {
    if (!visibleTurnBlock(block, open)) continue;
    if (block.kind === "narration") {
      let height = proseHeights.get(block.index);
      if (height === undefined) {
        height = markdownHeight(block.part.text, scale);
        proseHeights.set(block.index, height);
      }
      blocks.push(height);
    } else if (block.kind === "agents") {
      blocks.push(agentGroupHeight(message.id, block, scale, sessionId));
    } else if (block.kind === "deliverables") {
      blocks.push(deliverablesHeight(block, scale));
    } else if (block.kind === "standalone") {
      blocks.push(block.part.awaitingUser ? awaitingHeight(block.part, sessionId) : PROCESS_ITEM);
    } else {
      const groupOpen = sessionId !== undefined && resolveDisclosure(sessionId, activityKey(message.id, block.key), false);
      blocks.push(PROCESS_HEADER + (groupOpen ? block.calls.length : 0) * (PROCESS_ITEM_GAP + PROCESS_ITEM));
    }
  }
  if (layout.stopped) blocks.push(PARTIAL_REPLY_LINE);
  if (layout.stopped === "failed") blocks.push(TURN_ERROR);
  if (layout.reports.length) {
    const cards = layout.reports.map((card) => card.kind === "changes" ? CHANGES_CARD_CHROME + card.files.length * CHANGES_FILE_ROW
      : proposalCardHeight(card.part));
    blocks.push(cards.reduce((sum, height) => sum + height, 0) + (cards.length - 1) * ARTIFACT_GAP);
  }
  if (layout.proposals.length) blocks.push(PROPOSALS_HEADER + layout.proposals.length * PROPOSAL_ROW);
  if (layout.signIns.length) blocks.push(SIGN_IN_CHROME + layout.signIns.length * SIGN_IN_ROW);
  if (layout.nextStep && layout.phase === "settled") {
    const key = nextStepKey(layout.nextStep.part.toolCallId);
    blocks.push(nextStepHeight(layout.nextStep.offer, sessionId !== undefined && resolveDisclosure(sessionId, key, false), scale));
  }
  if (layout.intro) return ROW_GAP + blocks.reduce((sum, block) => sum + block, 0) + Math.max(0, blocks.length - 1) * ZONE_GAP;
  return ROW_GAP + ASSISTANT_CHROME + blocks.reduce((sum, block) => sum + block + ZONE_GAP, 0);
}


// Markdown：镜像 `styles/markdown.css` 的正文排版（字号 16px、行高 `--prose-line-height` 26px、块间距
// `--prose-gap` 12px），改排版时同步这里。只供虚拟列表首次布局，之后按实测修正，所以是近似值。
const BLOCK_GAP = 12;
const PROSE_LINE_HEIGHT = 26;
const PROSE_LINE_UNITS = 43;
// 标题：行高（字号 × 1.4）加上边距超出块间距的部分（上边距 1.25em）。
const HEADING_HEIGHTS = [45, 39, 33, 30, 30, 30];
const HEADING = /^\s*(#{1,6})\s/;
// 列表项：正文行高加项距（0.25em）。
const LIST_ITEM_HEIGHT = 30;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
// 表格：单行的行高，之后每多折一行加一个正文行（`text-sm`）。宽度单位是 15px 的全角字，每列左右内边距共 32px。
const TABLE_ROW_HEIGHT = 39;
const TABLE_LINE_HEIGHT = 22;
const TABLE_LINE_UNITS = 49;
const TABLE_CELL_PADDING_UNITS = 2.1;
// 列宽下限 5.5rem（`markdown.css` 的 `[data-table-cell-content]`）。
const TABLE_COLUMN_FLOOR_UNITS = 5.9;
// 单元格里不占宽度的 Markdown 记号：链接只留文字，去掉行内代码与强调的标记。
const TABLE_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const TABLE_MARKS = /[`*]/g;
const TABLE_CHROME = 3;
const TABLE_ROW = /^\s*\|/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{3,}/;
// 代码块按 Chromium 实测：对话里的代码块由应用画（conversation-code-block.tsx），固定部分是边框加上下内边距，每行 22px（`--text-code--line-height`）。
// 长行折行，行号与内边距之外每行约 78 个等宽字符，按 `textLines` 的半角宽度折成单位。
const CODE_LINE_HEIGHT = 22;
const CODE_BLOCK_CHROME = 58;
const CODE_LINE_UNITS = 43;

/** 块间距只在块与块之间（`markdown.css` 的 `> :not(:last-child)`），最后一块之后没有。 */
function markdownHeight(text: string, scale: number): number {
  const lineUnits = PROSE_LINE_UNITS * scale;
  let height = 0;
  let codeLines = -1;
  let tableRows: string[] = [];
  const closeTable = () => {
    if (tableRows.length > 0) height += tableHeight(tableRows, scale);
    tableRows = [];
  };
  for (const block of text.split(/\n{2,}/)) {
    for (const line of block.split("\n")) {
      if (line.trimStart().startsWith("```")) {
        if (codeLines < 0) codeLines = 0;
        else {
          height += CODE_BLOCK_CHROME + codeLines * CODE_LINE_HEIGHT;
          codeLines = -1;
        }
        continue;
      }
      if (codeLines >= 0) {
        codeLines += textLines(line, CODE_LINE_UNITS * scale);
        continue;
      }
      if (TABLE_ROW.test(line)) {
        if (!TABLE_DIVIDER.test(line)) tableRows.push(line);
        continue;
      }
      closeTable();
      const heading = HEADING.exec(line);
      if (heading) height += HEADING_HEIGHTS[heading[1].length - 1];
      else if (LIST_ITEM.test(line)) height += LIST_ITEM_HEIGHT + (textLines(line, lineUnits) - 1) * PROSE_LINE_HEIGHT;
      else height += textLines(line, lineUnits) * PROSE_LINE_HEIGHT;
    }
    closeTable();
    if (codeLines < 0) height += BLOCK_GAP;
  }
  // 循环在每块之后都加了间距，退掉最后一块的；停在未闭合的代码块里时（流式中）最后一块没加，补上这个代码块。
  if (codeLines > 0) height += CODE_BLOCK_CHROME + codeLines * CODE_LINE_HEIGHT;
  else if (codeLines < 0) height -= BLOCK_GAP;
  return height;
}

/**
 * 表格高度：单元格都折行（`markdown.css`），一行的高度由折得最多的单元格决定。列宽近似浏览器的自动布局：每列先给下限
 * （内容宽与定值取小），剩下的按各列还差多少分；下限都放不下时表格横向滚动，各列就是下限。
 */
function tableHeight(rows: string[], scale: number): number {
  const cells = rows.map((row) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/)
    .map((cell) => textUnits(cell.trim().replace(TABLE_LINK, "$1").replace(TABLE_MARKS, ""))));
  const columns = cells[0].map((_, column) => {
    const content = cells.reduce((widest, row) => Math.max(widest, row[column] ?? 0), 0);
    return { content, floor: Math.min(content, TABLE_COLUMN_FLOOR_UNITS) };
  });
  const floors = columns.reduce((sum, column) => sum + column.floor, 0);
  const missing = columns.reduce((sum, column) => sum + column.content - column.floor, 0);
  const spare = TABLE_LINE_UNITS * scale - columns.length * TABLE_CELL_PADDING_UNITS - floors;
  const share = missing === 0 ? 0 : Math.min(1, Math.max(0, spare / missing));
  return cells.reduce((height, row) => {
    const lines = columns.reduce((most, { content, floor }, column) => {
      const units = row[column] ?? 0;
      return units === 0 ? most : Math.max(most, Math.ceil(units / (floor + (content - floor) * share)));
    }, 1);
    return height + TABLE_ROW_HEIGHT + (lines - 1) * TABLE_LINE_HEIGHT;
  }, TABLE_CHROME);
}

/** 一段文字的宽度：全角字符计 1 个单位，其余计 0.55。 */
function textUnits(text: string): number {
  let units = 0;
  for (const char of text) units += char.charCodeAt(0) > 0x2e7f ? 1 : 0.55;
  return units;
}

/** 折行后的行数。空行算一行。 */
function textLines(text: string, unitsPerLine: number): number {
  return text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(textUnits(line) / unitsPerLine)), 0);
}

function proposalCardHeight(part: TransportToolCallPart): number {
  const proposal = readConfigurationProposal(part.displayData);
  if (part.configurationOutcome || !proposal) return PROPOSAL_SETTLED_ROW;
  return PROPOSAL_CARD_CHROME + proposal.items.length * PROPOSAL_ITEM_ROW + proposal.secrets.length * PROPOSAL_SECRET_SLOT;
}
