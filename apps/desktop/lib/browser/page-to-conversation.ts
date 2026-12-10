import type { BrowserPageAction } from "@/electron/shared/host-contract";
import type { QuoteCapsule } from "@/lib/assistant/capsules";
import type { ConversationImage, ConversationItem } from "@/lib/assistant/composer/conversation-item";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";

/**
 * 网页交给对话的东西怎么写成 `ConversationItem`：面板工具栏（截图、网址）与网页右键菜单（选中文字、截图，经宿主
 * `browser.onPageAction` 推来）共用这一份，两条入口加进输入框的形状一致。
 *
 * - 文字是出处为网页的摘录（`source: "web"`，带页面网址），模型与摘录条据此说明来自哪个站点。
 * - 网址本身也是一条网页摘录：正文是页面标题（没有标题时是网址），网址作出处——它是「这个页面」，不是要打开的文件。
 * - 两者的正文都是网页给的、不限长的纯文本（选中的字、`document.title`），都经摘录边界 `excerptDocument` 按纯文本
 *   裁到上限；绕过它的超长摘录会让整条消息在发送时被后端拒绝。
 * - 截图是宿主按图片上限压好的 JPEG data URL，作为图片附件加入。
 */

/** 网页截图加入后的附件名。 */
const PAGE_SCREENSHOT_NAME = "网页截图.jpg";

/** 网页里选中的文字；没有可摘录的文字时为 null。 */
export function webQuote(text: string, url: string): QuoteCapsule | null {
  const excerpt = excerptDocument([{ kind: "text", text }]);
  return excerpt === null ? null : { kind: "quote", text: excerpt, source: "web", url };
}

/** 当前页面的网址：正文是标题，出处是网址。标签总有地址（至少 `about:blank`），正文不会为空。 */
export function pageAddressQuote(url: string, title: string): QuoteCapsule {
  return { kind: "quote", text: excerptDocument([{ kind: "text", text: title.trim() || url }]) ?? url, source: "web", url };
}

export function pageScreenshot(dataUrl: string): ConversationImage {
  return { kind: "image", src: dataUrl, name: PAGE_SCREENSHOT_NAME };
}

/** 网页右键菜单推来的动作；选中的文字为空白时为 null。 */
export function pageActionItem(action: BrowserPageAction): ConversationItem | null {
  return action.kind === "quote" ? webQuote(action.text, action.url) : pageScreenshot(action.dataUrl);
}
