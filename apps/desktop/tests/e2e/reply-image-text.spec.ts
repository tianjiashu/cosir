import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { dragSelect, PRESS_MS, quoteSelection, submitAnnotation } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 正文里的图片与文字不混在一起交出去：「复制回复」只复制文字、不带图片；选中的内容里有图片时只能复制，
 * 不出现「摘录」（浮条、右键、⌘L 同一个判断，对话与文档预览同一条规则）。
 */
const SESSION_ID = 42;
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");
const IMAGE = "![收入图表](docs/chart.png)";

/** 文档面：回复里给一个文件链接，点开后在文件浏览器里看同一段 Markdown（图片按文档目录解析）。 */
async function open(page: Page, text: string, surface: "对话" | "文档" = "对话") {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await installFakeDesktopHost(page, { platform: "darwin" });
  await stubWorkspaceFiles(page, {
    files: { "docs/chart.png": { size: 1413, kind: "image", width: 640, height: 400 }, "docs/report.md": { size: 80, kind: "markdown" } },
    images: { "docs/chart.png": CHART },
  });
  if (surface === "文档") await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text: text.replaceAll("docs/", ""), offset: 0, next_offset: null, size: 80 } }));
  await seedState(page.request, SESSION_ID, completedState(1,
    { id: "u-1", parts: [{ type: "text", text: "画一张图", status: "completed" }] },
    [{ type: "text", text: surface === "文档" ? "[打开报告](docs/report.md)" : text, status: "completed", finalReply: true }]));
  await page.goto(`/sessions/${SESSION_ID}`);
  if (surface === "文档") await page.getByRole("link", { name: "打开报告" }).click();
}

const reply = (page: Page) => page.locator('[data-role="assistant"]');
const picture = (page: Page) => page.locator('[data-slot="markdown-image"] img');
const loaded = (page: Page) => expect.poll(() => picture(page).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(1);
const scope = (page: Page, surface: "对话" | "文档") => surface === "对话" ? page.locator('[data-role="assistant"]') : page.locator("aside[data-dock]");
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');
const quotes = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');

async function rightClickSelection(page: Page) {
  const point = await page.evaluate(() => {
    const rect = [...window.getSelection()!.getRangeAt(0).getClientRects()].find((item) => item.width > 4)!;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right", delay: PRESS_MS });
}

test.beforeEach(async ({ request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "图文" } });
});

// 目的：图片与文字不混在一起；潜在缺陷：留下占位文字、本机地址或空链接，或图片把两边的文字粘在一起。
for (const [name, source, expected] of [
  ["夹在文字中间", `前文 ${IMAGE} 后文`, "前文 后文"],
  ["独立成段", `第一段\n\n${IMAGE}\n\n第二段`, "第一段\n\n第二段"],
  ["只装着图片的链接", `前文 [${IMAGE}](http://127.0.0.1:9/r) 后文`, "前文 后文"],
  ["图片与文字同在一个链接里", `前文 [${IMAGE} 报告](http://127.0.0.1:9/r) 后文`, "前文 报告 后文"],
  ["列表项与引用里只有图片", `- 第一项\n- ${IMAGE}\n\n> ${IMAGE}`, "第一项"],
] as const) test(`复制回复：${name}的图片不带、也不留痕迹`, async ({ page }) => {
  await open(page, source);
  await expect.poll(() => scope(page, "对话").locator("img[alt='收入图表']").first().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(1);
  await page.evaluate(() => navigator.clipboard.writeText("原有内容"));
  await page.locator('[data-slot="prose-part"]').hover({ position: { x: 3, y: 3 } });
  await page.getByRole("button", { name: "复制回复" }).click();
  // 先等纯文本到位再读富文本：读的途中剪贴板恰好被写入，`ClipboardItem.getType` 会报「数据已变」。
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0]!.getType("text/html")).text());
  expect(html).not.toMatch(/<img|<button|收入图表|<(p|a|li|blockquote)\b[^>]*><\/\1>/);
});

// 潜在缺陷：图片显示不出来时的说明是界面的话，被当成回复正文复制出去。
test("复制回复：图片不存在时的说明不带", async ({ page }) => {
  await open(page, "前文 ![丢了](docs/gone.png) 后文");
  await expect(reply(page).getByText("图片不存在：docs/gone.png")).toBeVisible();
  await page.getByRole("button", { name: "复制回复" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("前文 后文");
});

// 潜在缺陷：按后缀匹配代码块标题，把表头（`table-header`）也当成界面去掉。
test("复制回复：表格带表头", async ({ page }) => {
  await open(page, "| 渠道 | 金额 |\n|---|---|\n| 达人 | 12 |");
  await page.getByRole("button", { name: "复制回复" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("渠道\t金额\n达人\t12");
});

// 潜在缺陷：没有文字可复制时按钮还在，点了没反应、剪贴板里仍是旧内容。
test("回复里只有图片：脚注与右键都没有「复制回复」，「复制为 Markdown」照常", async ({ page }) => {
  await open(page, IMAGE);
  await loaded(page);
  const footer = page.locator('[data-slot="turn-footer"]');
  await expect(footer).toBeVisible();
  await expect(page.getByRole("button", { name: "复制回复" })).toHaveCount(0);
  await footer.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "复制为 Markdown" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "复制回复" })).toHaveCount(0);
});

// 潜在缺陷：摘录只装文字。整段选中时图片以源文混进去，选一部分或图片独立成段时悄悄丢掉，用户以为图也加进去了。
for (const surface of ["对话", "文档"] as const) for (const [name, source, from, to] of [
  ["整段选中", `开头文字 ${IMAGE} 结尾文字`, "开头文字", "结尾文字"],
  ["选一部分", `开头文字 ${IMAGE} 结尾文字`, "头文字", "结尾"],
  ["图片独立成段", `第一段文字\n\n${IMAGE}\n\n第三段文字`, "第一段文字", "第三段文字"],
  ["链接里的图片", `开头文字 [${IMAGE}](http://127.0.0.1:9/r) 结尾文字`, "开头文字", "结尾文字"],
] as const) test(`${surface}：选中的内容里有图片（${name}）只能复制`, async ({ page }) => {
  await open(page, source, surface);
  await expect.poll(() => scope(page, surface).locator("img[alt='收入图表']").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(1);
  await dragSelect(page, scope(page, surface), from, to);
  await expect(toolbar(page).getByRole("button", { name: "复制" })).toBeVisible();
  await expect(toolbar(page).getByRole("button", { name: "摘录" })).toHaveCount(0);

  // ⌘L 不接：文档里尤其不能退回去添加整个文件。
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await expect(quotes(page)).toHaveCount(0);
  await expect(page.getByLabel("消息输入", { exact: true }).locator("[data-workspace-reference]")).toHaveCount(0);

  await rightClickSelection(page);
  await expect(page.getByRole("menuitem", { name: /^复制\s*(⌘|Ctrl)/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^摘录/ })).toHaveCount(0);
});

// 正常对照：图片就在旁边但没选进去，照常能摘录。三击选一段时浏览器把终点放到图片之后那段的开头，不能因此算选中了图片。
for (const surface of ["对话", "文档"] as const) for (const [name, rest] of [["后面还有文字", "\n\n第三段文字"], ["图片在末尾", ""]] as const) test(`${surface}：三击选图片前面的一段（${name}），照常摘录`, async ({ page }) => {
  await open(page, `第一段文字\n\n${IMAGE}${rest}`, surface);
  await loaded(page);
  await scope(page, surface).getByText("第一段文字").click({ clickCount: 3 });
  await quoteSelection(page);
  await expect(quotes(page)).toContainText("第一段文字");
});

// 潜在缺陷：最后一段之后没有正文，三击时终点落到消息或文档之外，选区被当成不属于这里，浮条与右键的「摘录」都不出现。
for (const surface of ["对话", "文档"] as const) test(`${surface}：三击选最后一段文字，浮条与右键都能摘录`, async ({ page }) => {
  await open(page, "第一段文字\n\n最后一段文字", surface);
  await scope(page, surface).getByText("最后一段文字").click({ clickCount: 3 });
  await expect(toolbar(page).getByRole("button", { name: "摘录" })).toBeVisible();
  await rightClickSelection(page);
  await page.getByRole("menuitem", { name: /^摘录/ }).click({ delay: PRESS_MS });
  await submitAnnotation(page);
  await expect(quotes(page)).toHaveCount(1);
  await expect(quotes(page)).toContainText("最后一段文字");
});

test("三击选中的段落里就有图片：只能复制", async ({ page }) => {
  await open(page, `开头文字 ${IMAGE}\n\n第二段文字`);
  await loaded(page);
  await page.getByText("开头文字").click({ clickCount: 3, position: { x: 5, y: 5 } });
  await expect(toolbar(page).getByRole("button", { name: "复制" })).toBeVisible();
  await expect(toolbar(page).getByRole("button", { name: "摘录" })).toHaveCount(0);
});
