import { describe, expect, it, vi } from "vitest";

import { settlesSelection } from "@/components/text-selection/use-text-selection";
import { activeSelection } from "@/lib/text-selection/active-selection";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";

// 目的：同一时刻只有一个来源的选区有效；潜在缺陷：源码编辑器失焦不清选区，再去对话里选中时两个浮条同时出现、
// 一次 Cmd+L 加两段摘录。
const entry = () => ({ startAnnotation: () => false, canQuote: () => false });

describe("active selection", () => {
  it("tells every other source when one claims the selection, and only once per owner", () => {
    const a = Symbol("a");
    const b = Symbol("b");
    const seen: symbol[] = [];
    const unsubscribe = activeSelection.subscribe((owner) => seen.push(owner));
    activeSelection.claim(a, entry());
    activeSelection.claim(a, entry());
    activeSelection.claim(b, entry());
    unsubscribe();
    activeSelection.claim(a, entry());
    expect(seen).toEqual([a, b]);
  });

  it("re-announces an owner that claims again after releasing", () => {
    const a = Symbol("a");
    const seen: symbol[] = [];
    const unsubscribe = activeSelection.subscribe((owner) => seen.push(owner));
    activeSelection.claim(a, entry());
    activeSelection.release(a);
    activeSelection.claim(a, entry());
    unsubscribe();
    expect(seen).toEqual([a, a]);
  });

  // 目的：右键菜单与浮条是同一个动作、同一个判断；潜在缺陷：菜单走了另一个动作，或摘录不了时菜单里仍有「摘录」。
  it("routes the menu entry to the current owner, and forgets it on release", () => {
    const a = Symbol("a");
    const startAnnotation = vi.fn(() => true);
    activeSelection.claim(a, { startAnnotation, canQuote: () => true });
    expect(activeSelection.canQuote()).toBe(true);
    expect(activeSelection.startAnnotation()).toBe(true);
    expect(startAnnotation).toHaveBeenCalledOnce();
    activeSelection.release(a);
    expect(activeSelection.canQuote()).toBe(false);
    expect(activeSelection.startAnnotation()).toBe(false);
  });
});

// 目的：右键是打开菜单，不该弹出摘录浮条；潜在缺陷：macOS 右键先选中一个词，松开右键时浮条与菜单同时出现。
describe("settlesSelection", () => {
  it("settles on primary-button release and keyboard, never on other buttons", () => {
    expect(settlesSelection({ type: "mouseup", button: 0 })).toBe(true);
    expect(settlesSelection({ type: "keyup" })).toBe(true);
    expect(settlesSelection({ type: "mouseup", button: 2 })).toBe(false);
    expect(settlesSelection({ type: "mouseup", button: 1 })).toBe(false);
  });
});

// 目的：纯文本（终端输出等）按原样进摘录；潜在缺陷：按 Markdown 渲染时吃掉换行、误认成标题。
describe("plainTextExcerpt", () => {
  it("fences the text as-is, trimming only blank edges", () => {
    expect(plainTextExcerpt("\n\n  # not a heading\nerror: 1\n\n  ")).toBe("```text\n  # not a heading\nerror: 1\n```");
    expect(plainTextExcerpt("  \n ")).toBeNull();
  });
});
