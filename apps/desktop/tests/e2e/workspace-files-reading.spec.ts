import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { WorkspaceFilesBackend } from "./workspace-files-backend";
import { openWorkspaceFiles } from "./workspace-files-dock";
import { dragSelectElement } from "./text-selection-helpers";

/**
 * 阅读视图（Markdown 渲染）的定位与查找（真实后端）：样本由夹具 `reading-fixture` 按需生成在 reading/ 下，
 * 单独一个夹具工作区，不影响其他用例的目录树。
 */
const backend = new WorkspaceFilesBackend();

test.beforeAll(async () => {
  await backend.start();
  await backend.api.post("/__test__/files/reading-fixture");
});
test.afterAll(async () => {
  await backend.stop();
});
test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
});

async function openReadingFile(page: Page, name: string) {
  await backend.route(page);
  await page.goto("/");
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByRole("button", { name: "展开目录 reading", exact: true }).click();
  await surface.getByRole("treeitem", { name, exact: true }).click();
  return surface;
}

test("渲染视图查找：小写后变长的字符不让后面的命中越界或错位", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const surface = await openReadingFile(page, "turkish.md");
  await expect(surface.getByText("İstanbul – budget")).toBeVisible();
  await surface.getByRole("button", { name: "查找文件内容", exact: true }).click();
  await surface.getByLabel("在文件中查找").fill("budget");
  await expect(surface.getByText("1/1", { exact: true })).toBeVisible();
  const highlighted = await page.evaluate(() => [...(CSS.highlights.get("cosir-find-current") ?? [])].map((range) => range.toString()));
  expect(highlighted).toEqual(["budget"]);
  expect(errors).toEqual([]);
});

// 目的：查找浮层盖在渲染内容之上；潜在缺陷：表格的悬浮按钮与浮层同为块内层级、在页面上排在浮层之后，压过查找浮层。
// 层级档位与「内容区隔离」的规则在 globals.css。
test("渲染视图查找：查找浮层盖在表格的悬浮按钮之上", async ({ page }) => {
  const surface = await openReadingFile(page, "table.md");
  const wrapper = surface.locator('[data-streamdown="table-wrapper"]');
  await expect(wrapper.locator('[data-streamdown="table"]')).toBeVisible();
  await surface.getByRole("button", { name: "查找文件内容", exact: true }).click();
  const input = surface.getByLabel("在文件中查找");
  await expect(input).toBeVisible();
  const bar = input.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' absolute ')][1]");
  const actions = wrapper.locator("> div:first-child:not(:last-child)");

  // 把表格按钮行滚到查找浮层的正中，按钮行横向与浮层重叠（预览可滚动，样本在表格后面垫了段落）。
  const barBox = (await bar.boundingBox())!;
  const gap = () => actions.evaluate((element, middle) => {
    let viewport = element.parentElement!;
    while (getComputedStyle(viewport).overflowY !== "auto") viewport = viewport.parentElement!;
    const delta = element.getBoundingClientRect().top - (middle - 8);
    viewport.scrollTop += delta;
    return Math.abs(delta);
  }, barBox.y + barBox.height / 2);
  await expect.poll(gap).toBeLessThan(1);

  const actionsBox = (await actions.boundingBox())!;
  const left = Math.max(actionsBox.x, barBox.x);
  const right = Math.min(actionsBox.x + actionsBox.width, barBox.x + barBox.width);
  expect(right - left).toBeGreaterThan(4);
  const hit = await bar.evaluate((element, { x, y }) => {
    const top = document.elementFromPoint(x, y)!;
    return { onTable: Boolean(top.closest('[data-streamdown="table-wrapper"]')), inBar: element.contains(top) };
  }, { x: (left + right) / 2, y: barBox.y + barBox.height / 2 });
  expect(hit).toEqual({ onTable: false, inBar: true });
});

/** 真实鼠标选中一段 → 浮条「添加到对话」→ 回车：输入框上方多一条带来源的摘录。 */
async function quoteSelection(page: Page, surface: ReturnType<Page["getByTestId"]>, text: string) {
  const target = surface.getByText(text, { exact: true });
  await expect(target).toBeVisible();
  await dragSelectElement(page, target);
  await page.locator('[data-slot="selection-toolbar"]').getByRole("button", { name: "添加到对话", exact: true }).click();
  await page.getByLabel("写批注").press("Enter");
  const bar = page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
  await expect(bar).toHaveCount(1);
  return bar;
}

test("渲染视图选区摘录到对话：整篇读入的文件带源码行号", async ({ page }) => {
  const surface = await openReadingFile(page, "turkish.md");
  const bar = await quoteSelection(page, surface, "İstanbul – budget");
  await expect(bar).toContainText("turkish.md · L3");
  await expect(bar).toContainText("İstanbul – budget");
});

test("渲染视图选区摘录到对话：分段读取的后一段没有整篇行号，只带文件、不写段内行号", async ({ page }) => {
  const surface = await openReadingFile(page, "segmented.md");
  await surface.getByRole("button", { name: "下一段", exact: true }).click();
  const bar = await quoteSelection(page, surface, "SegmentMarker");
  await expect(bar).toContainText("segmented.md");
  await expect(bar).not.toContainText(/L\d/);
});

// 目的：文件预览里的表格同样不限高，长表格整张铺开、滚动交给预览面板。潜在缺陷：沿用库的 300px 默认限高，
// 长表格退化成表内滚动、行被切一半。高度上限只在渲染面声明一处（markdown-surface.tsx），这里守文档面那一份。
test("渲染视图里的长表格不限高：整张铺开，滚动交给预览面板", async ({ page }) => {
  const surface = await openReadingFile(page, "long-table.md");
  const scroller = surface.locator('[data-streamdown="table-wrapper"] > div:last-child');
  await expect(scroller.locator('[data-streamdown="table"]')).toBeVisible();
  await expect(scroller).toHaveCSS("max-height", "none");
  expect((await scroller.boundingBox())!.height).toBeGreaterThan(900);
  expect(await scroller.locator('[data-streamdown="table-row"]').count()).toBeGreaterThanOrEqual(30);
  expect(await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);

  // 表格之后的段落能滚进视野：滚的是预览面板，不是表格。
  const after = surface.getByText("表格之后的段落。", { exact: true });
  await after.scrollIntoViewIfNeeded();
  await expect(after).toBeVisible();
});
