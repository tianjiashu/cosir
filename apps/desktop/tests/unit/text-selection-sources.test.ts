import { describe, expect, it, vi } from "vitest";

import { settlesSelection } from "@/components/text-selection/use-text-selection";
import { QUOTE_TEXT_MAX } from "@/lib/assistant/capsules";
import { activeSelection } from "@/lib/text-selection/active-selection";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";

// 目的：同一时刻只有一个来源的选区有效；潜在缺陷：源码编辑器失焦不清选区，再去对话里选中时两个浮条同时出现、
// 一次 Cmd+L 加两段摘录。
const entry = () => ({ addToConversation: () => false, unavailableReason: () => null });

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

  // 目的：右键菜单与浮条是同一个动作、说同一个原因；潜在缺陷：菜单走了另一个动作，或不能加时菜单项仍可点。
  it("routes the menu entry to the current owner's action and reason, and forgets them on release", () => {
    const a = Symbol("a");
    const addToConversation = vi.fn(() => true);
    activeSelection.claim(a, { addToConversation, unavailableReason: () => "先打开一个会话" });
    expect(activeSelection.unavailableReason()).toBe("先打开一个会话");
    expect(activeSelection.addToConversation()).toBe(true);
    expect(addToConversation).toHaveBeenCalledOnce();
    activeSelection.release(a);
    expect(activeSelection.addToConversation()).toBe(false);
    expect(activeSelection.unavailableReason()).toBe("没有选中可摘录的文字");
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

// 目的：纯文本（终端输出等）按原样进摘录；潜在缺陷：按 Markdown 渲染时吃掉换行、误认成标题，或截断后围栏不闭合。
describe("plainTextExcerpt", () => {
  it("fences the text as-is, trimming only blank edges", () => {
    expect(plainTextExcerpt("\n\n  # not a heading\nerror: 1\n\n  ")).toBe("```text\n  # not a heading\nerror: 1\n```");
    expect(plainTextExcerpt("  \n ")).toBeNull();
  });

  it("truncates inside the fence and keeps the fence closed", () => {
    const excerpt = plainTextExcerpt("x".repeat(QUOTE_TEXT_MAX * 2))!;
    expect(excerpt.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
    expect(excerpt.startsWith("```text\n")).toBe(true);
    expect(excerpt.endsWith("（已截断）\n```")).toBe(true);
  });
});
