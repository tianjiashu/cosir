import { browserError } from "../errors";
import { actionable, callOn, element, evaluate, mutateOn, onNode } from "./element";
import { certainNoEffect, type BrowserOperation } from "../operation";
import type { ScrollDirection } from "../params";

/**
 * 在页面里执行的固定函数（滚动、选中字段内容、选择下拉项）与用它们实现的动作。函数体是本模块里写死的字符串，
 * 不对外开放任意脚本；约定返回空串表示成功，否则是问题说明。
 */

/**
 * 从元素往上找最近的可滚动区域（含自身），找不到就滚整页。`behavior: "instant"` 绕过页面的平滑滚动：
 * 否则滚动异步进行，立刻比较位置会误判为滚不动。
 */
const SCROLL_AREA = `function (direction) {
  // 按方向取轴：左右滚横轴（overflowX / scrollWidth / scrollLeft），上下滚纵轴；两轴的判定规则相同。
  const sideways = direction === "left" || direction === "right";
  const forward = direction === "down" || direction === "right";
  const overflow = (node) => getComputedStyle(node)[sideways ? "overflowX" : "overflowY"];
  const extent = (node) => sideways ? node.scrollWidth > node.clientWidth : node.scrollHeight > node.clientHeight;
  const offset = (node) => sideways ? node.scrollLeft : node.scrollTop;
  const scrollable = (node) => /(auto|scroll|overlay)/.test(overflow(node)) && extent(node);
  // 根元素/视口的可滚性不能用 overflow 谓词：标准模式下 html 的 overflow 常是 visible，但视口仍随内容滚动。
  // html overflow hidden/clip 会把视口锁死；怪异模式下 scrollingElement 不是视口滚动的可靠来源。
  const viewportScroller = () => {
    const root = document.scrollingElement;
    if (!root) return null;
    if (/(hidden|clip)/.test(overflow(document.documentElement))) return null;
    return extent(root) ? root : null;
  };
  const viewport = viewportScroller();
  const bodyScrollable = scrollable(document.body);
  const page = viewport || (bodyScrollable ? document.body : document.scrollingElement || document.documentElement);
  let target = this;
  while (target && target !== document.body && target !== document.documentElement && !scrollable(target)) target = target.parentElement;
  if (!target || target === document.body || target === document.documentElement || !scrollable(target)) target = page;
  const isPage = target === document.scrollingElement || target === document.body || target === document.documentElement;
  const before = offset(target);
  const size = sideways
    ? (isPage ? (target.clientWidth || innerWidth) : target.clientWidth)
    : (isPage ? (target.clientHeight || innerHeight) : target.clientHeight);
  const amount = (forward ? 1 : -1) * Math.round(size * 0.8);
  target.scrollBy({ [sideways ? "left" : "top"]: amount, behavior: "instant" });
  if (offset(target) !== before) return "";
  // 只有「视口和 body 都不是滚动器」才是页面不可滚；否则不能滚说明已到边界。
  if (isPage && !viewport && !bodyScrollable) return sideways ? "the page cannot scroll sideways (no scrollable area)" : "the page cannot scroll (no scrollable area)";
  const edge = { down: "bottom", up: "top", left: "left edge", right: "right edge" }[direction];
  return (isPage ? "the page" : "this area") + " is already at the " + edge;
}`;

/**
 * 选中字段的全部内容，交给随后的原生输入替换或删除（`typeText`）。不在页面里改 `value` / `textContent` 再补发事件：
 * React 的值追踪会把这种赋值当成「没变」而不触发 onChange，富文本编辑器只认原生编辑（实测）。
 */
export const SELECT_CONTENTS = `function () {
  if (typeof this.select === "function") { this.select(); return ""; }
  const range = document.createRange();
  range.selectNodeContents(this);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  return "";
}`;

const SELECT_CHECK = `function () {
  return this.tagName === "SELECT" ? "" : "the element is not a select list";
}`;

const SELECT_OPTIONS = `function (values) {
  let matched = 0;
  for (const option of this.options) {
    const hit = values.includes(option.value) || values.includes(option.label.trim());
    option.selected = hit && (this.multiple || matched === 0);
    if (hit) matched += 1;
  }
  if (matched === 0) return "no option matched " + JSON.stringify(values);
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return "";
}`;

/**
 * 有方向时滚动一屏左右（上下滚纵轴，左右滚横轴）：带 ref 滚动包含该元素的可滚动区域（虚拟列表只渲染可见部分，只有滚它才有后面的
 * 内容），不带 ref 滚动整页；滚不动报 `SCROLL_END`，让无限滚动的批次停下而不是空转。只有 ref 时把元素滚入
 * 视野（截图前定位用；点击与输入会自己滚）。不用 CDP 滚轮：当初视图会脱离窗口、滚轮永远不返回（实测）；视图常驻窗口
 * （`TabParkingWindow`）后滚轮已能返回，改回会改变 Agent 看到的滚动行为，另行评估。
 */
export async function scroll(session: BrowserOperation, direction: ScrollDirection | undefined, ref: string | undefined): Promise<void> {
  if (direction === undefined) {
    await onNode(session, await element(session, ref!), "DOM.scrollIntoViewIfNeeded");
    return;
  }
  // 页面函数确认滚动位置未变（problem 非空）时页面一定没有滚动：结算 failed，而不是 unknown。
  const problem = ref
    ? await mutateOn(session, await element(session, ref), SCROLL_AREA, [direction])
    : await session.effect(() => evaluate(session, `(${SCROLL_AREA}).call(document.documentElement, ${JSON.stringify(direction)})`));
  if (problem) throw certainNoEffect(browserError("SCROLL_END", problem));
}

/** 原生下拉列表按值或可见文字选择；自定义下拉要先点开再点选项（工具描述里说明）。 */
export async function select(session: BrowserOperation, ref: string, values: readonly string[]): Promise<void> {
  const node = await element(session, ref);
  await actionable(session, node, false, false);
  // 目标不是原生下拉列表时页面函数在任何修改前返回：只读检查放在 effect 外，结算 failed。
  const notSelect = await callOn(session, node, SELECT_CHECK);
  if (notSelect) throw browserError("ACTION_FAILED", notSelect);
  // 页面函数会先重置 selected；「没有 option 匹配」时已改动页面，因此仍按可能已生效结算。
  const problem = await mutateOn(session, node, SELECT_OPTIONS, [values]);
  if (problem) throw browserError("ACTION_FAILED", problem);
}
