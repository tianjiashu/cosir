import { expect, type Locator, type Page } from "@playwright/test";

/**
 * 让会话侧栏显示出来，返回其中一张卡。右侧面板展开或窗口窄时侧栏是默认收着的浮层，要先点开。
 *
 * 要不要点开只看侧栏开关自己的按下状态，不看卡片在不在：对话一开始侧栏就在，卡片可能晚些才有内容，按卡片判断会把开着的
 * 侧栏点没。`timeout` 给要等后台工作真正开始的用例。
 */
export async function asideCard(page: Page, title: string, timeout = 5_000): Promise<Locator> {
  const toggle = page.getByRole("button", { name: /^会话侧栏/ }).first();
  await expect(toggle).toBeVisible({ timeout });
  if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  const card = page.getByRole("region", { name: title });
  await expect(card).toBeVisible({ timeout });
  return card;
}
