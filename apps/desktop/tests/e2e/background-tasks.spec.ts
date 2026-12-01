import { expect, test } from "@playwright/test";

import type { BackgroundCommandEntry } from "@/lib/assistant/contract";

import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN as origin, OUTPUT_DIR } from "./e2e-env";

const SESSION_ID = 61;

function entry(toolCallId: string, overrides: Partial<BackgroundCommandEntry> = {}): BackgroundCommandEntry {
  return {
    kind: "command", turn: 1, inherited: false,
    sessionId: null, outstanding: null, subtasks: null,
    toolCallId,
    label: `wait ${toolCallId}`,
    status: "running",
    startedAt: new Date(Date.now() - 40_000).toISOString(),
    endedAt: null,
    ...overrides,
  };
}

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "后台任务" } });
  await seedState(request, SESSION_ID, completedState(
    1,
    { id: "user-1", parts: [{ type: "text", text: "跑一下构建" }] },
    [
      {presentation: "activity",  type: "tool-call", awaitingUser: false, toolCallId: "call-bg", toolName: "execute_terminal", args: {}, status: "pending", background: { label: "make watch", startedAt: "2026-10-28T08:00:00+00:00", endedAt: null } },
      {presentation: "activity",  type: "tool-call", awaitingUser: false, toolCallId: "call-fg", toolName: "execute_terminal", args: { command: "npm test" }, status: "running", startedAt: new Date(Date.now() - 12_000).toISOString(), display_data: { kind: "terminal-result", command: "npm test", workdir: "/work" } },
    ],
  ));
  await request.post(`${origin}/__test__/seed-background-tasks`, {
    data: {
      sessionId: SESSION_ID,
      entries: [
        entry("call-bg", { label: "cd /work && make" }),
        entry("call-old", { status: "completed", endedAt: new Date().toISOString() }),
      ],
      foregroundWaits: [entry("call-fg", { label: "npm test" })],
    },
  });
});

test("看板只列后台工作；前台等待在卡片上转到后台后才进看板", async ({ page }) => {
  await page.goto(`/sessions/${SESSION_ID}`);
  const entryButton = page.getByRole("button", { name: /^会话侧栏，1 个后台任务运行中/ });
  await expect(entryButton).toBeVisible();

  const card = page.getByRole("region", { name: "后台任务" });
  await expect(card).toContainText("cd /work && make");
  await expect(card).not.toContainText("npm test");
  await expect(card).toContainText("1 已结束");
  // 停止只在外壳上；这条调用还没有展示数据，没有详情可展开。
  const bgRow = card.locator('[data-background-task="call-bg"]');
  await expect(bgRow.locator("button[aria-expanded]")).toHaveCount(0);
  await expect(bgRow.getByRole("button", { name: "停止" })).toHaveCount(1);

  // 后台占位行不另起状态行；取消走看板。回合已结束，过程区默认收起，先展开。
  // 没有末段回复时保留过程；普通调用在工具组展开后可操作。
  await expect(page.locator('[data-foreground-wait="call-bg"]')).toHaveCount(0);
  await page.locator('[data-background-task="call-bg"]').getByRole("button", { name: "停止" }).click();
  await expect(card).toContainText("2 已结束");

  // 前台等待：行上只有标题与运行时长，去留操作在终端卡片底部状态条；转走后才出现在看板，卡片不再提供转后台。
  await page.locator('[data-slot="activity-head"]').click();
  const fgCall = page.locator('[data-slot="turn"] [data-tool-call-id="call-fg"]');
  await expect(fgCall.locator('[data-slot="call-elapsed"]')).toHaveText(/^\d+秒$/);
  await expect(fgCall.locator('[data-foreground-wait="call-fg"]')).toHaveCount(0);
  await fgCall.locator('[data-slot="call-row"]').click();
  const bar = fgCall.locator('[data-slot="terminal-status-bar"]');
  await expect(fgCall.locator("[data-terminal-command]")).toHaveText("npm test");
  await expect(bar).toContainText("运行中");
  await expect(bar.getByRole("button", { name: "停止终端命令" })).toBeVisible();
  const fgActions = bar.locator('[data-foreground-wait="call-fg"]');
  await expect(fgActions).toHaveText("转到后台");
  await fgCall.screenshot({ path: `${OUTPUT_DIR}/terminal-card-running.png` });
  await fgActions.click();
  await expect(fgActions).toHaveCount(0);
  const fgRow = page.locator('[data-background-task="call-fg"]');
  await expect(fgRow.getByRole("button", { name: "停止" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^会话侧栏，1 个后台任务运行中/ })).toBeVisible();
});
