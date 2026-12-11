import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ Menu: {}, clipboard: {}, dialog: {}, shell: {} }));
vi.mock("@/electron/main/desktop-log", () => ({ logDesktopEvent: vi.fn() }));

import { mainWindowMenuEntries } from "@/electron/main/context-menu/main-window-menu";
import type { EditContext, MenuEntry } from "@/electron/main/context-menu/menu-entries";
import { pageMenuEntries, type PageMenuContext } from "@/electron/main/browser/page-context-menu";
import { QUOTE_TEXT_MAX } from "@/electron/shared/quote-limits";

const ALL_EDITS = { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true };

/** 条目的可读形式：「标签」或「标签（灰）」，分隔线为「—」。 */
const shown = (entries: MenuEntry<string>[]) => entries.map((entry) => (entry.kind === "separator" ? "—" : entry.enabled ? entry.label : `${entry.label}（灰）`));

// 目的：原生菜单只给页面没处理的地方兜底；潜在缺陷：在普通区域弹出空菜单或后退之类无意义的项，编辑项不按能否执行置灰。
describe("主窗口的原生右键菜单", () => {
  const context = (overrides: Partial<EditContext>): EditContext => ({ isEditable: false, selectionText: "", editFlags: ALL_EDITS, ...overrides });

  it("可编辑区给撤销到全选，按 editFlags 置灰", () => {
    expect(shown(mainWindowMenuEntries(context({ isEditable: true, editFlags: { ...ALL_EDITS, canUndo: false, canCut: false, canCopy: false } }))))
      .toEqual(["撤销（灰）", "重做", "—", "剪切（灰）", "复制（灰）", "粘贴", "全选"]);
  });

  it("非编辑区有选中文字只给复制；什么都没有时不弹", () => {
    expect(shown(mainWindowMenuEntries(context({ selectionText: "一段话" })))).toEqual(["复制"]);
    expect(mainWindowMenuEntries(context({ selectionText: "  \n" }))).toEqual([]);
    expect(mainWindowMenuEntries(context({}))).toEqual([]);
  });
});

// 目的：网页右键像浏览器一样按右键处出一组，且不与 Agent 的修改操作冲突；潜在缺陷：Agent 正在填表时用户的粘贴插进去，
// 只读的复制却被一并禁掉；非网页协议的链接交给系统打开。
describe("内置浏览器网页的右键菜单", () => {
  const context = (overrides: Partial<PageMenuContext>): PageMenuContext => ({
    isEditable: false, selectionText: "", editFlags: ALL_EDITS,
    linkURL: "", srcURL: "", pageURL: "https://example.com/", mediaType: "none", hasImageContents: false,
    canGoBack: true, canGoForward: false, agentModifying: false,
    ...overrides,
  });

  it("页面空白处：导航与复制网址两组；不能前进时置灰", () => {
    expect(shown(pageMenuEntries(context({})))).toEqual(["后退", "前进（灰）", "重新加载", "—", "复制网址"]);
    // 空白页没有网址可复制，与地址栏旁的按钮一致。
    expect(shown(pageMenuEntries(context({ pageURL: "about:blank" })))).toEqual(["后退", "前进（灰）", "重新加载"]);
  });

  it("链接：复制地址；只有网页与邮件链接给「用默认浏览器打开链接」", () => {
    expect(shown(pageMenuEntries(context({ linkURL: "https://example.com/a" })))).toEqual(["复制链接地址", "用默认浏览器打开链接"]);
    expect(shown(pageMenuEntries(context({ linkURL: "javascript:alert(1)" })))).toEqual(["复制链接地址"]);
    expect(shown(pageMenuEntries(context({ linkURL: "file:///etc/passwd" })))).toEqual(["复制链接地址"]);
  });

  it("图片链接：链接与图片两组；data URL 不给复制地址", () => {
    expect(shown(pageMenuEntries(context({ linkURL: "https://e.com", mediaType: "image", srcURL: "https://e.com/a.png", hasImageContents: true }))))
      .toEqual(["复制链接地址", "用默认浏览器打开链接", "—", "复制图片", "复制图片地址"]);
    expect(shown(pageMenuEntries(context({ mediaType: "image", srcURL: "data:image/png;base64,AAAA", hasImageContents: false }))))
      .toEqual(["复制图片（灰）"]);
  });

  it("选中文字：复制与摘录；超过单条上限时没有摘录", () => {
    expect(shown(pageMenuEntries(context({ selectionText: "一段话" })))).toEqual(["复制", "摘录"]);
    expect(shown(pageMenuEntries(context({ selectionText: "😀".repeat(QUOTE_TEXT_MAX) })))).toEqual(["复制", "摘录"]);
    expect(shown(pageMenuEntries(context({ selectionText: "字".repeat(QUOTE_TEXT_MAX + 1) })))).toEqual(["复制"]);
  });

  it("可编辑区：Agent 修改页面时会改内容的剪切、粘贴、全选置灰，复制与摘录照常", () => {
    expect(shown(pageMenuEntries(context({ isEditable: true, selectionText: "abc" })))).toEqual(["剪切", "复制", "粘贴", "全选", "摘录"]);
    expect(shown(pageMenuEntries(context({ isEditable: true, selectionText: "abc", agentModifying: true }))))
      .toEqual(["剪切（灰）", "复制", "粘贴（灰）", "全选（灰）", "摘录"]);
    expect(shown(pageMenuEntries(context({ isEditable: true, editFlags: { ...ALL_EDITS, canPaste: false } })))).toEqual(["剪切", "复制", "粘贴（灰）", "全选"]);
  });
});
