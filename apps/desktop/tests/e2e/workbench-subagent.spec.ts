import { expect, test, type Page } from "@playwright/test";

import { frontendLogs, openedSubscriptionCount } from "./frontend-logs";
import { API_ORIGIN } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-delegation`);
});

const workbenchOf = (page: Page) => page.getByRole("complementary", { name: "工作台" });

/**
 * 进某个子 Agent 的子会话视图（对齐 Claude Code：看板上子 Agent 与后台命令同列，点行进入它的过程）。它自己在跑时
 * 是侧栏卡上的一行，点它直接进子会话视图；已结束的收在「N 已结束」里，点它进工作台列表再点那一行。正看着别的
 * 子会话时先返回列表。
 */
async function openChild(page: Page, name: string) {
  const workbench = workbenchOf(page);
  const back = workbench.getByRole("button", { name: "返回后台任务" });
  if (await back.isVisible()) await back.click();
  if (!await workbench.locator('[data-slot="background-tasks-board"]').isVisible()) {
    const card = page.getByRole("region", { name: "后台任务" });
    if (!await card.isVisible()) await page.getByRole("button", { name: /会话侧栏/ }).first().click();
    const leaf = card.locator('[data-background-task][data-kind="session"]').filter({ hasText: name });
    if (await leaf.isVisible()) {
      await leaf.getByRole("button", { name }).click();
      await expect(workbench.locator('[data-slot="board-child-header"]')).toContainText(name);
      return workbench;
    }
    await card.getByRole("button", { name: /已结束/ }).click();
  }
  const row = workbench.locator('[data-background-task][data-kind="session"]').filter({ hasText: name });
  await row.getByRole("button", { name }).click();
  await expect(workbench.locator('[data-slot="board-child-header"]')).toContainText(name);
  return workbench;
}

/** 子 Agent 只读阅读页已建立的订阅（501 审查代码、502 检查测试），口径见 `openedSubscriptionCount`。 */
const reviewerSubscriptions = (page: Page) => openedSubscriptionCount(page, { surface: "workbench", sessionId: 501 });
const testerSubscriptions = (page: Page) => openedSubscriptionCount(page, { surface: "workbench", sessionId: 502 });

test("只读阅读页里的配置提议可阅读但不能应用或进工作台", async ({ page, request }) => {
  const display = {
    kind: "configuration-proposal", title: "只读配置提议", secrets: [],
    items: [{ id: "i1", type: "skill_enabled", action: "enable", scope: "system", target: "weekly-report", payload: { name: "weekly-report", enabled: true } }],
  };
  await seedState(request, 501, completedState(3, { id: "draft-input", parts: [{ type: "text", text: "准备配置" }] }, [
    { presentation: "standalone", type: "tool-call", toolCallId: "config-proposal", toolName: "propose_configuration", args: {}, status: "completed", awaitingUser: false, displayData: display },
    { type: "text", text: "配置提议已准备。" },
  ]));
  await page.goto("/sessions/42");
  await expect(page.locator('[data-tool-call-id="delegate-ref-500"]')).toBeVisible();
  const reader = await openChild(page, "审查代码");
  await expect(reader.locator('[data-slot="configuration-proposal-card"]')).toContainText("只读配置提议");
  await expect(reader.getByRole("button", { name: "应用并验证" })).toHaveCount(0);
  await expect(reader.getByRole("button", { name: "在工作台中审阅" })).toHaveCount(0);
});

test("主 Thread 委派后可在 Workbench 打开子 Agent 并接收只读流", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.clear());
  const businessWrites: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && (/\/sessions\/\d+\/(messages|resume)|\/tool-calls\/[^/]+\/decision/.test(request.url()) || request.url().includes("/cancel"))) businessWrites.push(request.url());
  });

  await page.goto("/sessions/42");
  await expect(page.getByText("子 Agent 已开始工作。", { exact: true })).toBeVisible();
  // 委派行只留一行、点它定位到看板；子 Agent 的状态、打开与停止都在看板。
  const row = page.locator('[data-tool-call-id="delegate-ref-500"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText("审查代码");
  // 目标写子 Agent 的名字而不是配置 id。
  await expect(row).not.toContainText("delegate_reviewer");
  await expect(row).not.toContainText("运行中");
  // 侧栏卡只做摘要：子 Agent 一行，点它进工作台看板并定位。
  const card = page.getByRole("region", { name: "后台任务" });
  if (!await card.isVisible()) await page.getByRole("button", { name: /会话侧栏/ }).first().click();
  await expect(card.locator('[data-background-task][data-kind="session"]').filter({ hasText: "审查代码" })).toBeVisible();
  const workbench = await openChild(page, "审查代码");
  await expect(page.getByRole("tab", { name: /后台任务/ })).toBeVisible();
  await expect.poll(() => reviewerSubscriptions(page)).toBe(1);
  await expect(page.getByText("resumed response", { exact: true })).toBeVisible();
  expect((await frontendLogs(page)).filter((entry) => entry.event === "react_recoverable_render_error")).toEqual([]);
  await expect(workbench.getByRole("button", { name: "发送", exact: true })).toHaveCount(0);
  await expect(workbench.getByRole("button", { name: "撤回" })).toHaveCount(0);
  await expect(workbench.getByRole("button", { name: "从这里分叉" })).toHaveCount(0);
  expect(businessWrites).toEqual([]);
  // 返回列表即离开子会话视图、释放订阅；再进一次重新订阅，不触发任何业务写入。
  await workbench.getByRole("button", { name: "返回后台任务" }).click();
  await expect(workbench.locator('[data-slot="background-tasks-board"]')).toBeVisible();
  await openChild(page, "审查代码");
  await expect(page.getByText("resumed response", { exact: true })).toBeVisible();
  await expect.poll(() => reviewerSubscriptions(page)).toBe(2);
  expect(businessWrites).toEqual([]);
});

test("两个并行子 Agent 依次进入，各自订阅，返回再进重新订阅并保留内容", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.clear());

  await page.goto("/sessions/42");
  await expect(page.getByText("子 Agent 已开始工作。", { exact: true })).toBeVisible();
  await expect(page.locator('[data-tool-call-id="delegate-ref-500"]')).toBeVisible();
  await openChild(page, "审查代码");
  await expect.poll(() => reviewerSubscriptions(page)).toBe(1);

  await openChild(page, "检查测试");
  await expect.poll(() => testerSubscriptions(page)).toBe(1);
  await expect(page.getByText("resumed response", { exact: true })).toBeVisible();

  await openChild(page, "审查代码");
  await expect(page.getByText("resumed response", { exact: true })).toBeVisible();
  expect((await frontendLogs(page)).filter((entry) => entry.event === "react_recoverable_render_error")).toEqual([]);
  // 同一时刻只看一个子会话：回到 501 时重新订阅一次，502 不受影响。
  await expect.poll(() => reviewerSubscriptions(page)).toBe(2);
  expect(await testerSubscriptions(page)).toBe(1);
});
