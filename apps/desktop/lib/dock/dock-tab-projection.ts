import { BrowserDockTab } from "./dock-tab";

/**
 * 标签条上此刻有哪些标签、按什么顺序（纯规则）。
 *
 * 浏览器标签的存在性只来自宿主镜像，store 的 `order` 只记位置：`order` 里已不在镜像中的浏览器标签略过；镜像里有、
 * `order` 里还没有的（Agent 新开、页面弹出）按宿主创建顺序追加到末尾。所以没有第二份「有哪些网页」的列表需要对账，
 * 也不会出现指向已关网页的幽灵标签。写入时先经它物化，新网页从此占住自己的位置。
 */
export function projectDockKeys(order: readonly string[], browserTabIds: readonly string[]): string[] {
  const live = new Set(browserTabIds);
  const kept = order.filter((key) => !BrowserDockTab.isKey(key) || live.has(key.slice(BrowserDockTab.PREFIX.length)));
  const known = new Set(kept);
  const appended = browserTabIds.map(BrowserDockTab.keyOf).filter((key) => !known.has(key));
  return appended.length === 0 && kept.length === order.length ? [...order] : [...kept, ...appended];
}

/**
 * 从 `visible` 里拿掉 `removed` 后该激活谁：原位置的下一个，没有就上一个；拿掉后为空时为 null（显示选择页）。
 * `removed` 不在 `visible` 里时回落到最后一个。
 */
export function neighborAfterRemoval(visible: readonly string[], removed: string): string | null {
  const index = visible.indexOf(removed);
  const rest = visible.filter((key) => key !== removed);
  if (rest.length === 0) return null;
  if (index < 0) return rest.at(-1) ?? null;
  return rest[Math.min(index, rest.length - 1)];
}
