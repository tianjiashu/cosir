import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  REVIEWER_LABEL, addDockContent, boardChildHeader, dockAdd, dockCollapse, dockHeader, dockPanel, dockPicker, dockResize, dockTab,
  dockTabList, dockToggle, openBoardChild, openDock, openDockFiles, seedDockFixture,
} from "./dock-fixtures";

/**
 * 停靠区的布局测量（方案 §5.4 第 3 点，容差 ±2px）：对照 Claude 桌面版右侧面板定下的尺寸。截图对照册
 * （`dock-claude-parity.visual.spec.ts`）只供人看，这里是每次跑 e2e 都执行的数值断言，防止样式回退。
 */

const TOLERANCE = 2;
const near = (actual: number, expected: number, label: string) => {
  expect(Math.abs(actual - expected), `${label}：实际 ${actual}，应为 ${expected}`).toBeLessThanOrEqual(TOLERANCE);
};
const box = async (locator: Locator) => (await locator.boundingBox())!;
const center = async (locator: Locator) => {
  const { x, y, width, height } = await box(locator);
  return { x: x + width / 2, y: y + height / 2 };
};
const css = (locator: Locator, property: string) => locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);
const px = async (locator: Locator, property: string) => Number.parseFloat(await css(locator, property));
const pageHeader = (page: Page) => page.getByRole("main").locator("header").first();
/** 标签的外框（`data-dock-tab`）：圆角、边框与高度在它上面，内部按钮只管点击。 */
const tabFrame = (page: Page, name: string) => dockTabList(page).locator("[data-dock-tab]").filter({ has: page.getByRole("tab", { name, exact: true }) });

test.beforeEach(async ({ page, request }) => {
  await page.setViewportSize({ width: 1512, height: 1000 });
  await seedDockFixture(page, request, { dockWidth: 757 });
  await page.goto("/sessions/42");
  await expect(page.getByRole("main")).toBeVisible();
});

test("1、5：面板贴边，头部高 56、底线与对话页头底线对齐；左边框 1px、无阴影无圆角、顶端 y=0", async ({ page }) => {
  await openDockFiles(page);
  const header = await box(dockHeader(page));
  const mainHeader = await box(pageHeader(page));
  near(header.height, 56, "头部高");
  near(header.y + header.height, mainHeader.y + mainHeader.height, "两侧底线 y");
  // 底线画在 ::after 上（不占高度，头部控件与页头上的同一控件竖直位置一致）。
  expect(await dockHeader(page).evaluate((element) => getComputedStyle(element, "::after").height)).toBe("1px");

  const panel = dockPanel(page);
  near((await box(panel)).y, 0, "面板顶端 y");
  expect(await px(panel, "border-left-width")).toBe(1);
  expect(await css(panel, "box-shadow")).toBe("none");
  expect(await css(panel, "border-top-left-radius")).toBe("0px");
  expect(await css(panel, "border-bottom-left-radius")).toBe("0px");
});

test("2、3：选中标签高 36、圆角 10、浮起阴影不占边框，未选中无阴影；图标 16、图文间距 8、标签间距 4、+ 与最后一个标签间距 4", async ({ page }) => {
  await openDockFiles(page);
  await addDockContent(page, "后台任务");
  await dockTab(page, "文件").click();

  const selected = tabFrame(page, "文件");
  const unselected = tabFrame(page, "后台任务");
  near((await box(selected)).height, 36, "选中标签高");
  expect(await px(selected, "border-top-left-radius")).toBe(10);
  // 浮起靠 `shadow-raised`（自带 1px 淡描边），不画 border：选中与未选中同宽，切换时文字不跳。
  expect(await px(selected, "border-top-width")).toBe(0);
  expect(await css(selected, "box-shadow")).not.toBe("none");
  expect(await css(unselected, "box-shadow")).toBe("none");

  const icon = await box(selected.locator("svg").first());
  near(icon.width, 16, "图标宽");
  near(icon.height, 16, "图标高");
  const text = await box(page.getByRole("tab", { name: "文件", exact: true }).locator("span").last());
  near(text.x - (icon.x + icon.width), 8, "图文间距");

  const first = await box(selected);
  const second = await box(unselected);
  near(second.x - (first.x + first.width), 4, "标签间距");
  const add = await box(dockAdd(page));
  near(add.x - (second.x + second.width), 4, "+ 与最后一个标签间距");
});

test("4：头部右侧按钮热区 32、图标 16；收起按钮与页头面板开关中心点相同（切换前后各量一次）", async ({ page }) => {
  const toggleCenter = await center(dockToggle(page));
  await openDockFiles(page);
  const collapse = dockCollapse(page);
  const collapseBox = await box(collapse);
  near(collapseBox.width, 32, "收起按钮宽");
  near(collapseBox.height, 32, "收起按钮高");
  near((await box(collapse.locator("svg"))).width, 16, "收起图标");
  const maximize = page.getByRole("button", { name: "铺满右侧面板", exact: true });
  near((await box(maximize)).width, 32, "铺满按钮宽");
  near((await box(maximize.locator("svg"))).width, 16, "铺满图标");
  const collapseCenter = await center(collapse);
  near(collapseCenter.x, toggleCenter.x, "开关中心 x");
  near(collapseCenter.y, toggleCenter.y, "开关中心 y");

  await collapse.click();
  const toggleAgain = await center(dockToggle(page));
  near(toggleAgain.x, collapseCenter.x, "收起后开关中心 x");
  near(toggleAgain.y, collapseCenter.y, "收起后开关中心 y");
});

test("6：子会话返回行高 44、无底线、标题 15px", async ({ page }) => {
  await openBoardChild(page, REVIEWER_LABEL);
  const header = boardChildHeader(page);
  near((await box(header)).height, 44, "返回行高");
  expect(await px(header, "border-bottom-width")).toBe(0);
  expect(await px(header.getByText(REVIEWER_LABEL, { exact: true }), "font-size")).toBe(15);
});

test("7：选择页行高 44、列宽 288、水平居中", async ({ page }) => {
  await openDock(page);
  const rows = dockPicker(page).getByRole("button");
  await expect(rows).toHaveCount(3);
  const panel = await box(dockPanel(page));
  for (const row of await rows.all()) {
    const rowBox = await box(row);
    near(rowBox.height, 44, "选择页行高");
    near(rowBox.width, 288, "选择页列宽");
    // 面板左边框 1px 算在面板里，居中按内容区算。
    const left = rowBox.x - (panel.x + 1);
    const right = panel.x + panel.width - (rowBox.x + rowBox.width);
    expect(Math.abs(left - right), `左右留白 ${left} / ${right}`).toBeLessThanOrEqual(TOLERANCE);
  }
});

test("8：+ 菜单行高 32、菜单圆角 16", async ({ page }) => {
  await openDockFiles(page);
  await dockAdd(page).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  expect(await px(menu, "border-top-left-radius")).toBe(16);
  for (const item of await menu.getByRole("menuitem").all()) near((await box(item)).height, 32, "菜单行高");
});

test("9：拖宽热区不进入面板矩形，且从标题栏一行之下开始", async ({ page }) => {
  await openDockFiles(page);
  const handle = await box(dockResize(page));
  const panel = await box(dockPanel(page));
  // 只向对话区一侧伸出：右边缘不超过面板左边线（1px 边框）。
  expect(handle.x + handle.width).toBeLessThanOrEqual(panel.x + 1);
  expect(handle.y).toBeGreaterThanOrEqual(56 - TOLERANCE);
});
