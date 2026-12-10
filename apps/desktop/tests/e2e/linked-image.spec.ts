import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 链接里的图片（`[![图](图)](链接)`）只显示，点击、右键与拖动都归外层链接（`useInsideMarkdownLink`）。
 * 潜在缺陷：链接里又套一个放大按钮，点一下既放大又打开链接、灯箱里的点击沿 React 树冒泡再次打开链接、一次拖出两个文件。
 */
const SESSION_ID = 42;
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");
const TARGET = "http://127.0.0.1:9999/report";
const LINKED = `[![走势图](docs/chart.png)](${TARGET})`;

/** 文档面：回复里给一个文件链接，点开后在文件浏览器里看同一段 Markdown（图片按文档目录解析）。 */
async function open(page: Page, text: string, surface: "对话" | "文档" = "对话") {
  await page.setViewportSize({ width: 1600, height: 900 });
  await installFakeDesktopHost(page, { platform: "darwin" });
  // 文档没有所属会话，本机网页交给默认浏览器（`window.open`）。
  await page.addInitScript(() => {
    const opened: string[] = [];
    Object.assign(window, { openedUrls: opened, open: (url: string) => { opened.push(url); return null; } });
  });
  await page.route(`**/sessions/${SESSION_ID}/browser-context`, (route) => route.fulfill({ json: { display_session_id: SESSION_ID, limits: { per_session: 10, total: 20 }, download_dir: "/tmp" } }));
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

const link = (page: Page, href = TARGET) => page.locator(`a[href="${href}"]`);
const lightbox = (page: Page) => page.getByRole("dialog", { name: "放大的图片" });

/** 链接被打开的地址：内置浏览器的导航与交给默认浏览器的都算。 */
async function openedUrls(page: Page): Promise<string[]> {
  const navigated = (await fakeBrowserCalls(page)).filter((call) => call.method === "browser.navigate").map((call) => (call.args[1] as { url: string }).url);
  return [...navigated, ...await page.evaluate(() => (window as unknown as { openedUrls: string[] }).openedUrls)];
}

/** 多余的打开会紧跟着到来：先等到第一次，再留出时间确认没有第二次。 */
async function expectOpenedOnce(page: Page) {
  await expect.poll(() => openedUrls(page)).toEqual([TARGET]);
  await page.waitForTimeout(300);
  expect(await openedUrls(page)).toEqual([TARGET]);
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "链接图片" } });
});

for (const surface of ["对话", "文档"] as const) test(`${surface}：点链接里的图片只打开一次链接，不放大`, async ({ page }) => {
  await open(page, LINKED, surface);
  await link(page).locator("img").click();
  await expectOpenedOnce(page);
  await expect(lightbox(page)).toHaveCount(0);
});

test("键盘：链接与图片只有一个停留点，回车只打开一次", async ({ page }) => {
  await open(page, LINKED);
  await expect(page.getByRole("link", { name: "走势图" })).toHaveCount(1);
  await link(page).focus();
  await page.keyboard.press("Tab");
  expect(await link(page).evaluate((element) => element.contains(document.activeElement))).toBe(false);
  await link(page).focus();
  await page.keyboard.press("Enter");
  await expectOpenedOnce(page);
});

test("链接前的图标与图片同一行", async ({ page }) => {
  await open(page, LINKED);
  const image = link(page).locator("img");
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 1)).toBe(true);
  const icon = (await link(page).locator("svg").first().boundingBox())!;
  const picture = (await image.boundingBox())!;
  expect(icon.x + icon.width).toBeLessThanOrEqual(picture.x);
  expect(icon.y).toBeGreaterThan(picture.y);
});

test("右键链接里的图片：是外层链接的菜单", async ({ page }) => {
  await open(page, LINKED);
  await link(page).locator("img").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "复制链接" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "复制图片" })).toHaveCount(0);
});

test("拖动链接里的图片：只拖出链接指向的文件", async ({ page }) => {
  await open(page, "[![走势图](docs/chart.png)](docs/report.md)");
  const image = link(page, "docs/report.md").locator("img");
  await expect(image).toBeVisible();
  const box = (await image.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 120, { steps: 8 });
  await page.mouse.up();
  const drags = async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.startDrag").map((call) => call.args[0]);
  await expect.poll(drags).toEqual([["/demo/docs/report.md"]]);
});

test("不在链接里、或链接打不开时，图片照常点开放大", async ({ page }) => {
  await open(page, "![单图](docs/chart.png)\n\n[![坏链接](docs/chart.png)](cosir-unknown:abc)");
  for (const name of ["单图", "坏链接"]) {
    await page.getByRole("button", { name: `预览图片 ${name}` }).click();
    await expect(lightbox(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(lightbox(page)).toHaveCount(0);
  }
});

test("复制回复：链接里的图片换成说明文字，不带本机临时地址", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, `前文 ${LINKED} 后文`);
  await expect(link(page).locator("img")).toBeVisible();
  await page.getByText("前文").click({ button: "right", position: { x: 5, y: 5 } });
  await page.getByRole("menuitem", { name: "复制回复", exact: true }).click();
  const copied = () => page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const read = async (type: string) => (item?.types.includes(type) ? (await item.getType(type)).text() : "");
    return { text: await read("text/plain"), html: await read("text/html") };
  });
  await expect.poll(async () => (await copied()).text).toBe("前文 走势图 后文");
  const { html } = await copied();
  expect(html).toContain(">走势图</a>");
  expect(html).not.toContain("<img");
});
