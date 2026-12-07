import type { LinkTarget, LocalPathLink, WorkspaceLink } from "@/lib/links/resolve-link";

/** 图片对象：原图地址（不是缩略图），以及它是工作区或本机里的哪个文件（交付、读图等有；用户附件、截图没有）。 */
export type ImageContextTarget = { kind: "image"; src: string; file: WorkspaceLink | LocalPathLink | null };

/**
 * 右键可命中的对象：链接（网页、工作区文件、本机路径……，与点击打开的是同一个 `LinkTarget`）或图片。
 * 本机路径的链接不知道指向的是不是目录，知道的来源（交付记录）在 `directory` 里给出，条目菜单据此给胶囊与文案。
 */
export type ContextTarget = { kind: "link"; target: LinkTarget; directory?: boolean } | ImageContextTarget;

/**
 * 可点对象在挂载时把自己指向什么登记在这里，右键菜单按命中的元素取回；点击与右键用的是同一个对象，不从 DOM 文字或
 * `title` 反推。用 WeakMap 而不是 DOM 属性存对象（与 `excerpt-blocks` 同理），元素卸载后条目随之回收；DOM 上只留
 * 一个标记属性供 `closest` 查找。
 */
const targets = new WeakMap<Element, ContextTarget>();

/** 登记过对象的元素上的标记属性。 */
export const CONTEXT_TARGET_ATTRIBUTE = "data-context-target";

/**
 * 给可点对象的 ref：挂载时登记、打上标记。对象每次渲染都可能是新的（解析结果），登记随之覆盖。
 * 用法：`<a ref={contextTargetRef({ kind: "link", target })} …>`。
 */
export function contextTargetRef(target: ContextTarget): (element: Element | null) => void {
  return (element) => {
    if (!element) return;
    targets.set(element, target);
    element.setAttribute(CONTEXT_TARGET_ATTRIBUTE, "");
  };
}

/** 右键命中的对象：从事件目标往上找最近的登记元素；不在任何登记元素里时为 null。 */
export function contextTargetAt(node: EventTarget | null): ContextTarget | null {
  const element = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  const owner = element?.closest(`[${CONTEXT_TARGET_ATTRIBUTE}]`);
  return owner ? targets.get(owner) ?? null : null;
}
