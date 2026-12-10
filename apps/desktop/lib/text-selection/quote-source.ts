import type { QuoteCapsule, QuoteSource, RefCapsule } from "@/lib/assistant/capsules";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";
import { refDescription, refLocatorText, refName } from "@/lib/workspace-references/ref-capsule";

/**
 * 这个会话里的内容要不要标：回复、我的消息、工具结果不标——刚从眼前的对话里选的，用户自己知道，标了也点不回去，只占
 * 原文的位置。新增一种 `QuoteSource` 时类型检查会要求在这里定说法，或明确写 null。
 */
const OWN_SOURCE_LABELS: Record<QuoteSource, string | null> = {
  reply: null,
  user: null,
  tool: null,
  terminal: "终端输出",
  web: "网页",
};

/**
 * 摘录出处给用户看的说法（输入框摘录条与对话框标题、已发送消息里的引文块共用），不必标时为 null：来自文件为
 * `a.py · L12–14`，悬停给完整路径；来自网页为站点，悬停给完整网址；来自别的会话为它的名字（点它打开那个会话，是什么不再
 * 细说）；其余按 `OWN_SOURCE_LABELS`，早先不记出处的不标。
 * 模型看到的出处由后端 `QuoteCapsule.model_source` 另写，种类与会话编号都写明：模型靠它分清是谁说的，原话也可能已不在
 * 上下文里。两边各说各的话，`source` 取值同一份。
 */
export function quoteSourceLabel(quote: QuoteCapsule): { label: string; title?: string } | null {
  if (quote.path !== undefined) {
    const ref: RefCapsule = { kind: "ref", path: quote.path, lines: quote.lines, page: quote.page };
    return { label: `${refName(ref)}${refLocatorText(ref) ?? ""}`, title: refDescription(ref) };
  }
  if (quote.source === undefined) return null;
  if (quote.session !== undefined) {
    const name = sessionDisplayTitle(quote.name ?? "");
    return { label: name, title: name };
  }
  const label = (quote.url ? webHost(quote.url) : null) ?? OWN_SOURCE_LABELS[quote.source];
  return label === null ? null : { label, title: quote.url };
}

function webHost(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    // 网址来自网页右键时宿主给的地址，不合法时退回「网页」，不显示一段看不懂的文字。
    return null;
  }
}
