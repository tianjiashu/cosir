import type { BrowserTabSummary } from "@/electron/shared/host-contract";

type TabRef = Pick<BrowserTabSummary, "tabId" | "openerId">;

/** 激活的浏览器标签在一次镜像替换后的去向。 */
export class BrowserTabFollow {
  private constructor(
    /** 改为激活这个标签；null 表示激活的标签关了、也没有来源可回，由调用方按位置回落。 */
    readonly tabId: string | null,
  ) {}

  /** 跟到页面开出的新标签，或回到关闭标签的来源。 */
  static to(tabId: string) { return new BrowserTabFollow(tabId); }
  static closed() { return new BrowserTabFollow(null); }

  /**
   * 标签列表从 `previous` 变成 `next` 后，正被看着的 `activeTabId` 该怎样（纯规则，只看当前激活的那一个）：
   *
   * - 它开出了新标签（新出现、`openerId` 指向它）：跟过去，同一次出现多个时取最后一个。
   * - 它关闭了：来源标签还在就回到来源，否则 `closed()`。
   * - 其余情况（包括它不在 `previous` 里：刚被显式激活、镜像这一刻才收到它）返回 null，不改。
   *
   * 只跟「正被看着的」标签开出的弹窗：Agent 在后台标签上点出的弹窗不会抢走用户正在看的内容。
   */
  static of(activeTabId: string, previous: readonly TabRef[], next: readonly TabRef[]): BrowserTabFollow | null {
    const shown = previous.find((tab) => tab.tabId === activeTabId);
    if (!shown) return null;
    const previousIds = new Set(previous.map((tab) => tab.tabId));
    const popup = next.findLast((tab) => tab.openerId === activeTabId && !previousIds.has(tab.tabId));
    if (popup) return BrowserTabFollow.to(popup.tabId);
    if (next.some((tab) => tab.tabId === activeTabId)) return null;
    const opener = shown.openerId;
    return opener !== null && next.some((tab) => tab.tabId === opener) ? BrowserTabFollow.to(opener) : BrowserTabFollow.closed();
  }
}
