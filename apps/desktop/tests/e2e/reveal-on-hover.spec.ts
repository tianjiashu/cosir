import { expect, test, type Locator, type Page } from "@playwright/test";

import { MAIN_SESSION, MAIN_TITLE, seedDockFixture } from "./dock-fixtures";

/**
 * 「悬停才出现」的统一规则（globals.css 的 `data-reveal-scope` / `data-reveal`）：悬停或键盘聚焦时出现，鼠标点过再
 * 移开就隐藏（点过的按钮会留着焦点，曾按 `focus-within` 判而一直显示），触屏一直显示。各处的具体场景另见
 * reply-presentation、markdown-blocks、model-config-panel、composer-images 的同名用例。
 */
const opacity = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).opacity);
const visibility = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).visibility);

async function openFiles(page: Page) {
  await page.getByRole("button", { name: "打开右侧面板" }).click();
  await page.locator('[data-slot="dock-content-picker"]').getByRole("button", { name: "文件", exact: true }).click();
}

test.describe("鼠标与键盘", () => {
  test.beforeEach(async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedDockFixture(page, request);
    await page.goto(`/sessions/${MAIN_SESSION}`);
  });

  // 潜在缺陷：点过标签后关闭钮一直显示；关闭钮压在短标题上把字盖住。
  test("右侧面板标签：点过再移开关闭钮隐藏，键盘聚焦时出现；关闭钮不压在标题上", async ({ page }) => {
    await openFiles(page);
    const tab = page.locator('[data-dock-tab="workspace-files"]');
    const close = tab.getByRole("button", { name: /^关闭/ });
    await tab.getByRole("tab").click();
    await page.mouse.move(5, 500);
    await expect.poll(() => opacity(close)).toBe("0");
    await tab.hover();
    await expect.poll(() => opacity(close)).toBe("1");
    const label = await tab.getByRole("tab").locator("span").last().boundingBox();
    expect(label!.x + label!.width).toBeLessThanOrEqual((await close.boundingBox())!.x);
    await page.mouse.move(5, 500);
    await tab.getByRole("tab").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect.poll(() => opacity(close)).toBe("1");
  });

  // 潜在缺陷：点过的会话行「更多操作」一直显示、时间一直被藏起来。
  test("侧栏会话行：点过再移开操作隐藏、时间回来；悬停时互换", async ({ page }) => {
    const row = page.getByRole("treeitem", { name: MAIN_TITLE, exact: true });
    const actions = row.locator(".workspace-tree-actions");
    const time = row.locator(".workspace-tree-time");
    await row.click();
    await page.mouse.move(700, 500);
    await expect.poll(() => opacity(actions)).toBe("0");
    await expect.poll(() => visibility(time)).toBe("visible");
    await row.hover();
    await expect.poll(() => opacity(actions)).toBe("1");
    await expect.poll(() => visibility(time)).toBe("hidden");
  });
});

test.describe("触屏", () => {
  test.use({ hasTouch: true, isMobile: true });

  // 潜在缺陷：触屏没有悬停，按钮永远出不来。
  test("没有悬停能力的设备上一直显示，让位的元素一直让位", async ({ page, request }) => {
    await seedDockFixture(page, request);
    await page.goto(`/sessions/${MAIN_SESSION}`);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    const row = page.getByRole("treeitem", { name: MAIN_TITLE, exact: true });
    await expect.poll(() => opacity(row.locator(".workspace-tree-actions"))).toBe("1");
    await expect.poll(() => visibility(row.locator(".workspace-tree-time"))).toBe("hidden");
  });
});
