import type { Page } from "@playwright/test";

/**
 * 文件 E2E 经右侧面板打开「文件」：页头「打开右侧面板」→ 选择页「文件」。页头没有单独的文件入口；
 * 收起后再展开时激活项仍是「文件」，直接用 `reopenDock`。
 */
export async function openWorkspaceFiles(page: Page) {
  await page.getByRole("button", { name: "打开右侧面板", exact: true }).click();
  await page.locator('[data-slot="dock-content-picker"]').getByRole("button", { name: "文件", exact: true }).click();
  return page.getByTestId("workspace-files-surface");
}

export const dockPanel = (page: Page) => page.getByRole("complementary", { name: "右侧面板", exact: true });

export async function collapseDock(page: Page) {
  await page.getByRole("button", { name: "收起右侧面板", exact: true }).click();
}

export async function reopenDock(page: Page) {
  await page.getByRole("button", { name: "打开右侧面板", exact: true }).click();
}
