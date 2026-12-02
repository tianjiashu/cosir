import { expect, test, type APIRequestContext } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";
import { activity, assistantMessage, outcome, toolCallPart, transportState, userMessage } from "../unit/transport-fixtures";
import type { TransportState, TransportMessagePart } from "../../lib/assistant/contract";

const seed = async (request: APIRequestContext, state: TransportState) => {
  await request.post(`${API_ORIGIN}/__test__/seed-background-tasks`, { data: { sessionId: 42, entries: state.background.tasks } });
  return request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 42, state, hold: true } });
};
const model = (parts: TransportMessagePart[], phase: "reasoning" | "responding" | null = null) => transportState({ messages: [userMessage("u", 1, "统一意图验收"), assistantMessage("a", 1, parts)], activity: activity(1, "running", { modelActivity: phase ? { stepId: "s", phase, startedAt: new Date().toISOString() } : null }) });
test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "统一意图验收" } });
});

for (const colorScheme of ["light", "dark"] as const) test(`I6–I9 ${colorScheme}: single reading-position activity, real folding and stable prose`, async ({ page, request }) => {
  await page.emulateMedia({ colorScheme });
  const initial = model([], "reasoning"); initial.messages.pop();
  await seed(request, initial); await page.goto("/sessions/42");
  const feedback = page.locator('[data-slot="current-activity"]');
  await expect(feedback).toHaveCount(1); await expect(feedback).toHaveText("思考中");
  const prose = { type: "text" as const, text: "先检查文件配置。" };
  await seed(request, model([prose], "reasoning"));
  await expect(feedback).toHaveCount(1);
  const text = page.getByText(prose.text, { exact: true });
  await text.evaluate(el => Object.assign(window, { intentProse: el }));
  const call = toolCallPart("read", "execute_terminal", { status: "running", args: { intent: "核对身份验证配置", command: "cat config.ts" } });
  await seed(request, model([prose, call]));
  // 思考与执行是同一段工作：同一行说当前状态，只有这一处。
  await expect(feedback).toHaveText("核对身份验证配置");
  await expect(feedback).toHaveCount(1);
  await expect(page.locator('[data-tool-call-id="read"]')).toHaveCount(0);
  const head = page.locator('[data-slot="activity-head"]');
  await head.click();
  await expect(page.locator('[data-tool-call-id="read"]')).toBeVisible();
  await seed(request, model([prose, { ...call, status: "completed" }], "reasoning"));
  await expect(feedback).toHaveText("思考中");
  await expect(head).toHaveAttribute("aria-expanded", "true");
  await head.click();
  await expect(page.locator('[data-tool-call-id="read"]')).toBeHidden();
  const more = { type: "text" as const, text: "已定位配置，继续检查。" };
  await seed(request, model([prose, { ...call, status: "completed" }, more], "reasoning"));
  await expect(feedback).toHaveCount(1);
  await expect(head).toHaveText("核对身份验证配置");
  expect(await text.evaluate(el => el === (window as unknown as { intentProse: Element }).intentProse)).toBe(true);
  const long = toolCallPart("long", "execute_terminal", { status: "running", args: { intent: "Review".repeat(26), command: "cat long.ts" } });
  await seed(request, model([prose, { ...call, status: "completed" }, more, long]));
  await page.setViewportSize({ width: 760, height: 720 });
  await expect(feedback).toHaveText("Review".repeat(26));
  // 段这一行内省略，不撑出窄栏。
  expect(await feedback.evaluate(el => { const row = el.closest('[data-slot="activity-head"]')!; return row.scrollWidth <= row.clientWidth + 1; })).toBe(true);
  expect(await feedback.locator('[data-slot="current-activity-label"]').evaluate(el => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await feedback.locator('[data-slot="current-activity-label"]').evaluate(el => getComputedStyle(el).animationName)).toBe("none");
  await page.screenshot({ path: test.info().outputPath(`intent-${colorScheme}-narrow.png`), animations: "disabled" });
});

// 目的：思考与执行来回切换时图标格恒在、换一步时旧图标上滑出新图标下滑入；潜在缺陷：文字横跳、旧图标残留、减少动态效果时两层叠着。
test("activity icon slides between steps without shifting the label", async ({ page, request }) => {
  const first = toolCallPart("ls", "execute_terminal", { status: "running", args: { intent: "查看目录", command: "ls" } });
  await seed(request, model([first])); await page.goto("/sessions/42");
  // 放慢到 10 秒，才能在滑动途中取证；时长之外的行为不变。
  await page.addStyleTag({ content: '[data-slot="activity-icon"] > span { animation-duration: 10s !important; }' });
  const feedback = page.locator('[data-slot="current-activity"]');
  const label = feedback.locator('[data-slot="current-activity-label"]');
  const glyphs = feedback.locator('[data-slot="activity-icon"] > span');
  await expect(feedback).toHaveText("查看目录");
  await expect(glyphs).toHaveCount(1);
  const labelX = await label.evaluate(el => el.getBoundingClientRect().left);
  await seed(request, model([{ ...first, status: "completed" }], "reasoning"));
  await expect(feedback).toHaveText("思考中");
  // 滑动途中：旧图标与思考圆点两层都在，文字原地不动。
  await expect(glyphs).toHaveCount(2);
  expect(await label.evaluate(el => el.getBoundingClientRect().left)).toBe(labelX);
  const iconAnimations = () => document.querySelectorAll('[data-slot="activity-icon"] > span').values().flatMap(el => el.getAnimations());
  await page.evaluate(`(${iconAnimations})().forEach(a => { a.pause(); a.currentTime = 4000; })`);
  await feedback.screenshot({ path: test.info().outputPath("icon-mid-slide.png") });
  await page.evaluate(`(${iconAnimations})().forEach(a => a.finish())`);
  await expect(glyphs).toHaveCount(1);
  await expect(glyphs.locator("svg")).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const second = toolCallPart("cat", "execute_terminal", { status: "running", args: { intent: "读取配置", command: "cat a" } });
  await seed(request, model([{ ...first, status: "completed" }, second]));
  await expect(feedback).toHaveText("读取配置");
  await expect(glyphs.filter({ visible: true })).toHaveCount(1);
  expect(await label.evaluate(el => el.getBoundingClientRect().left)).toBe(labelX);
});

test("I5/I7/I8 background settling disables stop and updates the rail reader", async ({ page, request }) => {
  const job = { kind: "command" as const, turn: 1, inherited: false, toolCallId: "cmd", label: "检查导出", status: "running" as const, startedAt: "2026-01-01", endedAt: null, sessionId: null, outstanding: null, subtasks: null };
  const command = toolCallPart("cmd", "execute_terminal", { status: "pending", args: { intent: "检查导出", command: "knip" }, background: { label: "检查导出", startedAt: "2026-01-01", endedAt: null }, displayData: { kind: "terminal-result", command: "knip", output: "first\n" } });
  const state = model([command], "reasoning"); state.background.tasks = [job];
  await seed(request, state); await page.goto("/sessions/42");
  const head = page.locator('[data-slot="activity-head"]'); await head.click();
  const row = page.locator('[data-slot="turn"] [data-tool-call-id="cmd"]');
  await expect(row).toContainText("后台运行中"); await expect(row).not.toContainText("准备执行");
  // 时间线这一行进工作台看板并展开这一条。
  await row.getByRole("button", { name: /^在后台任务中查看：/ }).click();
  const board = page.getByRole("complementary", { name: "工作台" }).locator('[data-background-task="cmd"]');
  await expect(board.locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
  const readerButton = board.getByRole("button", { name: "查看输出" });
  await readerButton.click();
  const dialog = page.getByRole("dialog"); await expect(dialog).toBeVisible();
  const settling = { ...state, background: { ...state.background, tasks: [{ ...job, status: "settling" as const }] }, messages: [state.messages[0], assistantMessage("a", 1, [{ ...command, displayData: { ...command.displayData, output: "first\nlast\n" } }])] };
  await seed(request, settling);
  await expect(dialog).toContainText("后台结果收尾中");
  await expect(dialog).toContainText("last");
  await page.keyboard.press("Escape"); await expect(dialog).toBeHidden();
  await expect(readerButton).toBeFocused();
  await expect(row.getByRole("button", { name: "停止终端命令" })).toHaveCount(0);
  await expect(row).toContainText("后台结果收尾中");
  const done = { ...settling, activity: activity(1, "completed"), background: { ...settling.background, tasks: [{ ...job, status: "completed" as const }] }, messages: [state.messages[0], assistantMessage("a", 1, [{ ...command, status: "completed" }, { type: "text" as const, text: "验收完成", finalReply: true }], outcome("completed"))] };
  await seed(request, done); await expect(page.locator('[data-slot="current-activity"]')).toHaveCount(0);
});
