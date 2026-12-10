import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";
import { readState } from "./transport-fixtures";
import { activity, assistantMessage, outcome, toolCallPart, userMessage } from "../unit/transport-fixtures";
import type { TransportMessagePart, TransportState } from "../../lib/assistant/contract";

/**
 * 调用行规则：问题信号单独一格、长目标挤不掉；文件改动算进行与汇总；子 Agent 运行中由行说出、完成后安静。
 * 潜在缺陷：窄屏下失败原因被截掉、「它其实改了文件」看不到、并行子 Agent 分不清谁还在跑。
 */
const longPath = "src/scheduler/configuration/runtime/tick-settings/defaults/range-validated-tick-settings-loader.ts";
const parts: TransportMessagePart[] = [
  { type: "text", text: "开始改。" },
  toolCallPart("edit", "edit_file", { status: "failed", args: { path: longPath } }),
  toolCallPart("change", "edit_file", {
    status: "completed",
    args: { path: "src/router.ts" },
    displayData: { kind: "file-changes", changes: [{ workspacePath: "src/router.ts", absolutePath: "/w/src/router.ts", status: "modified", patch: null, insertions: 12, deletions: 3 }] },
  }),
  toolCallPart("cmd", "execute_terminal", { status: "completed", args: { command: "npm test --watch=false\necho done" }, displayData: { kind: "terminal-result", command: "npm test", workdir: "/w", output: "ok\n", end: "exited", exit_code: 0 } }),
  { type: "text", text: "告一段落。" },
];

async function open(page: Page, request: APIRequestContext, width: number) {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-mermaid`);
  const base: TransportState = await readState(request, 42);
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 42, hold: true, state: {
    ...base, messages: [userMessage("u", 1, "改配置"), assistantMessage("a", 1, parts, outcome("failed"))], activity: activity(1, "failed"),
  } } });
  await page.setViewportSize({ width, height: 800 });
  await page.goto("/sessions/42");
  await page.locator('[data-slot="activity-head"]').first().click();
}
const call = (page: Page, id: string) => page.locator(`[data-tool-call-id="${id}"] [data-slot="call-row"]`);

// 失败只画标志、不写原因：长目标挤不掉标志。
for (const width of [1100, 360]) test(`at ${width}px the failure mark survives a long target`, async ({ page, request }) => {
  await open(page, request, width);
  const row = call(page, "edit");
  await expect(row.locator('[data-slot="call-problem"]')).toHaveCount(0);
  const problem = row.locator('[data-call-status="failed"]');
  await expect(problem).toBeVisible();
  const [p, r] = [(await problem.boundingBox())!, (await row.boundingBox())!];
  expect(p.x + p.width).toBeLessThanOrEqual(r.x + r.width + 1);
  expect(await problem.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`rows-${width}.png`), animations: "disabled" });
});

test("a file edit shows its changes on the row and in the segment total", async ({ page, request }) => {
  await open(page, request, 1100);
  const row = call(page, "change");
  await expect(row.locator('[data-slot="call-meta"]')).toContainText("+12");
  await expect(page.locator('[data-slot="activity-head"]').first()).toContainText("+12");
  // 没写意图的命令：目标露首行，分得清是哪条。
  await expect(call(page, "cmd").locator('[data-slot="call-target"]')).toHaveText("npm test --watch=false");
});

// 目的：可展开的行整行是按钮，打开文件只走行尾「打开」；潜在缺陷：路径做成行内按钮，按钮套按钮、一次点击既打开文件又展开详情。
test("an expandable file row keeps opening the file outside the row button", async ({ page, request }) => {
  await open(page, request, 1100);
  const row = call(page, "change");
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await expect(row.locator("button, a, [role=button]")).toHaveCount(0);
  await page.locator('[data-tool-call-id="change"]').hover();
  // 回合改动卡的文件行也有同名的「打开」，这里只点调用行尾那个。
  await page.locator('[data-tool-call-id="change"]').getByRole("button", { name: "在文件浏览器打开 src/router.ts" }).click();
  await expect(page.getByTestId("workspace-files-surface")).toBeVisible();
  await expect(row).toHaveAttribute("aria-expanded", "false");
});

test("a delegated agent's state lives on the board: the timeline row stays quiet while the board row follows it", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-delegation`);
  const child = await readState(request, 501);
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 501, hold: true, state: { ...child, activity: activity(1, "running") } } });
  await page.goto("/sessions/42");
  const row = call(page, "delegate-ref-500");
  const boardRow = page.getByRole("region", { name: "后台任务" }).locator('[data-background-task="delegate-ref-500"]');
  await expect(boardRow).toHaveAttribute("data-status", "running");
  await expect(row).not.toContainText("运行中");
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 501, hold: true, state: { ...child, activity: activity(1, "completed") } } });
  // 结束的在侧栏收成一行「N 已结束」，点它进看板，那一行跟着落定。
  await page.getByRole("region", { name: "后台任务" }).getByRole("button", { name: /已结束/ }).click();
  await expect(page.getByRole("complementary", { name: "右侧面板" }).locator('[data-background-task="delegate-ref-500"]')).toHaveAttribute("data-status", "completed");
  await expect(row).not.toContainText("已完成");
});
