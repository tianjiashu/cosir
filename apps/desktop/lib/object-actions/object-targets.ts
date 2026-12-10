import type { LinkTarget, LocalPathLink, WorkspaceLink } from "@/lib/links/resolve-link";

/**
 * 图片对象：原图地址（不是缩略图）、名字（作为图片加进对话时的附件名；没有文件的图片另存为时经 `imageFileName` 成为文件名），以及它是工作区或本机里的
 * 哪个文件（交付、读图等有；用户附件、截图没有）。
 */
export type ImageObjectTarget = { kind: "image"; src: string; name: string; file: WorkspaceLink | LocalPathLink | null };

/**
 * 应用里的一个「东西」：链接（网页、工作区文件、本机路径……，与点击打开的是同一个 `LinkTarget`）或图片。右键菜单、
 * 悬停「⋯」与拖动都从它出发，能做什么只由 `ObjectActions` 决定。
 * 本机路径的链接不知道指向的是不是目录，知道的来源（交付记录）在 `directory` 里给出，条目菜单据此给胶囊与文案。
 */
export type ObjectTarget = { kind: "link"; target: LinkTarget; directory?: boolean } | ImageObjectTarget;

/**
 * 可点对象在挂载时把自己指向什么登记在这里，右键菜单（`ObjectContextMenu`）按命中的元素取回；点击与右键用的是同一个
 * 对象，不从 DOM 文字或 `title` 反推。用 WeakMap 而不是 DOM 属性存对象（与 `excerpt-blocks` 同理），元素卸载后条目随之回收；DOM 上只留
 * 一个标记属性供 `closest` 查找。
 */
const targets = new WeakMap<Element, ObjectTarget>();

/** 登记过对象的元素上的标记属性。 */
const OBJECT_TARGET_ATTRIBUTE = "data-object-target";

/**
 * 给可点对象的 ref：挂载时登记、打上标记。对象每次渲染都可能是新的（解析结果），登记随之覆盖。
 * 用法：`<a ref={objectTargetRef({ kind: "link", target })} …>`。
 */
export function objectTargetRef(target: ObjectTarget): (element: Element | null) => void {
  return (element) => {
    if (!element) return;
    targets.set(element, target);
    element.setAttribute(OBJECT_TARGET_ATTRIBUTE, "");
  };
}

/** 右键命中的对象：从事件目标往上找最近的登记元素；不在任何登记元素里时为 null。 */
export function objectTargetAt(node: EventTarget | null): ObjectTarget | null {
  const element = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  const owner = element?.closest(`[${OBJECT_TARGET_ATTRIBUTE}]`);
  return owner ? targets.get(owner) ?? null : null;
}
