import path from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Editor, JSONContent } from "@tiptap/core";

import type { BrowserState, BrowserTabSummary } from "@/electron/shared/host-contract";
import type { TransportDeliverable, TransportMessagePart, TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { dragSelect } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles, type StubFile } from "./workspace-files-stubs";
import { toolCallPart } from "../unit/transport-fixtures";

/**
 * 对象动作一致性（`docs/plan/object-actions-plan.md` 的「行为账 · 有意改变」）新增界面的视觉基线，深浅两套；规则见
 * `playwright.visual.config.ts`。宿主是替身（macOS，才有复制文件本身、另存为、在访达中显示），后端是内存测试服务注入快照，
 * 文件接口按桩回答。截图只框相关区域（浮条、菜单、工具栏连同它指向的对象），不截整页。
 *
 * 稳定性：动画与输入光标由配置关掉（交互终端的光标闪烁也是动画，停在常亮态）；时区、语言与预览用例的页面时钟固定。
 * 按 2 倍像素录：截图只框小块区域，1 倍下中文字形发虚，审图与展示页都看不清。
 */
test.use({ timezoneId: "Asia/Shanghai", locale: "zh-CN", deviceScaleFactor: 2 });
/** 截图按设备像素存（`toHaveScreenshot` 缺省按 CSS 像素缩回 1 倍）。 */
const SHOT = { scale: "device" } as const;

const SESSION_ID = 42;
const ROOT = "/demo";
const LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");
/**
 * 预览「⋯」里的修改时间按「距现在多久」显示（`lib/format/relative-time.ts`）：文件改于 2026-11-20 10:30（北京时间），
 * 页面时钟固定在同日 13:30，显示恒为「3 小时前」，基线不随运行时刻变。
 */
const MODIFIED_AT = Date.UTC(2026, 10, 20, 2, 30);
const PAGE_NOW = new Date(MODIFIED_AT + 3 * 60 * 60 * 1000);

const STUB_FILES: Record<string, StubFile> = {
  "docs/report.md": { size: 12_400, kind: "markdown" },
  "docs/chart.png": { size: 1413, kind: "image", width: 640, height: 400 },
  "src/main.ts": { size: 640 },
  "季度复盘报告.md": { size: 12_400 },
};

const REPLY = [
  "## 结论",
  "",
  "第三季度投放的整体回报率比上一季度提高了 18%，主要来自达人复投。",
  "",
  "退款订单单独列在明细最后一个工作表，口径与财务一致。",
].join("\n");

type Theme = "light" | "dark";

/** 一个已完成回合：用户一句话、回复若干 part；发起配置给齐，输入框不显示「选择模型」的提示。 */
function state(assistantParts: TransportMessagePart[], userText = "整理第三季度的投放复盘"): TransportState {
  const base = completedState(1, { id: "u-1", parts: [{ type: "text", text: userText, status: "completed" }] }, assistantParts);
  return { ...base, activity: { ...base.activity!, launch: LAUNCH } };
}
const reply = (text = REPLY): TransportMessagePart => ({ type: "text", text, status: "completed", finalReply: true });

async function open(
  page: Page,
  theme: Theme,
  snapshot: TransportState,
  options: { width?: number; height?: number; aside?: boolean; browser?: BrowserState; beforeGoto?: () => Promise<void> } = {},
) {
  await page.setViewportSize({ width: options.width ?? 1280, height: options.height ?? 800 });
  await page.addInitScript(([preference, asideOpen]) => {
    localStorage.clear();
    localStorage.setItem("cosir:theme", JSON.stringify({ state: { preference }, version: 0 }));
    // 有交付物时侧栏「产出」卡会占右列：只有侧栏用例打开它，其余用例对话列宽固定。
    if (!asideOpen) localStorage.setItem("cosir:conversation-aside", JSON.stringify({ state: { open: false, order: ["background-tasks", "outputs"], collapsed: {} }, version: 0 }));
  }, [theme, options.aside ?? false] as const);
  await installFakeDesktopHost(page, { platform: "darwin", browser: options.browser ? { state: options.browser } : undefined });
  await stubWorkspaceFiles(page, { files: STUB_FILES, images: { "docs/chart.png": CHART } });
  await seedState(page.request, SESSION_ID, snapshot);
  await options.beforeGoto?.();
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
  await page.mouse.move(0, 0);
}

const menus = (page: Page) => page.getByRole("menu");
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');
const replyMessage = (page: Page) => page.locator('[data-role="assistant"]').last();

/** 等弹层的入场动画结束（配置关掉的是截图时的动画，量位置前仍要等它落定）。 */
async function settled(locator: Locator) {
  // 被取消的动画（如焦点切换打断的过渡）其 `finished` 会拒绝，视同已落定。
  await locator.first().evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))));
}

/** 几块区域的外接矩形再向外留白，作为截图范围：浮层与它指向的对象一起框进来，不截到无关区域。 */
async function clipAround(page: Page, targets: Locator[], pad = 12) {
  const boxes = await Promise.all(targets.map(async (target) => (await target.boundingBox())!));
  const viewport = page.viewportSize()!;
  const left = Math.max(0, Math.min(...boxes.map((box) => box.x)) - pad);
  const top = Math.max(0, Math.min(...boxes.map((box) => box.y)) - pad);
  const right = Math.min(viewport.width, Math.max(...boxes.map((box) => box.x + box.width)) + pad);
  const bottom = Math.min(viewport.height, Math.max(...boxes.map((box) => box.y + box.height)) + pad);
  return { x: Math.floor(left), y: Math.floor(top), width: Math.ceil(right - left), height: Math.ceil(bottom - top) };
}

/** 当前选区（文字）的外接矩形，作为可截图的「区域」。 */
async function selectionBox(page: Page) {
  return page.evaluate(() => {
    const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  });
}

/** 把一个矩形包装成 `clipAround` 能用的区域。 */
const boxRegion = (box: { x: number; y: number; width: number; height: number }) => ({ boundingBox: async () => box }) as unknown as Locator;

/** 在当前选区的文字上右键（用户是对着选中的字点右键）。 */
async function rightClickSelection(page: Page) {
  const point = await page.evaluate(() => {
    const rect = [...window.getSelection()!.getRangeAt(0).getClientRects()].find((item) => item.width > 4)!;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right" });
}

/** 像用户一样先横着移进子菜单（斜着划出菜单之外，Radix 会收起子菜单）。 */
async function openSubmenu(page: Page, trigger: Locator) {
  await trigger.hover();
  await expect(menus(page)).toHaveCount(2);
  await settled(menus(page));
}

const deliverable = (workspacePath: string, size: number, caption: string | null = null): TransportDeliverable =>
  ({ type: "file", key: `${ROOT}/${workspacePath}`, caption, workspacePath, absolutePath: `${ROOT}/${workspacePath}`, kind: "text", size, width: null, height: null });
const DELIVERABLES: TransportDeliverable[] = [
  deliverable("季度复盘报告.md", 12_400, "结论在第 2 节"),
  deliverable("docs/report.md", 12_400),
  { type: "url", key: "https://example.com/", caption: "站点", url: "https://example.com" },
];
const present = (items: TransportDeliverable[]): TransportMessagePart => ({
  type: "tool-call", toolCallId: "call-present", toolName: "present_deliverables", presentation: "quiet",
  args: { items: items.map((item) => ({ target: item.key })) }, status: "completed", awaitingUser: false, deliverables: items,
});

const PATCH = "diff --git a/docs/report.md b/docs/report.md\n--- a/docs/report.md\n+++ b/docs/report.md\n@@ -1,3 +1,3 @@\n # 第三季度复盘\n-回报率提高 12%\n+回报率提高 18%\n 退款订单单列\n";
const CHANGES = toolCallPart("edit", "edit_file", {
  status: "completed", args: { path: "docs/report.md" },
  displayData: { kind: "file-changes", changes: [
    { workspacePath: "docs/report.md", absolutePath: `${ROOT}/docs/report.md`, status: "modified", insertions: 1, deletions: 1, patch: PATCH },
    { workspacePath: "src/main.ts", absolutePath: `${ROOT}/src/main.ts`, status: "added", insertions: 1, deletions: 0, patch: "diff --git a/src/main.ts b/src/main.ts\n--- /dev/null\n+++ b/src/main.ts\n@@ -0,0 +1 @@\n+export const ready = true;\n" },
  ] },
});

function browserTab(tabId: string, title: string, url: string): BrowserTabSummary {
  return { tabId, sessionId: SESSION_ID, displaySessionId: SESSION_ID, createdBy: "agent", openerId: null, url, title, loading: false, crashed: false, dialog: null, agentBusy: false, operation: null };
}

for (const theme of ["light", "dark"] as const) {
  test.describe(theme, () => {
    test.beforeEach(async ({ request }) => {
      await request.post(`${API_ORIGIN}/__test__/reset`);
      await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "对象动作" } });
    });

    test("1 回复里选中文字：浮条「复制 · 添加到对话 ⌘L」", async ({ page }) => {
      await open(page, theme, state([reply()]));
      await dragSelect(page, replyMessage(page), "第三季度投放", "复投。");
      await expect(toolbar(page)).toContainText(/⌘L|Ctrl\+L/);
      await settled(toolbar(page));
      await expect(page).toHaveScreenshot(`selection-toolbar-${theme}.png`, { ...SHOT, clip: await clipAround(page, [toolbar(page), boxRegion(await selectionBox(page))], 16) });
    });

    test("2 右键选中的文字：选区层「复制」「添加到对话」在前，接消息层", async ({ page }) => {
      await open(page, theme, state([reply()]));
      await dragSelect(page, replyMessage(page), "第三季度投放", "复投。");
      await rightClickSelection(page);
      await expect(menus(page).getByRole("menuitem", { name: /^添加到对话\s/ })).toBeEnabled();
      await expect(menus(page).getByRole("menuitem", { name: "复制回复", exact: true })).toBeVisible();
      await settled(menus(page));
      // 菜单从点击处向下展开，压在选中的那一行上；选区浮条此时仍在行上方：三者一起框进来，不留半截字或半截浮条。
      // 浮条入场是从下方滑入 8px：等它落定再量截图范围，否则范围随动画进度变。
      await expect(toolbar(page)).toBeVisible();
      await settled(toolbar(page));
      await expect(page).toHaveScreenshot(`selection-context-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [menus(page), toolbar(page), boxRegion(await selectionBox(page))], 16) });
    });

    test("3 摘录加入后：输入框上方的摘录条写着出处「Agent 回复」", async ({ page }) => {
      await open(page, theme, state([reply()]));
      await dragSelect(page, replyMessage(page), "第三季度投放", "复投。");
      await toolbar(page).getByRole("button", { name: "添加到对话", exact: true }).click();
      await page.getByLabel("写批注").fill("这个 18% 怎么算的");
      await page.getByLabel("写批注").press("Enter");
      const bar = page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
      await expect(bar).toContainText("Agent 回复");
      await page.mouse.move(0, 0);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await expect(page.locator('[data-slot="composer-surface"]')).toHaveScreenshot(`quote-bar-${theme}.png`, SHOT);
    });

    test("4 交付胶囊的「⋯」：对象菜单与「复制」子菜单", async ({ page }) => {
      await open(page, theme, state([present(DELIVERABLES), reply("报告整理好了，结论在第 2 节。")]));
      const card = page.locator('[data-slot="deliverables-card"]');
      const capsule = page.locator('[data-slot="deliverable-capsule"]').filter({ hasText: "季度复盘报告" });
      await capsule.hover();
      await capsule.getByRole("button", { name: /更多操作/ }).click();
      await expect(menus(page).getByRole("menuitem")).toHaveText(["添加到对话", "复制", "另存为", "打开方式", "在访达中显示"]);
      await settled(menus(page));
      await expect(page).toHaveScreenshot(`deliverable-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [card, menus(page)], 16) });

      await openSubmenu(page, menus(page).getByRole("menuitem", { name: "复制", exact: true }));
      await expect(menus(page).nth(1).getByRole("menuitem")).toHaveText(["文件本身", "绝对路径", "相对路径", "文件名"]);
      await expect(page).toHaveScreenshot(`deliverable-copy-submenu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [card, menus(page).nth(0), menus(page).nth(1)], 16) });
    });

    test("5 灯箱工具栏：复制图片、另存为、添加到对话、「⋯」、关闭", async ({ page }) => {
      await open(page, theme, state([reply("走势如下：\n\n![走势图](docs/chart.png)")]));
      await page.getByRole("button", { name: "预览图片 走势图" }).click();
      const lightbox = page.getByRole("dialog", { name: "放大的图片" });
      const bar = lightbox.locator('[data-slot="lightbox-toolbar"]');
      for (const name of ["复制图片", "另存为", "作为图片添加到对话", "更多操作 chart.png", "关闭放大图片"]) await expect(bar.getByRole("button", { name })).toBeVisible();
      // 打开时焦点落在「关闭」上；截图前移走焦点与鼠标，基线只看静止的工具栏。
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(0, 0);
      await settled(lightbox);
      await expect(page).toHaveScreenshot(`lightbox-toolbar-${theme}.png`, { ...SHOT, clip: await clipAround(page, [bar], 12) });
    });

    test("6 图片右键：图片那一组在前，接文件那一组", async ({ page }) => {
      // 窗口高一些：菜单从图片中部向下展开，不与底部输入框叠在同一块截图里。
      await open(page, theme, state([reply("走势如下：\n\n![走势图](docs/chart.png)")]), { height: 1100 });
      const image = page.locator('[data-slot="markdown-image"]');
      await expect.poll(() => image.locator("img").evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 1)).toBe(true);
      await image.click({ button: "right" });
      await expect(menus(page).getByRole("menuitem").first()).toHaveText("复制图片");
      await expect(menus(page).getByRole("menuitem", { name: "打开方式" })).toBeVisible();
      await settled(menus(page));
      await expect(page).toHaveScreenshot(`image-context-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [image, menus(page)], 16) });
    });

    test("7 不能添加时置灰并写明原因：右键菜单与浏览器工具行", async ({ page }) => {
      await open(page, theme, state([reply()]), {
        width: 1440,
        browser: { tabs: [browserTab("blank", "", "about:blank")], downloads: [] },
      });
      // 程序化选中不经过松开鼠标，没有选区归属者：「添加到对话」置灰并写出原因。
      const text = replyMessage(page).getByText("第三季度投放");
      await text.selectText();
      await rightClickSelection(page);
      const disabled = menus(page).getByRole("menuitem", { name: /^添加到对话\s/ });
      await expect(disabled).toBeDisabled();
      await expect(disabled).toContainText("没有选中可摘录的文字");
      await settled(menus(page));
      await expect(page).toHaveScreenshot(`disabled-reason-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [menus(page), boxRegion(await selectionBox(page))], 16) });
      await page.keyboard.press("Escape");
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      // 空白页：「添加网址到对话」置灰，悬停写明原因。
      await page.getByRole("button", { name: "打开右侧面板" }).click();
      await page.getByRole("tablist", { name: "右侧面板标签" }).getByRole("tab", { name: "新标签页" }).click();
      const add = page.getByRole("button", { name: "添加网址到对话" });
      await expect(add).toHaveAttribute("aria-disabled", "true");
      await add.hover();
      const tip = page.locator('[data-slot="tooltip-content"]');
      await expect(tip).toContainText("空白页没有可添加的内容");
      await settled(tip);
      const row = page.getByRole("textbox", { name: "网址" }).locator("xpath=ancestor::form[1]");
      await expect(page).toHaveScreenshot(`disabled-reason-browser-${theme}.png`, { ...SHOT, clip: await clipAround(page, [row, tip], 8) });
    });

    test("8 产出侧栏：悬停出「⋯」与它的菜单", async ({ page }) => {
      await open(page, theme, state([present(DELIVERABLES), reply("报告整理好了。")]), { width: 1600, aside: true });
      const region = page.getByRole("region", { name: "产出" });
      const row = region.locator("li").filter({ hasText: "report.md" });
      await row.hover();
      const more = row.getByRole("button", { name: "更多操作 report.md" });
      await expect(more).toBeVisible();
      await expect(region).toHaveScreenshot(`aside-row-hover-${theme}.png`, SHOT);
      // 菜单打开后其余内容被标为 aria-hidden，按角色找不到「产出」区：先量好它的位置。
      const regionBox = boxRegion((await region.boundingBox())!);
      await more.click();
      await expect(menus(page).getByRole("menuitem")).toHaveText(["添加到对话", "复制", "另存为", "打开方式", "在访达中显示"]);
      await settled(menus(page));
      await expect(page).toHaveScreenshot(`aside-row-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [regionBox, menus(page)], 16) });
    });

    test("9 输入框胶囊的右键菜单；已发送消息悬停的「再次编辑」", async ({ page }) => {
      await open(page, theme, state([reply("好的，我对照这两处改。")], '请对照 <ref path="src/main.ts" lines="2-3" /> 修改'));
      const input = page.getByLabel("消息输入", { exact: true });
      await input.evaluate((element, content) => {
        (element as HTMLElement & { editor: Editor }).editor.commands.setContent({ type: "doc", content });
      }, [{ type: "paragraph", content: [
        { type: "text", text: "再看看 " },
        { type: "capsuleToken", attrs: { capsule: { kind: "ref", path: "docs/report.md" } } },
        { type: "text", text: " 的结论" },
      ] }, ...["第三季度回报率的口径和财务对得上吗？", "退款订单要不要单列？", "结论放在第几节合适？"].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }))] satisfies JSONContent[]);
      const chip = input.locator("[data-workspace-reference]");
      // 菜单打开后输入框被标为 aria-hidden，按标签找不到：先量好位置。
      const inputBox = (await input.boundingBox())!;
      // 在文件名右端右键（胶囊最右是移除按钮，不归对象菜单）：菜单从点击处展开，不压住文件名。
      const chipBox = (await chip.getByRole("button", { name: "查看引用 report.md" }).boundingBox())!;
      await page.mouse.click(chipBox.x + chipBox.width - 3, chipBox.y + chipBox.height / 2, { button: "right" });
      await expect(menus(page).getByRole("menuitem", { name: "添加到对话", exact: true })).toBeVisible();
      await expect(menus(page).getByRole("menuitem", { name: "再次编辑", exact: true })).toHaveCount(0);
      await settled(menus(page));
      await expect(page).toHaveScreenshot(`composer-capsule-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [boxRegion(inputBox), menus(page)], 16) });
      await page.keyboard.press("Escape");
      await expect(menus(page)).toHaveCount(0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      const message = page.locator('[data-role="user"]');
      await message.hover();
      const again = message.getByRole("button", { name: "再次编辑", exact: true });
      await again.hover();
      const tip = page.locator('[data-slot="tooltip-content"]');
      await expect(tip).toContainText("再次编辑");
      await settled(tip);
      await expect(page).toHaveScreenshot(`edit-again-hover-${theme}.png`, { ...SHOT, clip: await clipAround(page, [message, tip], 12) });
    });

    test("10 文件变更卡：行尾「打开」与 diff 右上角「复制补丁」", async ({ page }) => {
      await open(page, theme, state([CHANGES, reply("改好了。")]));
      const card = page.locator('[data-slot="changes-card"]');
      const row = card.getByRole("button", { name: /report\.md/ }).first();
      await row.hover();
      await expect(card.getByRole("button", { name: "在文件浏览器打开 docs/report.md" })).toBeVisible();
      await expect(card).toHaveScreenshot(`changes-row-open-${theme}.png`, SHOT);

      await row.click();
      const diff = card.locator(".aui-diff-view").first();
      await expect(diff).toContainText("回报率提高 18%");
      await diff.hover();
      const copy = card.getByRole("button", { name: "复制补丁" }).first();
      await expect(copy).toBeVisible();
      await copy.hover();
      const tip = page.locator('[data-slot="tooltip-content"]');
      await expect(tip).toContainText("复制补丁");
      await settled(tip);
      await expect(page).toHaveScreenshot(`changes-copy-patch-${theme}.png`, { ...SHOT, clip: await clipAround(page, [card, tip], 8) });
    });

    test("11 内置浏览器工具行：复制网址、网页截图添加到对话、添加网址到对话", async ({ page }) => {
      await open(page, theme, state([reply("页面已打开。")]), {
        width: 1440,
        browser: { tabs: [browserTab("t1", "示例文档", "https://example.com/docs/getting-started")], downloads: [] },
      });
      await page.getByRole("button", { name: "打开右侧面板" }).click();
      await page.getByRole("tablist", { name: "右侧面板标签" }).getByRole("tab", { name: "示例文档" }).click();
      for (const name of ["复制网址", "网页截图添加到对话", "添加网址到对话"]) await expect(page.getByRole("button", { name })).toBeVisible();
      const row = page.getByRole("textbox", { name: "网址" }).locator("xpath=ancestor::form[1]");
      await page.mouse.move(0, 0);
      await expect(row).toHaveScreenshot(`browser-toolbar-${theme}.png`, SHOT);
      await page.getByRole("button", { name: "网页截图添加到对话" }).hover();
      const tip = page.locator('[data-slot="tooltip-content"]');
      await expect(tip).toContainText("网页截图添加到对话");
      await settled(tip);
      await expect(page).toHaveScreenshot(`browser-toolbar-tooltip-${theme}.png`, { ...SHOT, clip: await clipAround(page, [row, tip], 8) });
    });

    test("12 交互终端选中文字：浮条「复制 · 添加到对话」", async ({ page }) => {
      await open(page, theme, state([reply("好的。")]));
      await page.getByRole("button", { name: /^终端，/ }).click();
      const screen = page.locator('[data-terminal-session="term-1"] .xterm-rows');
      await expect(screen).toContainText("term-1 $");
      await page.keyboard.type("echo hello-terminal");
      await page.keyboard.press("Enter");
      await expect(screen).toContainText("term-1 $ echo hello-terminal");
      const first = screen.locator("> div").first();
      const box = (await first.boundingBox())!;
      await page.mouse.click(box.x + 30, box.y + box.height / 2, { clickCount: 3 });
      await expect(toolbar(page).getByRole("button", { name: "添加到对话" })).toBeVisible();
      await page.mouse.move(0, 0);
      await settled(toolbar(page));
      const pane = page.locator('[data-terminal-session="term-1"]');
      const paneBox = (await pane.boundingBox())!;
      const toolbarBox = (await toolbar(page).boundingBox())!;
      // 只框浮条与它下方的前几行输出（终端面板很宽，右侧是空白）。
      const area = boxRegion({ x: paneBox.x, y: toolbarBox.y, width: Math.max(toolbarBox.x + toolbarBox.width - paneBox.x, 360), height: box.y + box.height * 3 - toolbarBox.y });
      // 光标闪烁是 CSS 动画，配置关掉动画后停在常亮态，不必遮。
      await expect(page).toHaveScreenshot(`terminal-selection-toolbar-${theme}.png`, { ...SHOT, clip: await clipAround(page, [area], 12) });
    });

    test("13 文件预览「⋯」：对象动作与文件信息", async ({ page }) => {
      await open(page, theme, state([reply("报告在这里。")], '请看 <ref path="docs/report.md" />'), {
        width: 1440,
        // 桩的修改时间是纪元 0：在桩之后注册（后注册的路由优先）、页面加载之前（消息里的胶囊一出现就读文件信息并缓存）。
        beforeGoto: async () => {
          await page.clock.setFixedTime(PAGE_NOW);
          await page.route(/\/workspaces\/\d+\/files\/info\?.*path=docs%2Freport\.md/, (route) => route.fulfill({
            json: { path: "docs/report.md", name: "report.md", root_path: ROOT, size: 12_400, modified_ns: MODIFIED_AT * 1_000_000, version: "v1", kind: "markdown", mime: "text/markdown", encoding: "utf-8", width: null, height: null },
          }));
        },
      });
      await page.locator('[data-role="user"] [data-workspace-reference]').getByRole("button", { name: "查看引用 report.md" }).click();
      const surface = page.getByTestId("workspace-files-surface");
      await expect(surface.getByRole("navigation", { name: "文件路径" })).toContainText("report.md");
      await surface.getByRole("button", { name: "更多阅读选项" }).first().click();
      const menu = page.getByRole("menu", { name: "更多阅读选项" });
      await expect(menu.getByRole("menuitem", { name: "添加到对话", exact: true })).toBeVisible();
      await expect(menu).toContainText(/修改于/);
      await settled(menu);
      await expect(page).toHaveScreenshot(`preview-more-menu-${theme}.png`, { ...SHOT, clip: await clipAround(page, [surface.getByRole("button", { name: "更多阅读选项" }).first(), menu], 16) });
    });
  });
}
