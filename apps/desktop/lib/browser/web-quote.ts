import type { QuoteCapsule } from "@/lib/assistant/capsules";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";

/**
 * 网页里选中的文字（网页右键菜单的「摘录」，经宿主 `browser.onPageQuote` 推来）换成出处为网页的摘录：带页面网址，模型与
 * 摘录条据此说明来自哪个站点；按纯文本原样收。没有可摘录的文字时为 null。
 */
export function webQuote(text: string, url: string): QuoteCapsule | null {
  const excerpt = excerptDocument([{ kind: "text", text }]);
  return excerpt === null ? null : { kind: "quote", text: excerpt, source: "web", url };
}
