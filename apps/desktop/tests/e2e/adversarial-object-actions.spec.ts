import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { annotationBox, dragSelect, submitAnnotation } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 对抗测试 A（无头）：
 * - 不变量 2：没有桌面宿主（浏览器开发模式）时宿主才有的入口不出现，而不是点了没反应；
 * - 不变量 6：浮条、⌘L、右键「摘录」是同一个动作；换了选区，摘录的就是新选区。
 */
const SESSION_ID = 100;
const REPLY = ["第一段说明文字。", "", "第二段另一些话。", "", "报告见 [报告](docs/report.md)。"].join("\n");

const quoteCards = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');

async function open(page: Page, { host }: { host: boolean }) {
  if (host) await installFakeDesktopHost(page, { platform: "darwin" });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
  await expect(page.locator('[data-role="assistant"]').getByText("第二段另一些话")).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "对抗" } });
  await seedState(request, SESSION_ID, completedState(70, {
    id: "u-1", parts: [{ type: "text", text: "说说", status: "completed" }],
  }, [{ type: "text", text: REPLY, status: "completed" }]));
});

// 不变量 6：先选一段、又改选另一段时只有一个浮条，加进去的是眼前这段，旧选区不能残留。
test("改选别的文字后再加：只有一个浮条，加的是新选区", async ({ page }) => {
  await open(page, { host: false });
  await dragSelect(page, page.locator('[data-role="assistant"]'), "第一段", "第一段");
  await dragSelect(page, page.locator('[data-role="assistant"]'), "第二段另一些话", "第二段另一些话");
  await expect(toolbar(page)).toHaveCount(1);
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await submitAnnotation(page);
  await expect(quoteCards(page)).toHaveCount(1);
  await expect(quoteCards(page)).toContainText("第二段另一些话");
  // 加完选区已清，再按一次不会重复加。
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await expect(annotationBox(page)).toHaveCount(0);
  await expect(quoteCards(page)).toHaveCount(1);
});

// 不变量 2：没有桌面宿主时，复制文件本身、另存为、系统出口、在访达中显示都不出现（不是出现了点不动）。
test("浏览器开发模式（无宿主）：文件链接的右键菜单里没有宿主才有的项", async ({ page }) => {
  await open(page, { host: false });
  await page.locator('[data-role="assistant"]').getByRole("link", { name: "报告" }).click({ button: "right" });
  const menu = page.getByRole("menu").last();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /添加到对话/ })).toBeVisible();
  for (const name of ["另存为", /在.*中显示/, "用系统应用打开", "快速查看"]) {
    await expect(page.getByRole("menuitem", { name })).toHaveCount(0);
  }
  await page.getByRole("menuitem", { name: "复制", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: /本身/ })).toHaveCount(0);
});

test("有宿主（macOS）时同一个链接给出另存为与在访达中显示", async ({ page }) => {
  await open(page, { host: true });
  await page.locator('[data-role="assistant"]').getByRole("link", { name: "报告" }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "另存为" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "在访达中显示" })).toBeVisible();
});

