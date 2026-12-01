import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API_ORIGIN as origin } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

const SESSION = 42;
const started = new Date(Date.now() - 40_000).toISOString();
const user = { id: "user-1", parts: [{ type: "text" as const, text: "跑一下" }] };
const running = { toolCallId: "bg", label: "make watch", status: "running", startedAt: started, endedAt: null };

test.beforeEach(async ({ page, request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION, title: "甲会话" } });
  await page.setViewportSize({ width: 1600, height: 900 });
});

async function seedCommand(request: APIRequestContext) {
  await seedState(request, SESSION, completedState(1, user, [{
    presentation: "activity", type: "tool-call", awaitingUser: false, toolCallId: "bg", toolName: "execute_terminal",
    args: { command: "make watch" }, status: "pending",
    background: { label: "make watch", startedAt: started, endedAt: null },
    display_data: { kind: "terminal-result", command: "make watch", output: "line 1\nline 2\n" },
  }]));
  await request.post(`${origin}/__test__/seed-background-tasks`, { data: { sessionId: SESSION, entries: [running], foregroundWaits: [] } });
}

async function openBoardAndGroup(page: Page) {
  await page.goto(`/sessions/${SESSION}`);
  await page.locator('[data-slot="activity-head"]').first().click();
}

const workbenchRow = (page: Page) => page.getByRole("complementary", { name: "工作台" }).locator('[data-background-task="bg"]');

test("后台命令在时间线只留一行，点它进工作台看板并展开这一条；侧栏卡只做摘要", async ({ page, request }) => {
  await seedCommand(request);
  await openBoardAndGroup(page);
  const timeline = page.locator('[data-slot="turn"] [data-tool-call-id="bg"]');
  await expect(timeline.locator('[data-terminal-mode="preview"]')).toHaveCount(0);
  await expect(timeline.getByRole("button")).toHaveCount(1);
  // 侧栏卡的行不展开、没有详情，只有停止。
  const cardRow = page.getByRole("region", { name: "后台任务" }).locator('[data-background-task="bg"]');
  await expect(cardRow.getByRole("button", { name: "停止" })).toHaveCount(1);
  await expect(cardRow.locator("button[aria-expanded]")).toHaveCount(0);
  await timeline.getByRole("button", { name: /^在后台任务中查看：/ }).click();
  const row = workbenchRow(page);
  await expect(row.locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
  await row.getByRole("button", { name: "查看输出" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
});

test("侧栏卡上点命令行进工作台并展开它；开合跨越运行结束仍保持", async ({ page, request }) => {
  await seedCommand(request);
  await page.goto(`/sessions/${SESSION}`);
  // 卡上的行没有展开体，点名字进工作台、定位并展开这一条。
  await page.getByRole("region", { name: "后台任务" }).locator('[data-background-task="bg"] button').first().click();
  const board = workbenchRow(page);
  const toggle = board.locator("button[aria-expanded]");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(board.getByRole("button", { name: "查看输出" })).toBeVisible();

  await request.post(`${origin}/__test__/seed-background-tasks`, { data: { sessionId: SESSION, entries: [{ ...running, status: "completed", endedAt: new Date().toISOString() }], foregroundWaits: [] } });
  await expect(page.getByRole("complementary", { name: "工作台" }).getByRole("button", { name: "已结束 1" })).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(board.getByRole("button", { name: "查看输出" })).toBeVisible();
});
