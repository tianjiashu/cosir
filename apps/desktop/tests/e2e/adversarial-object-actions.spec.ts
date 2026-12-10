import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
import { installFakeDesktopHost, pushBrowserPageAction } from "./fake-desktop-host";
import { dragSelect } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 对抗测试 A（无头）：
 * - 不变量 2：「添加到对话」的图片上限在网页右键连续交来截图时也守住；
 * - 不变量 2：没有桌面宿主（浏览器开发模式）时宿主才有的入口不出现，而不是点了没反应；
 * - 不变量 6：浮条、⌘L、右键「添加到对话」是同一个动作；换了选区，加的就是新选区。
 */
const SESSION_ID = 100;
const REPLY = ["第一段说明文字。", "", "第二段另一些话。", "", "报告见 [报告](docs/report.md)。"].join("\n");
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const quoteCards = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');
const screenshots = (page: Page) => page.getByRole("button", { name: "移除附件 网页截图.jpg" });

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
  await expect(quoteCards(page)).toHaveCount(1);
  await expect(quoteCards(page)).toContainText("第二段另一些话");
  // 加完选区已清，再按一次不会重复加。
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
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

// 不变量 2：图片受每条消息 20 张上限约束。逐张交来时第 21 张被拦下并说明。
test("网页截图逐张加入：第 21 张被拦下并提示上限", async ({ page }) => {
  await open(page, { host: true });
  for (let index = 0; index < 21; index++) {
    await pushBrowserPageAction(page, { kind: "screenshot", tabId: "t1", sessionId: SESSION_ID, dataUrl: PNG, url: "https://e.com", title: "e" });
    await expect(screenshots(page)).toHaveCount(Math.min(index + 1, 20));
  }
  await expect(page.getByText(/一条消息最多 20 张图片/)).toBeVisible();
});

// 潜在缺陷：连续快速交来（网页右键连点「网页截图添加到对话」、或连点多张图的「作为图片添加到对话」）时，并发的几次接纳
// 看到同一个余量，草稿里超过 20 张，到发送时才被拒。
test("网页截图连续快速交来：草稿里也不超过 20 张", async ({ page }) => {
  await open(page, { host: true });
  await page.evaluate((png) => {
    const push = (window as unknown as { fakeBrowserPageAction: (action: unknown) => void }).fakeBrowserPageAction;
    for (let index = 0; index < 25; index++) push({ kind: "screenshot", tabId: "t1", sessionId: 100, dataUrl: png, url: "https://e.com", title: "e" });
  }, PNG);
  await expect(screenshots(page).first()).toBeVisible();
  // 等接纳全部落定（数量连续两次读数不变）。
  let last = -1;
  await expect.poll(async () => {
    const now = await screenshots(page).count();
    const settled = now === last;
    last = now;
    return settled;
  }, { intervals: [300] }).toBe(true);
  expect(await screenshots(page).count()).toBeLessThanOrEqual(20);
});
