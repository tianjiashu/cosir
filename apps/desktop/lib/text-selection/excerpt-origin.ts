import { QUOTE_SOURCES, type QuoteCapsule, type QuoteSource } from "@/lib/assistant/capsules";

import type { ExcerptBlock } from "./excerpt-blocks";

/**
 * 对话里的内容由自己声明出处：是什么（`source`：谁说的、终端输出、工具结果），属于哪个会话（`session`）。
 *
 * 为什么不按消息气泡推断：气泡不等于作者——回复里装着工具结果、来信和别的会话的输出，用户气泡里也可能是主人写的任务说明；
 * 同一条回复在子 Agent 详情里是别人的话，在自己的会话里才是「你说的」。两件事分别声明、各取最近的一层，所以工具卡只说
 * 「工具结果」，属于谁由线程说：
 *
 * - 线程（`Thread` 的滚动视口）声明会话；消息根节点声明回复或用户；
 * - 来信、主人交代的任务、读到的别的会话输出，两件事一起声明；
 * - 调用行与改动卡的外壳声明工具结果，新工具不用自己标；终端卡改成终端输出。
 *
 * 会话编号在这里是绝对的；「是不是当前这个会话」只在添加边界判一次（`AddToConversation.add`）。
 */
export type ExcerptOrigin = Pick<QuoteCapsule, "source" | "session" | "name">;

const SOURCE_ATTRIBUTE = "data-excerpt-source";
const SESSION_ATTRIBUTE = "data-excerpt-session";
const NAME_ATTRIBUTE = "data-excerpt-session-name";

/** 这片内容是什么，展开到它的容器上。 */
export function excerptSource(source: QuoteSource) {
  return { [SOURCE_ATTRIBUTE]: source } as const;
}

/** 这片内容属于哪个会话（名字是此刻的快照，不知道就不给），展开到它的容器上。 */
export function excerptSession(sessionId: number, name: string | undefined) {
  return { [SESSION_ATTRIBUTE]: String(sessionId), [NAME_ATTRIBUTE]: name?.trim() || undefined } as const;
}

/**
 * 选中的这些块（都在消息 `message` 里）的出处：各块一致取它，跨了几种就算这条消息的作者——一段话里夹着工具输出，
 * 说成其中哪一种都不对。没有声明过的内容不编造出处（不带 `source` 的摘录）。
 */
export function excerptOriginOf(blocks: readonly ExcerptBlock[], message: HTMLElement): ExcerptOrigin {
  const [first, ...rest] = blocks.map((block) => originOf(block.element));
  const same = first && rest.every((origin) => origin.source === first.source && origin.session === first.session);
  return same ? first : originOf(message);
}

function originOf(element: HTMLElement): ExcerptOrigin {
  const source = element.closest(`[${SOURCE_ATTRIBUTE}]`)?.getAttribute(SOURCE_ATTRIBUTE);
  const known = QUOTE_SOURCES.find((candidate) => candidate === source);
  if (!known) return {};
  const conversation = element.closest(`[${SESSION_ATTRIBUTE}]`);
  const name = conversation?.getAttribute(NAME_ATTRIBUTE);
  return {
    source: known,
    ...(conversation ? { session: conversation.getAttribute(SESSION_ATTRIBUTE)! } : {}),
    ...(name ? { name } : {}),
  };
}
