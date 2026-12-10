import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { TransportMessagePart, TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
import { fakeBrowserCalls, installFakeDesktopHost, pushBrowserPageAction } from "./fake-desktop-host";
import { dragSelect } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 对抗测试 · 用户故事与反例（方案「行为账」）：从用户真实操作路径出发，找对象动作在各内容面的失败与不一致。
 * 宿主是替身（`fake-desktop-host`），只记调用；后端是内存测试服务。
 */
const SESSION_ID = 42;
const OTHER_SESSION = 43;
const LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");
const SENT = '请对照 <ref path="docs/report.md" /> 修改';
const REPLY = "第一段回复文字用于摘录。\n\n第二段回复文字。\n\n![走势图](docs/chart.png)\n\n原图在 [图表文件](docs/chart.png)。";
const ONE_PIXEL_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function state(userText = SENT, reply = REPLY): TransportState {
  const parts: TransportMessagePart[] = [{ type: "text", text: reply, status: "completed", finalReply: true }];
  const base = completedState(1, { id: "u-1", parts: [{ type: "text", text: userText, status: "completed" }] }, parts);
  return { ...base, activity: { ...base.activity!, launch: LAUNCH } };
}

async function open(page: Page, seeded: TransportState = state()) {
  await seedState(page.request, SESSION_ID, seeded);
  await installFakeDesktopHost(page, { platform: "darwin" });
  await stubWorkspaceFiles(page, {
    files: { "docs/report.md": { size: 40, kind: "markdown" }, "docs/chart.png": { size: 1413, kind: "image", width: 640, height: 400 } },
    images: { "docs/chart.png": CHART },
  });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
}

test.beforeEach(async ({ request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "对抗" } });
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: OTHER_SESSION, title: "另一个会话" } });
});

const menu = (page: Page) => page.getByRole("menu");
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');
const quoteBars = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
const input = (page: Page) => page.getByLabel("消息输入", { exact: true });
const reply = (page: Page) => page.locator('[data-role="assistant"]');

/** 在当前选区的文字上右键（用户是对着选中的字点右键，不是段落空白处）。 */
async function rightClickSelection(page: Page) {
  const point = await page.evaluate(() => {
    const rect = [...window.getSelection()!.getRangeAt(0).getClientRects()].find((item) => item.width > 4)!;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right" });
}

/** 点发送，从请求正文里读出摘录胶囊的属性（同 `reply-quotes.spec.ts`）。 */
async function sentQuotes(page: Page): Promise<Record<string, string>[]> {
  const request = page.waitForRequest((req) => req.url().endsWith(`/sessions/${SESSION_ID}/messages`) && req.method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const text = ((await request).postDataJSON() as { message: { parts: { text: string }[] } }).message.parts[0]!.text;
  return [...text.matchAll(/<quote ([^>]*?) \/>/g)].map((match) => Object.fromEntries([...match[1]!.matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key!, value!])));
}

// 用户故事：选中回复里的一段话，右键「添加到对话」，写批注回车 → 输入框上方出现摘录条，出处是「Agent 回复」，发出去模型也知道出处。
test("右键选区「添加到对话」+ 批注回车：摘录条出处为 Agent 回复，发出的胶囊带来源与批注", async ({ page }) => {
  await open(page);
  await dragSelect(page, reply(page), "第一段", "摘录");
  await rightClickSelection(page);
  await menu(page).getByRole("menuitem", { name: /^添加到对话\s/ }).click();
  const box = page.getByLabel("写批注");
  await expect(box).toBeFocused();
  await box.fill("这句什么意思");
  await box.press("Enter");
  await expect(box).toHaveCount(0);
  await expect(quoteBars(page)).toHaveCount(1);
  await expect(quoteBars(page)).toContainText("Agent 回复");
  await expect(quoteBars(page)).toContainText("带批注");
  // 选区在加入后清掉：不再留浮条。
  await expect(toolbar(page)).toHaveCount(0);
  const [quote] = await sentQuotes(page);
  expect(quote).toMatchObject({ source: "reply", note: "这句什么意思" });
  expect(quote!.text).toContain("第一段回复文字用于摘录");
});

// 反例：跨两条消息的选区说不清是谁的原话——浮条不出、右键两条消息都不给选区层的「添加到对话」、⌘L 也不开评论框；
// 先有一个合法选区（已认领）再拖成跨消息选区时，旧选区不能残留成可添加的状态。
test("跨两条消息的选区：浮条、右键与 ⌘L 都不给摘录（先有合法选区再拖成跨消息也一样）", async ({ page }) => {
  await open(page);
  await dragSelect(page, reply(page), "第一段", "摘录");
  await expect(toolbar(page).getByRole("button", { name: "添加到对话", exact: true })).toBeVisible();

  await dragSelect(page, page.locator(".aui-thread-root"), "请对照", "第一段");
  await expect(toolbar(page)).toHaveCount(0);
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await expect(page.getByLabel("写批注")).toHaveCount(0);

  for (const target of [reply(page).getByText("第一段回复文字"), page.locator('[data-role="user"]').getByText("请对照")]) {
    await target.click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /^添加到对话/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
  await expect(quoteBars(page)).toHaveCount(0);
});

// 反例：网页右键动作在用户切走之后才到（会话切到配置页、或别的会话），不能插进当前看到的输入框，也不能暗中写进原会话的草稿。
test("会话切走后迟到的网页右键动作：只提示，不插当前会话、回到原会话也没有被暗中写入", async ({ page }) => {
  await open(page);
  await page.goto("/configuration");
  await expect(page).toHaveURL(/configuration/);
  await pushBrowserPageAction(page, { kind: "quote", tabId: "t1", sessionId: SESSION_ID, text: "迟到的网页文字", url: "https://example.com/late", title: "迟到" });
  await expect(page.getByText("切到网页所在的会话再添加")).toBeVisible();

  // 切到另一个会话时到达：另一个会话的输入框不收。
  await page.goto(`/sessions/${OTHER_SESSION}`);
  await expect(input(page)).toBeEditable();
  await pushBrowserPageAction(page, { kind: "screenshot", tabId: "t1", sessionId: SESSION_ID, dataUrl: ONE_PIXEL_PNG, url: "https://example.com/late", title: "迟到" });
  await expect(page.getByText("切到网页所在的会话再添加").first()).toBeVisible();
  await expect(quoteBars(page)).toHaveCount(0);
  await expect(page.locator('[data-slot="composer-image-card"]')).toHaveCount(0);

  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(input(page)).toBeEditable();
  await expect(quoteBars(page)).toHaveCount(0);
  await expect(page.locator('[data-slot="composer-image-card"]')).toHaveCount(0);
});

async function openLightbox(page: Page) {
  await open(page);
  await page.getByRole("button", { name: "预览图片 走势图" }).click();
  const lightbox = page.getByRole("dialog", { name: "放大的图片" });
  await expect(lightbox.getByRole("button", { name: "关闭放大图片" })).toBeFocused();
  return { lightbox, image: lightbox.getByRole("img", { name: "走势图" }) };
}

// 用户故事：在灯箱里右键图片点菜单项（复制图片、作为图片添加到对话），灯箱不该被当成「点到外面」关掉。
test("灯箱内右键菜单：点「复制图片」「作为图片添加到对话」后灯箱留着", async ({ page }) => {
  const { lightbox, image } = await openLightbox(page);
  await image.click({ button: "right" });
  await expect(menu(page).getByRole("menuitem").first()).toHaveText("复制图片");
  await menu(page).getByRole("menuitem", { name: "复制图片", exact: true }).click();
  await expect(page.getByText("已复制图片")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(lightbox).toBeVisible();

  await image.click({ button: "right" });
  await menu(page).getByRole("menuitem", { name: "作为图片添加到对话", exact: true }).click();
  await page.waitForTimeout(400);
  await expect(lightbox).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
  await expect(page.locator('[data-slot="composer-image-card"]')).toHaveCount(1);
});

// 用户故事：灯箱里右键弹出菜单后按 Esc，只该关掉菜单、灯箱留着；再按一次才关灯箱（与「⋯」下拉菜单一致）。
// 缺陷：右键菜单是非模态（`ObjectContextMenu` 的 `modal={false}`），Esc 同时被灯箱（base-ui Dialog）收到，菜单与灯箱一起关掉。
// 证据：components/object-actions/object-context-menu.tsx 的 `<ContextMenu.Root modal={false}>`；
// components/image/image-lightbox.tsx 的注释声称「Esc 先关菜单，灯箱留着」，现有用例只守了「⋯」下拉菜单。
test("灯箱内右键菜单：Esc 先关菜单，灯箱留着", async ({ page }) => {
  const { lightbox, image } = await openLightbox(page);
  await image.click({ button: "right" });
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(lightbox).toBeVisible({ timeout: 1000 });
  await expect(image).toBeVisible({ timeout: 1000 });
});

// 用户故事：输入框里已有草稿和一条摘录时点「再次编辑」：放回的内容排在草稿之前，草稿与摘录都不丢、不重复。
test("再次编辑与已有草稿、摘录合并：放回内容在前、草稿在后，摘录保留", async ({ page }) => {
  await open(page);
  await dragSelect(page, reply(page), "第二段", "段回复文字。");
  await toolbar(page).getByRole("button", { name: "添加到对话", exact: true }).click();
  await page.getByLabel("写批注").press("Enter");
  await expect(quoteBars(page)).toHaveCount(1);
  await input(page).click();
  await page.keyboard.insertText("我的草稿");

  const bubble = page.locator('[data-role="user"]');
  await bubble.hover();
  await bubble.getByRole("button", { name: "再次编辑", exact: true }).click();
  await expect(input(page).locator("[data-workspace-reference]")).toHaveCount(1);
  const text = await input(page).innerText();
  expect(text.indexOf("请对照")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("请对照")).toBeLessThan(text.indexOf("我的草稿"));
  await expect(quoteBars(page)).toHaveCount(1);
  await expect(quoteBars(page)).toContainText("第二段");
});

// 用户故事：已发送消息里带着一条摘录（引文块），「再次编辑」后摘录回到摘录条，不能变成正文里的一串标签。
test("再次编辑带摘录的消息：摘录回到摘录条，正文里没有标签字面量", async ({ page }) => {
  await open(page, state('<quote source="reply" text="原文一段" note="批注一句" />\n追问内容'));
  await expect(page.locator('[data-role="user"]')).toContainText("原文一段");
  const bubble = page.locator('[data-role="user"]');
  await bubble.hover();
  await bubble.getByRole("button", { name: "再次编辑", exact: true }).click();
  await expect(quoteBars(page)).toHaveCount(1);
  await expect(quoteBars(page)).toContainText("原文一段");
  await expect(quoteBars(page)).toContainText("带批注");
  await expect(input(page)).toContainText("追问内容");
  await expect(input(page)).not.toContainText("<quote");
});

// 反例：图片「添加到对话」超过单条消息 20 张的上限，要告诉用户跳过了几张，不能静默丢弃也不能超量。
test("图片逐张添加到对话：第 21 张提示上限并跳过", async ({ page }) => {
  await open(page);
  const cards = page.locator('[data-slot="composer-image-card"]');
  for (let index = 1; index <= 20; index++) {
    await pushBrowserPageAction(page, { kind: "screenshot", tabId: "t1", sessionId: SESSION_ID, dataUrl: ONE_PIXEL_PNG, url: "https://example.com", title: "页" });
    await expect(cards).toHaveCount(index);
  }
  await pushBrowserPageAction(page, { kind: "screenshot", tabId: "t1", sessionId: SESSION_ID, dataUrl: ONE_PIXEL_PNG, url: "https://example.com", title: "页" });
  await expect(page.getByText(/一条消息最多 20 张图片，已跳过 1 张/)).toBeVisible();
  await expect(cards).toHaveCount(20);
});

// 反例：同一时刻连着交来 21 张（如网页右键连点、多处同时添加），每次添加各自读余量，不能因为数量还没同步就超过上限。
// 缺陷：`addComposerFiles` 每次调用开始时只读一次 `port.images.count()`（components/composer/assistant-composer-attachments.ts:26），
// 并发的多次添加都看到旧数量，各自放行，输入框里出现 21 张且没有任何提示。
test("图片连发 21 张添加到对话：输入框最多 20 张并提示跳过", async ({ page }) => {
  await open(page);
  await page.evaluate((dataUrl) => {
    const host = window as unknown as { fakeBrowserPageAction: (action: unknown) => void };
    for (let index = 0; index < 21; index++)
      host.fakeBrowserPageAction({ kind: "screenshot", tabId: "t1", sessionId: 42, dataUrl, url: "https://example.com", title: "页" });
  }, ONE_PIXEL_PNG);
  const cards = page.locator('[data-slot="composer-image-card"]');
  await expect(cards.first()).toBeVisible();
  await page.waitForTimeout(1500);
  expect(await cards.count()).toBeLessThanOrEqual(20);
  await expect(page.getByText(/一条消息最多 20 张图片/)).toBeVisible();
});

// 用户故事：把输入框里的 `<ref>` 胶囊、回复里的本地图片拖到访达，宿主收到的必须是绝对路径（相对路径在访达里没有意义）。
test("拖出输入框胶囊与回复图片：files.startDrag 收到绝对路径", async ({ page }) => {
  await open(page);
  const bubble = page.locator('[data-role="user"]');
  await bubble.hover();
  await bubble.getByRole("button", { name: "再次编辑", exact: true }).click();
  const chip = input(page).locator("[data-workspace-reference]");
  await expect(chip).toHaveCount(1);
  const drags = async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.startDrag").map((call) => call.args[0]);
  await chip.locator("[data-object-target]").first().or(chip).first().dispatchEvent("dragstart");
  await expect.poll(drags).toEqual([["/demo/docs/report.md"]]);
  await page.locator('[data-slot="markdown-image"]').dispatchEvent("dragstart");
  await expect.poll(drags).toEqual([["/demo/docs/report.md"], ["/demo/docs/chart.png"]]);
});

// 用户故事：在文件预览里看一张图，「⋯」和右键都不该出现「在文件浏览器中打开」——打开的就是眼前这个。
test("文件预览里的图片：「⋯」与右键的打开方式里都没有「在文件浏览器中打开」", async ({ page }) => {
  await open(page);
  await page.getByRole("link", { name: "图表文件" }).click();
  const surface = page.getByTestId("workspace-files-surface");
  const preview = surface.getByRole("img", { name: "chart.png" });
  await expect(preview).toBeVisible();

  await surface.getByRole("button", { name: "更多阅读选项" }).first().click();
  await menu(page).first().getByRole("menuitem", { name: "打开方式", exact: true }).hover();
  await expect(menu(page)).toHaveCount(2);
  await expect(menu(page).nth(1).getByRole("menuitem")).not.toContainText(["在文件浏览器中打开"]);
  await expect(menu(page).nth(1).getByRole("menuitem", { name: "用系统应用打开" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);

  await preview.click({ button: "right" });
  await expect(menu(page).first().getByRole("menuitem").first()).toHaveText("复制图片");
  await menu(page).first().getByRole("menuitem", { name: "打开方式", exact: true }).hover();
  await expect(menu(page)).toHaveCount(2);
  await expect(menu(page).nth(1).getByRole("menuitem", { name: "在文件浏览器中打开" })).toHaveCount(0);
});

/** 菜单项文字与它实际铺在其上的底色的对比度（计入项与祖先的 opacity）；颜色经 canvas 归一化，oklch 也能算。 */
async function menuContrast(page: Page): Promise<{ label: string; ratio: number }[]> {
  // 菜单有淡入动画：动画中的 opacity 会让对比度偏低，等动画结束再量。
  await menu(page).first().evaluate((root) => Promise.all(root.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  await page.waitForTimeout(300);
  return menu(page).first().evaluate((root) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const rgba = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255] as const;
    };
    const luminance = ([r, g, b]: readonly number[]) => {
      const channel = (value: number) => {
        const v = value / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
    };
    const background = (element: Element): readonly number[] => {
      for (let node: Element | null = element; node; node = node.parentElement) {
        const color = rgba(getComputedStyle(node).backgroundColor);
        if (color[3] > 0.5) return color;
      }
      return [255, 255, 255];
    };
    const opacity = (element: Element) => {
      let value = 1;
      for (let node: Element | null = element; node && node !== root.parentElement; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
      return value;
    };
    const results: { label: string; ratio: number }[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      if (!text) continue;
      const element = node.parentElement!;
      const bg = background(element);
      const [r, g, b, a] = rgba(getComputedStyle(element).color);
      const alpha = a * opacity(element);
      const fg = [r * alpha + bg[0]! * (1 - alpha), g * alpha + bg[1]! * (1 - alpha), b * alpha + bg[2]! * (1 - alpha)];
      const [light, dark] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
      results.push({ label: text, ratio: Math.round(((light! + 0.05) / (dark! + 0.05)) * 100) / 100 });
    }
    return results;
  });
}

// 用户故事：深色模式下右键菜单可读：项文字对底色至少 4.5:1（WCAG AA 正文）。
for (const colorScheme of ["light", "dark"] as const) {
  test(`${colorScheme === "dark" ? "深色" : "浅色"}模式下对象菜单的项可读`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await open(page);
    await page.getByRole("link", { name: "图表文件" }).click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    const items = await menuContrast(page);
    await page.screenshot({ path: test.info().outputPath(`menu-${colorScheme}.png`), animations: "disabled" });
    expect(items.length).toBeGreaterThan(3);
    expect(items.filter((item) => item.ratio < 4.5), JSON.stringify(items)).toEqual([]);
  });

  // 用户故事：不能添加时菜单项置灰「并写明原因」——原因是给用户读的，与正文一样至少 4.5:1（WCAG AA 正文），不随置灰淡化。
  // 缺陷：原因写在置灰项里面（components/object-actions/object-context-menu.tsx 的 `MenuItemHint` 在 `MenuItem` 内），
  // 置灰项整体 `data-[disabled]:opacity-50`（components/ui/menu-tokens.ts），本已是 muted 色的原因再减半，实测浅色约 1.96:1、深色约 2.68:1。
  test(`${colorScheme === "dark" ? "深色" : "浅色"}模式下置灰「添加到对话」写的原因可读`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await open(page);
    // 程序化选区没有归属者：「添加到对话」置灰、写出原因（与 message-context-menu.spec.ts 同一条路径）。
    const text = reply(page).getByText("第一段回复文字");
    await text.selectText();
    await text.click({ button: "right" });
    const disabled = menu(page).getByRole("menuitem", { name: /^添加到对话\s/ });
    await expect(disabled).toBeDisabled();
    await expect(disabled).toContainText("没有选中可摘录的文字");
    const hint = (await menuContrast(page)).find((item) => item.label === "没有选中可摘录的文字")!;
    await page.screenshot({ path: test.info().outputPath(`menu-disabled-${colorScheme}.png`), animations: "disabled" });
    expect(hint.ratio, "置灰原因的对比度").toBeGreaterThanOrEqual(4.5);
  });
}
