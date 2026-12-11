import { expect, test, type Page } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";
import { PRESS_MS, submitAnnotation } from "./text-selection-helpers";
import { activity, assistantMessage, transportState, userMessage } from "../unit/transport-fixtures";

/**
 * 对话区右键菜单（对象右键菜单面的消息用法）：按「命中的对象 → 选中的文字 → 整条消息 → 会话」分层；输入框不在任何消息里，
 * 不弹。菜单项与按钮同源：复制回复写富文本 + 纯文本，复制为 Markdown 写源文；分叉与脚注按钮同一份判断；选区的「摘录」
 * 与浮条、⌘L 是同一个动作。
 */
const REPLY = "结论见 **第 2 节**：[官网](https://example.com/docs) 与 [配置](src/app.ts#L4)。";

test.beforeEach(async ({ request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "右键菜单" } });
  await request.post(`${API_ORIGIN}/__test__/seed-state`, {
    data: {
      sessionId: 42,
      state: transportState({
        messages: [userMessage("u", 1, "帮我看看配置"), assistantMessage("a", 1, [{ type: "text", text: REPLY, finalReply: true }])],
        activity: activity(1, "completed"),
      }),
    },
  });
});

const menu = (page: Page) => page.getByRole("menu");
const item = (page: Page, name: string) => menu(page).getByRole("menuitem", { name, exact: true });

test("助手回复：消息层与会话层，复制回复带格式、复制为 Markdown 是源文", async ({ page }) => {
  await page.goto("/sessions/42");
  const reply = page.locator('[data-role="assistant"]');
  await reply.getByText("结论见").click({ button: "right" });
  await expect(item(page, "复制回复")).toBeVisible();
  await expect(item(page, "复制为 Markdown")).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: /从这里分叉/ })).toBeVisible();
  // 没有命中链接、也没有选中文字时，不出现对象层与「复制」。
  await expect(item(page, "复制链接")).toHaveCount(0);
  await expect(item(page, "复制")).toHaveCount(0);

  await item(page, "复制为 Markdown").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(REPLY);

  await reply.getByText("结论见").click({ button: "right" });
  await item(page, "复制回复").click();
  await expect.poll(() => page.evaluate(async () => {
    const [entry] = await navigator.clipboard.read();
    const html = await (await entry.getType("text/html")).text();
    const text = await (await entry.getType("text/plain")).text();
    return { bold: html.includes("<strong") || html.includes("font-weight"), text };
  })).toEqual({ bold: true, text: "结论见 第 2 节：官网 与 配置。" });
});

test("命中网页链接与工作区文件链接时，对象层在最前", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("link", { name: "官网", exact: true }).click({ button: "right" });
  await expect(item(page, "用默认浏览器打开")).toBeVisible();
  await expect(item(page, "复制链接")).toBeVisible();
  await expect(item(page, "复制回复")).toBeVisible();
  await item(page, "复制链接").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("https://example.com/docs");

  await page.getByRole("link", { name: "配置", exact: true }).click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
  await menu(page).getByRole("menuitem", { name: "复制", exact: true }).hover();
  await expect(item(page, "相对路径")).toBeVisible();
  await item(page, "相对路径").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("src/app.ts");
});

test("用户消息只有消息层；选中文字时多一项复制；输入框里右键不弹菜单", async ({ page }) => {
  await page.goto("/sessions/42");
  const bubble = page.locator('[data-role="user"]').getByText("帮我看看配置");
  await bubble.click({ button: "right" });
  await expect(item(page, "复制消息")).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: /从这里分叉/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.locator('[data-role="assistant"]').getByText("结论见").selectText();
  await page.locator('[data-role="assistant"]').getByText("结论见").click({ button: "right" });
  // 选区层的「复制」带快捷键提示，可访问名称是「复制 ⌘C」或「复制 Ctrl+C」。
  await expect(menu(page).getByRole("menuitem", { name: /^复制\s/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("textbox").first().click({ button: "right" });
  await expect(menu(page)).toHaveCount(0);
});

test("选区层：复制与摘录；松开鼠标确定的选区可摘录，批注后光标进输入框", async ({ page }) => {
  await page.goto("/sessions/42");
  const text = page.locator('[data-role="assistant"]').getByText("结论见");
  const box = (await text.boundingBox())!;
  // 用鼠标拖选：松开左键时选区来源才确定选区（认领 `activeSelection`），程序化选中不算。
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await text.click({ button: "right" });
  const quote = menu(page).getByRole("menuitem", { name: /^摘录\s/ });
  await expect(quote).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: /^复制\s/ })).toBeVisible();
  await expect(item(page, "复制回复")).toBeVisible();
  await quote.click({ delay: PRESS_MS });
  await expect(menu(page)).toHaveCount(0);
  // 菜单关闭不把焦点还给消息：焦点在批注框里，回车后进输入框。
  await submitAnnotation(page);
  await expect(page.locator("[data-quote-bar]")).toHaveCount(1);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeFocused();
});

test("选区层：没有可摘录的选区时只有「复制」，没有「摘录」", async ({ page }) => {
  await page.goto("/sessions/42");
  const text = page.locator('[data-role="assistant"]').getByText("结论见");
  // 程序化选中不经过松开鼠标，没有选区归属者。
  await text.selectText();
  await text.click({ button: "right" });
  await expect(menu(page).getByRole("menuitem", { name: /^复制\s/ })).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: /^摘录/ })).toHaveCount(0);
});
